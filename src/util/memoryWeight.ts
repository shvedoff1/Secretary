// Pure weight/decay math for the chat memory store. No DB, no I/O — so it can be
// unit-tested in isolation and reused by both the read path (what to inject into
// context) and the prune path (what to forget when over the volume cap).

/** Memory scope: shared group fact, per-person fact, or a voice/style directive. */
export type Scope = 'chat' | 'user' | 'persona';

/**
 * What sort of fact this is. A `trait` is durable, identity-level knowledge
 * («серфит», «живёт на Бали» as a home) — the default, and the only kind that
 * existed before migration 028. A `status` is a CURRENT, temporary state
 * («сейчас во Вьетнаме», «болеет», «завал на работе») — true now, wrong later,
 * so it decays on a much shorter half-life and is hard-expired from the store
 * (see expireStatuses) instead of lingering for months like a trait would.
 */
export type MemoryKind = 'trait' | 'status';

/** The minimal shape the weight math needs (a subset of a stored memory item). */
export interface WeightedItem {
  id: number;
  scope: Scope;
  tgUserId: number | null;
  subject: string;
  content: string;
  importance: number;
  reinforce: number;
  source: 'passive' | 'explicit';
  /** Absent = 'trait' (rows predating migration 028 and test fixtures). */
  kind?: MemoryKind;
  /** Unix ms of the last time this fact was seen/reinforced (decay is measured from here). */
  lastSeen: number;
}

// Each re-mention adds a diminishing bonus, so a fact that keeps coming up grows in
// weight but a spammed phrase can't dominate forever.
export const REINFORCE_BONUS = 0.5;
// Explicit ("remember") facts are pinned: this floor lifts them above any decayed
// passive item, so they always survive pruning and always reach the context.
export const PINNED_FLOOR = 1000;
// Salience scale the extractor uses, and the step a re-mention nudges importance by.
export const MAX_IMPORTANCE = 5;
export const MIN_IMPORTANCE = 1;
export const REINFORCE_IMPORTANCE_STEP = 0.5;
// A status fact's half-life is the chat's half-life divided by this. With the
// default MEMORY_HALFLIFE_DAYS=14 a status halves in <3 days: «сейчас во
// Вьетнаме» fades from the working set within a week or two unless re-mentioned
// (each mention resets last_seen, so an ONGOING state stays current). A fixed
// divisor rather than its own knob: the ratio is what matters, and it should
// scale with however fast the chat's memory is tuned to fade.
export const STATUS_HALFLIFE_DIVISOR = 5;

const DAY_MS = 86_400_000;

/**
 * Canonical form of a fact's text for duplicate detection: lowercased, ё→е, all
 * punctuation/emoji/whitespace runs collapsed to single spaces. Two facts that read
 * the same but differ only in casing or trailing punctuation normalize equal, so the
 * store can fold restatements into one item instead of piling up near-duplicates.
 */
export function normalizeForDedup(content: string): string {
  return content
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Effective weight of a memory item right now: base salience (importance plus a
 * diminishing reinforcement bonus) multiplied by an exponential time-decay that
 * halves every `halfLifeDays`. Explicit/pinned items skip decay and sit above the
 * floor so they always win. Higher = more worth keeping/showing.
 */
export function effectiveWeight(item: WeightedItem, now: number, halfLifeDays: number): number {
  const base = item.importance + REINFORCE_BONUS * Math.log1p(Math.max(0, item.reinforce));
  if (item.source === 'explicit') return base + PINNED_FLOOR;
  const ageDays = Math.max(0, (now - item.lastSeen) / DAY_MS);
  // A status is only true NOW — it fades several times faster than a trait.
  const halfLife = item.kind === 'status' ? halfLifeDays / STATUS_HALFLIFE_DIVISOR : halfLifeDays;
  const decay = Math.pow(2, -ageDays / halfLife);
  return base * decay;
}

export interface ContextBudgets {
  now: number;
  halfLifeDays: number;
  senderTgUserId: number;
  /** Other tg user ids active in the recent conversation (sender may be included; it's filtered out). */
  recentParticipantIds: number[];
  /** Max PASSIVE (rotating) shared chat-scope facts to inject. */
  chatBudget: number;
  /**
   * Max EXPLICIT (pinned) chat facts to always inject, on top of the passive budget, so
   * a deliberately remembered fact is guaranteed to reach the model instead of competing
   * with rotating trivia for one shared budget. Default 24.
   */
  pinnedChatBudget?: number;
  /** Max facts about the current sender to inject. */
  userBudget: number;
  /** Max facts to inject per OTHER recently-active participant (default 1). */
  otherUserBudget?: number;
  /** Max number of other participants to include (default 4). */
  maxOtherUsers?: number;
  /** Max persona/style directives to inject (default 20 — they're few and pinned). */
  personaBudget?: number;
}

export interface UserMemoryGroup {
  tgUserId: number;
  subject: string;
  items: WeightedItem[];
}

export interface ContextSelection {
  chat: WeightedItem[];
  /** Sender first, then other recently-active participants ordered by their top fact's weight. */
  users: UserMemoryGroup[];
  /** Voice/style directives — kept out of the factual chat budget so they can't crowd it. */
  persona: WeightedItem[];
}

function byWeightDesc(now: number, halfLifeDays: number) {
  return (a: WeightedItem, b: WeightedItem): number =>
    effectiveWeight(b, now, halfLifeDays) - effectiveWeight(a, now, halfLifeDays);
}

export function selectPersona(items: WeightedItem[], now: number, halfLifeDays: number, limit: number) {
  return items.filter(i => i.scope === 'persona').sort(byWeightDesc(now, halfLifeDays)).slice(0, limit);
}

/**
 * Pick the tight working set to inject into the LLM context: the top shared chat
 * facts, the top facts about the current sender, and a fact or two about each other
 * recently-active participant — all by effective weight, within the given budgets.
 */
export function selectForContext(items: WeightedItem[], b: ContextBudgets): ContextSelection {
  const cmp = byWeightDesc(b.now, b.halfLifeDays);
  const otherBudget = b.otherUserBudget ?? 1;
  const maxOthers = b.maxOtherUsers ?? 4;

  // Shared chat facts: pinned (explicitly remembered) facts are GUARANTEED in — they
  // get their own generous budget so they can't be squeezed out by rotating passive
  // trivia — then the top passive facts fill the rotating budget. Pinned first (they
  // already outrank passive by weight), so a remembered fact always reaches the model.
  const chatItems = items.filter((i) => i.scope === 'chat');
  const pinnedChat = chatItems
    .filter((i) => i.source === 'explicit')
    .sort(cmp)
    .slice(0, b.pinnedChatBudget ?? 24);
  const passiveChat = chatItems
    .filter((i) => i.source !== 'explicit')
    .sort(cmp)
    .slice(0, b.chatBudget);
  const chat = [...pinnedChat, ...passiveChat];

  // Voice/style directives ride in their own section, so a chat with a rich persona
  // never spends its factual chat budget on tone instructions.
  const persona = selectPersona(items, b.now, b.halfLifeDays, b.personaBudget ?? 20);

  const userItems = items.filter((i) => i.scope === 'user' && i.tgUserId !== null);

  const sender = userItems
    .filter((i) => i.tgUserId === b.senderTgUserId)
    .sort(cmp)
    .slice(0, b.userBudget);

  const users: UserMemoryGroup[] = [];
  if (sender.length > 0) {
    users.push({ tgUserId: b.senderTgUserId, subject: sender[0]!.subject, items: sender });
  }

  // Other participants currently in the conversation: one (or a few) facts each.
  const others = new Map<number, WeightedItem[]>();
  for (const item of userItems) {
    const uid = item.tgUserId!;
    if (uid === b.senderTgUserId) continue;
    if (!b.recentParticipantIds.includes(uid)) continue;
    const bucket = others.get(uid);
    if (bucket) bucket.push(item);
    else others.set(uid, [item]);
  }
  const otherGroups: UserMemoryGroup[] = [];
  for (const [uid, list] of others) {
    const top = list.sort(cmp).slice(0, otherBudget);
    if (top.length > 0) otherGroups.push({ tgUserId: uid, subject: top[0]!.subject, items: top });
  }
  // Strongest other participants first; cap how many we include.
  otherGroups.sort((a, c) => cmp(a.items[0]!, c.items[0]!));
  users.push(...otherGroups.slice(0, maxOthers));

  return { chat, users, persona };
}

/**
 * Decide which passive items to forget to keep storage within `max`. Explicit/pinned
 * items are exempt from the cap; among passive items, the lowest-weight ones beyond
 * the cap are returned for deletion. Returns the ids to delete.
 */
export function selectForPrune(
  items: WeightedItem[],
  max: number,
  now: number,
  halfLifeDays: number,
): number[] {
  const passive = items.filter((i) => i.source !== 'explicit');
  if (passive.length <= max) return [];
  const ranked = [...passive].sort(byWeightDesc(now, halfLifeDays));
  return ranked.slice(max).map((i) => i.id);
}
