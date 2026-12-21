import { parseIdentity } from '../../core/people.js';
import { normalizeName } from '../../util/ids.js';
import { invalidateNicknameProfile } from './nameAlias.repo.js';
import { personLabels } from './people.repo.js';
import { getDb } from '../client.js';
import {
  effectiveWeight,
  normalizeForDedup,
  selectForContext,
  selectPersona,
  selectForPrune,
  MAX_IMPORTANCE,
  MIN_IMPORTANCE,
  REINFORCE_IMPORTANCE_STEP,
  type WeightedItem,
  type MemoryKind,
  type ContextSelection,
} from '../../util/memoryWeight.js';
import { looksLikeExpense } from '../../util/money.js';
import { searchMemory as searchMemoryItems, type MemoryHit } from '../../util/memorySearch.js';

export type MemoryScope = 'chat' | 'user' | 'persona';

/**
 * Duplicate-detection key for a fact: its identity bucket (a specific user, else the
 * scope) plus the normalized content. Two rows with the same key say the same thing
 * about the same subject, so one can fold into the other instead of both being stored.
 */
function dedupKey(
  scope: MemoryScope,
  tgUserId: number | null,
  subject: string,
  content: string,
): string {
  const who =
    scope === 'user'
      ? tgUserId !== null
        ? `u:${tgUserId}`
        : `s:${normalizeForDedup(subject)}`
      : scope;
  // A question must never promote a passive guess into a confirmed alias.
  const pair = parseIdentity(content);
  if (pair) return `${who}|identity|${normalizeName(pair.alias)}|${normalizeName(pair.target)}`;
  return `${who}|${normalizeForDedup(content)}`;
}
export type MemorySource = 'passive' | 'explicit';

/** A stored memory item (one row of chat_memory_item). */
export interface MemoryItem extends WeightedItem {
  chatId: number;
  createdAt: number;
}

/** A new passive fact produced by the extractor before it is persisted. */
export interface MemoryDraft {
  scope: MemoryScope;
  tgUserId: number | null;
  subject: string;
  content: string;
  importance: number;
  /** trait (durable, the default) or status (current state — decays fast, expires). */
  kind?: MemoryKind;
}

/** A buffered message awaiting the next extraction batch, with its sender. */
export interface MemorySample {
  tgUserId: number;
  senderName: string;
  content: string;
}

// --- sample buffer ----------------------------------------------------------

/** Buffer an incoming message (with its sender) for the next extraction batch. */
export function recordSample(
  chatId: number,
  tgUserId: number,
  senderName: string,
  content: string,
): void {
  getDb()
    .prepare(
      `INSERT INTO chat_memory_sample (chat_id, tg_user_id, sender_name, content, created_at)
       VALUES (?, ?, ?, ?, unixepoch() * 1000)`,
    )
    .run(chatId, tgUserId, senderName, content);
}

/** How many samples are buffered for a chat, and the timestamp of the oldest. */
export function sampleStats(chatId: number): { count: number; oldestAt: number | null } {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS count, MIN(created_at) AS oldest
       FROM chat_memory_sample WHERE chat_id = ?`,
    )
    .get(chatId) as { count: number; oldest: number | null };
  return { count: row.count, oldestAt: row.oldest };
}

/**
 * Take ownership of a chat's buffered samples: read them, then delete them in one
 * transaction so a concurrent flush can't process the same messages twice.
 */
export function claimSamples(chatId: number): MemorySample[] {
  const db = getDb();
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT tg_user_id, sender_name, content FROM chat_memory_sample
         WHERE chat_id = ? ORDER BY created_at ASC, id ASC`,
      )
      .all(chatId) as { tg_user_id: number; sender_name: string; content: string }[];
    if (rows.length > 0) {
      db.prepare('DELETE FROM chat_memory_sample WHERE chat_id = ?').run(chatId);
    }
    return rows.map((r) => ({
      tgUserId: r.tg_user_id,
      senderName: r.sender_name,
      content: r.content,
    }));
  })();
}

/** Chats with at least one sample older than `cutoff` (for the periodic flush). */
export function staleSampleChats(cutoff: number): number[] {
  const rows = getDb()
    .prepare(`SELECT DISTINCT chat_id FROM chat_memory_sample WHERE created_at <= ?`)
    .all(cutoff) as { chat_id: number }[];
  return rows.map((r) => r.chat_id);
}

// --- memory store -----------------------------------------------------------

interface ItemRow {
  id: number;
  chat_id: number;
  scope: MemoryScope;
  tg_user_id: number | null;
  subject: string;
  content: string;
  importance: number;
  reinforce: number;
  source: MemorySource;
  kind: MemoryKind;
  created_at: number;
  last_seen: number;
}

function mapRow(r: ItemRow): MemoryItem {
  return {
    id: r.id,
    chatId: r.chat_id,
    scope: r.scope,
    tgUserId: r.tg_user_id,
    subject: r.subject,
    content: r.content,
    importance: r.importance,
    reinforce: r.reinforce,
    source: r.source,
    kind: r.kind,
    createdAt: r.created_at,
    lastSeen: r.last_seen,
  };
}

/** Every memory item for a chat (unranked) — used for context selection and pruning. */
export function getAllItems(chatId: number): MemoryItem[] {
  const rows = getDb()
    .prepare(`SELECT * FROM chat_memory_item WHERE chat_id = ?`)
    .all(chatId) as ItemRow[];
  return rows.map(mapRow);
}

/**
 * Insert a batch of extracted passive facts. Blank content is skipped, expense-like
 * lines are dropped (money belongs in the provider, not memory), and a fact that
 * exactly restates an existing one (same subject + normalized content) reinforces
 * that row instead of piling up a near-duplicate.
 */
export function recordMemoryItems(chatId: number, drafts: MemoryDraft[]): void {
  const db = getDb();
  const byKey = new Map<string, number>();
  for (const it of getAllItems(chatId)) {
    byKey.set(dedupKey(it.scope, it.tgUserId, it.subject, it.content), it.id);
  }
  const stmt = db.prepare(
    `INSERT INTO chat_memory_item
       (chat_id, scope, tg_user_id, subject, content, importance, reinforce, source, kind, created_at, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'passive', ?, unixepoch() * 1000, unixepoch() * 1000)`,
  );
  const reinforceIds: number[] = [];
  const run = db.transaction((items: MemoryDraft[]) => {
    const seen = new Set<string>();
    for (const d of items) {
      const content = d.content.trim();
      if (!content) continue;
      if (looksLikeExpense(content)) continue; // expenses live in Splid, not memory
      const tgUserId = d.scope === 'user' ? d.tgUserId : null;
      const subject = d.scope === 'user' ? d.subject.trim() : '';
      const key = dedupKey(d.scope, tgUserId, subject, content);
      if (seen.has(key)) continue; // collapse dupes within the same batch
      seen.add(key);
      const existingId = byKey.get(key);
      if (existingId !== undefined) {
        reinforceIds.push(existingId); // restatement → reinforce, don't duplicate
        continue;
      }
      const importance = Math.min(MAX_IMPORTANCE, Math.max(MIN_IMPORTANCE, d.importance));
      const kind: MemoryKind = d.kind === 'status' ? 'status' : 'trait';
      const res = stmt.run(chatId, d.scope, tgUserId, subject, content, importance, kind);
      byKey.set(key, Number(res.lastInsertRowid));
    }
  });
  run(drafts);
  reinforceItems(chatId, reinforceIds);
}

/**
 * Reinforce existing facts the extractor flagged as re-mentioned: bump the
 * reinforcement count, refresh last_seen (resetting decay) and nudge importance up
 * a notch (capped). Ignores ids that don't belong to the chat.
 */
export function reinforceItems(chatId: number, ids: number[]): void {
  if (ids.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(
    `UPDATE chat_memory_item
       SET reinforce = reinforce + 1,
           last_seen = unixepoch() * 1000,
           importance = MIN(?, importance + ?)
     WHERE id = ? AND chat_id = ?`,
  );
  const run = db.transaction((list: number[]) => {
    for (const id of list) stmt.run(MAX_IMPORTANCE, REINFORCE_IMPORTANCE_STEP, id, chatId);
  });
  run(ids);
}

/**
 * Insert an explicitly remembered, pinned fact (from the `remember` tool /
 * `/remember`). Defaults to chat-scope; pass scope='user' with a subject (and
 * optional tg_user_id) to attribute it to a person. Returns the new row id.
 */
export function insertPinned(
  chatId: number,
  content: string,
  opts: { scope?: MemoryScope; subject?: string; tgUserId?: number | null } = {},
): number {
  const scope = opts.scope ?? 'chat';
  const subject = scope === 'user' ? (opts.subject ?? '').trim() : '';
  const tgUserId = scope === 'user' ? (opts.tgUserId ?? null) : null;
  const text = content.trim();
  const db = getDb();

  // If this fact is already known (even as a decaying passive item), don't duplicate:
  // promote it to pinned, reinforce it and refresh its recency, then return its id.
  const key = dedupKey(scope, tgUserId, subject, text);
  const existing = getAllItems(chatId).find(
    (i) => dedupKey(i.scope, i.tgUserId, i.subject, i.content) === key,
  );
  if (existing) {
    db.prepare(
      `UPDATE chat_memory_item
         SET source = 'explicit',
             reinforce = reinforce + 1,
             importance = MIN(?, importance + ?),
             last_seen = unixepoch() * 1000
       WHERE id = ? AND chat_id = ?`,
    ).run(MAX_IMPORTANCE, REINFORCE_IMPORTANCE_STEP, existing.id, chatId);
    return existing.id;
  }

  const res = db
    .prepare(
      `INSERT INTO chat_memory_item
         (chat_id, scope, tg_user_id, subject, content, importance, reinforce, source, created_at, last_seen)
       VALUES (?, ?, ?, ?, ?, 3, 0, 'explicit', unixepoch() * 1000, unixepoch() * 1000)`,
    )
    .run(chatId, scope, tgUserId, subject, text);
  return Number(res.lastInsertRowid);
}

/**
 * Reclassify one item's scope in place (e.g. moving a voice/style directive out of
 * factual chat memory into the 'persona' bucket so it no longer competes for the chat
 * fact budget). Moving to 'persona' also pins it (explicit, never pruned) and drops any
 * per-person attribution. Returns the item's content, or null if the id isn't in the chat.
 */
export function setItemScope(chatId: number, id: number, scope: MemoryScope): string | null {
  const db = getDb();
  const row = db
    .prepare('SELECT content FROM chat_memory_item WHERE id = ? AND chat_id = ?')
    .get(id, chatId) as { content: string } | undefined;
  if (!row) return null;
  if (scope === 'persona') {
    db.prepare(
      `UPDATE chat_memory_item
         SET scope = 'persona', source = 'explicit', tg_user_id = NULL, subject = '',
             last_seen = unixepoch() * 1000
       WHERE id = ? AND chat_id = ?`,
    ).run(id, chatId);
  } else {
    db.prepare(`UPDATE chat_memory_item SET scope = ? WHERE id = ? AND chat_id = ?`).run(
      scope,
      id,
      chatId,
    );
  }
  return row.content;
}

/**
 * Collapse duplicate memory items in one pass: facts with the same identity + normalized
 * content are merged into the strongest survivor (pinned beats passive, then highest
 * weight), whose reinforcement absorbs the folded rows. Returns how many rows were
 * removed. Use to clean a store that accumulated duplicates before dedup-on-insert.
 */
export function dedupeMemory(chatId: number, halfLifeDays: number): number {
  const items = getAllItems(chatId);
  const groups = new Map<string, MemoryItem[]>();
  for (const it of items) {
    const key = dedupKey(it.scope, it.tgUserId, it.subject, it.content);
    const bucket = groups.get(key);
    if (bucket) bucket.push(it);
    else groups.set(key, [it]);
  }

  const now = Date.now();
  const toDelete: number[] = [];
  const bumps: { id: number; add: number }[] = [];
  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue;
    bucket.sort((a, b) => {
      if (a.source !== b.source) return a.source === 'explicit' ? -1 : 1;
      return effectiveWeight(b, now, halfLifeDays) - effectiveWeight(a, now, halfLifeDays);
    });
    const [keep, ...drop] = bucket;
    // The survivor absorbs each folded row (one re-mention each, plus its own count).
    const add = drop.reduce((sum, d) => sum + 1 + d.reinforce, 0);
    bumps.push({ id: keep!.id, add });
    for (const d of drop) toDelete.push(d.id);
  }
  if (toDelete.length === 0) return 0;

  const db = getDb();
  const bump = db.prepare(
    `UPDATE chat_memory_item
       SET reinforce = reinforce + ?, last_seen = unixepoch() * 1000
     WHERE id = ?`,
  );
  const del = db.prepare('DELETE FROM chat_memory_item WHERE id = ?');
  db.transaction(() => {
    for (const b of bumps) bump.run(b.add, b.id);
    for (const id of toDelete) del.run(id);
  })();
  return toDelete.length;
}

/**
 * Hard-expire passive STATUS facts not mentioned for `ttlDays`. A status is a
 * claim about NOW («сейчас во Вьетнаме»), so past its shelf life it isn't a faded
 * memory — it's misinformation, and recall_memory would still surface it. Done
 * deterministically (age check, not model judgement), like the expense sweep.
 * Traits and pinned facts are untouched. Returns how many rows were removed.
 */
export function expireStatuses(chatId: number, ttlDays: number): number {
  const res = getDb()
    .prepare(
      `DELETE FROM chat_memory_item
       WHERE chat_id = ? AND kind = 'status' AND source = 'passive' AND last_seen < ?`,
    )
    .run(chatId, Date.now() - ttlDays * 86_400_000);
  return res.changes;
}

/** Keep storage within `max` passive items; delete the lowest-weight overflow. */
export function pruneMemory(chatId: number, max: number, halfLifeDays: number): void {
  const items = getAllItems(chatId);
  const toDelete = selectForPrune(items, max, Date.now(), halfLifeDays);
  if (toDelete.length === 0) return;
  const db = getDb();
  const stmt = db.prepare('DELETE FROM chat_memory_item WHERE id = ?');
  db.transaction((ids: number[]) => {
    for (const id of ids) stmt.run(id);
  })(toDelete);
}

function personalizedItems(chatId: number) {
  const items = getAllItems(chatId);
  if (chatId >= 0 || !items.some(i => i.scope === 'user')) return items;
  const label = personLabels(chatId);
  return items.map(i => i.scope === 'user' ? { ...i, subject: label(i.subject, i.tgUserId) } : i);
}

/** Build the tight working set to inject into the assistant context. */
export function getMemoryForContext(
  chatId: number,
  opts: {
    senderTgUserId: number;
    recentParticipantIds: number[];
    halfLifeDays: number;
    chatBudget: number;
    userBudget: number;
    pinnedChatBudget?: number;
    otherUserBudget?: number;
    maxOtherUsers?: number;
    personaBudget?: number;
  },
): ContextSelection {
  return selectForContext(personalizedItems(chatId), {
    now: Date.now(),
    halfLifeDays: opts.halfLifeDays,
    senderTgUserId: opts.senderTgUserId,
    recentParticipantIds: opts.recentParticipantIds,
    chatBudget: opts.chatBudget,
    userBudget: opts.userBudget,
    pinnedChatBudget: opts.pinnedChatBudget,
    otherUserBudget: opts.otherUserBudget,
    maxOtherUsers: opts.maxOtherUsers,
    personaBudget: opts.personaBudget,
  });
}

/**
 * Search a chat's ENTIRE memory store by free text — the deep tier behind the
 * `recall_memory` tool. The weighted working set injected into every turn is
 * deliberately tiny; this is how the model reaches the rest without paying for it
 * on turns that don't need it.
 */
export function searchMemory(
  chatId: number,
  query: string,
  opts: { about?: string | null; limit: number; halfLifeDays: number },
): MemoryHit<MemoryItem>[] {
  return searchMemoryItems(personalizedItems(chatId), query, {
    about: opts.about ?? null,
    limit: opts.limit,
    now: Date.now(),
    halfLifeDays: opts.halfLifeDays,
  });
}

/**
 * Distinct people the store holds per-person facts about — the "who" half of the
 * depth hint's topic index. Cheap (one DISTINCT over short strings) and paid only
 * on turns that build a context block.
 */
export function memorySubjects(chatId: number): string[] {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT subject FROM chat_memory_item
       WHERE chat_id = ? AND scope = 'user' AND subject <> ''
       ORDER BY subject`,
    )
    .all(chatId) as { subject: string }[];
  return rows.map((r) => r.subject);
}

/** How many facts the chat holds, split by tier (for the context hint and /chat). */
export function memoryStats(chatId: number): { total: number; pinned: number; persona: number } {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN source = 'explicit' AND scope <> 'persona' THEN 1 ELSE 0 END) AS pinned,
              SUM(CASE WHEN scope = 'persona' THEN 1 ELSE 0 END) AS persona
       FROM chat_memory_item WHERE chat_id = ?`,
    )
    .get(chatId) as { total: number; pinned: number | null; persona: number | null };
  return { total: row.total, pinned: row.pinned ?? 0, persona: row.persona ?? 0 };
}

/** A memory item prepared for `/memory` display, pinned first then by weight. */
export interface DisplayItem {
  id: number;
  content: string;
  scope: MemoryScope;
  subject: string;
  pinned: boolean;
  /** Current-state fact (fast decay + expiry), shown with its own tag. */
  status: boolean;
}

/**
 * All memory items ordered for display/editing: pinned (explicit) first, then by
 * effective weight. The returned order is stable so `/forget <N>` maps a shown
 * index back to a real row id.
 */
export function listMemoryItemsForDisplay(chatId: number, halfLifeDays: number): DisplayItem[] {
  const now = Date.now();
  return getAllItems(chatId)
    .sort((a, b) => {
      if (a.source !== b.source) return a.source === 'explicit' ? -1 : 1;
      return effectiveWeight(b, now, halfLifeDays) - effectiveWeight(a, now, halfLifeDays);
    })
    .map((i) => ({
      id: i.id,
      content: i.content,
      scope: i.scope,
      subject: i.subject,
      pinned: i.source === 'explicit',
      status: i.kind === 'status',
    }));
}

/**
 * Find one stored fact by free text, forgivingly: a normalized exact match wins;
 * failing that, a UNIQUE normalized containment match (the query contains a stored
 * fact or vice-versa). Returns the single match, or null when nothing matches or the
 * match is ambiguous (so a vague query never nukes the wrong fact). Used to resolve the
 * facts the model names in `remember.replaces` / `edit_memory.find` back to real rows.
 */
export function findMemoryItemByText(chatId: number, text: string): MemoryItem | null {
  const q = normalizeForDedup(text);
  if (!q) return null;
  const items = getAllItems(chatId);
  const exact = items.filter((i) => normalizeForDedup(i.content) === q);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) return null; // ambiguous — refuse rather than guess
  const near = items.filter((i) => {
    const c = normalizeForDedup(i.content);
    // Skip facts that normalize to nothing (emoji/punctuation-only): an empty string is
    // a substring of every query, so it would act as a universal wildcard and match — and
    // possibly delete/overwrite — the wrong row.
    if (!c) return false;
    return c.includes(q) || q.includes(c);
  });
  return near.length === 1 ? near[0]! : null;
}

/**
 * Overwrite one item's content in place (keeping its id, scope, source and
 * reinforcement history) and refresh its recency. Returns the OLD content, or null if
 * the id isn't in the chat. This is the surgical "fix an existing fact" path.
 *
 * If the edit would make this fact identical (same identity + normalized content) to
 * another existing item, they are FOLDED instead: the other row absorbs a reinforce and
 * this row is deleted — keeping the module's no-duplicate invariant, so the text stays
 * findable by the tools (two exact matches would otherwise resolve to null forever).
 */
export function editMemoryItemContent(chatId: number, id: number, content: string): string | null {
  const db = getDb();
  const row = db
    .prepare('SELECT scope, tg_user_id, subject, content FROM chat_memory_item WHERE id = ? AND chat_id = ?')
    .get(id, chatId) as
    | { scope: MemoryScope; tg_user_id: number | null; subject: string; content: string }
    | undefined;
  if (!row) return null;
  const text = content.trim();
  if (row.content !== text) invalidateNicknameProfile(chatId,id);
  const key = dedupKey(row.scope, row.tg_user_id, row.subject, text);
  const collision = getAllItems(chatId).find(
    (i) => i.id !== id && dedupKey(i.scope, i.tgUserId, i.subject, i.content) === key,
  );
  if (collision) {
    db.transaction(() => {
      db.prepare(
        `UPDATE chat_memory_item SET reinforce = reinforce + 1, last_seen = unixepoch() * 1000
         WHERE id = ?`,
      ).run(collision.id);
      db.prepare('DELETE FROM chat_memory_item WHERE id = ? AND chat_id = ?').run(id, chatId);
    })();
    return row.content;
  }
  db.prepare(
    `UPDATE chat_memory_item SET content = ?, last_seen = unixepoch() * 1000
     WHERE id = ? AND chat_id = ?`,
  ).run(text, id, chatId);
  return row.content;
}

/** Delete one item by id (scoped to the chat). Returns its content, or null. */
export function removeMemoryItem(chatId: number, id: number): string | null {
  const db = getDb();
  const row = db
    .prepare('SELECT content FROM chat_memory_item WHERE id = ? AND chat_id = ?')
    .get(id, chatId) as { content: string } | undefined;
  if (!row) return null;
  invalidateNicknameProfile(chatId,id);
  db.prepare('DELETE FROM chat_memory_item WHERE id = ? AND chat_id = ?').run(id, chatId);
  return row.content;
}

/**
 * Apply a reconciliation plan to a chat's memory: rewrite the consolidated survivors
 * first (edits), then remove the contradicted/stale/duplicate rows (deletes). Both are
 * scoped to the chat and no-op on ids that aren't in it, so a stale plan can't touch the
 * wrong data. A delete whose id was just edited is skipped (the edit keeps the survivor).
 * Returns how many rows were edited/deleted.
 */
export function applyReconcilePlan(
  chatId: number,
  plan: { deletes: { id: number }[]; edits: { id: number; content: string }[] },
): { edited: number; deleted: number } {
  let edited = 0;
  const editedIds = new Set<number>();
  for (const e of plan.edits) {
    if (editMemoryItemContent(chatId, e.id, e.content) !== null) {
      edited++;
      editedIds.add(e.id);
    }
  }
  let deleted = 0;
  for (const d of plan.deletes) {
    if (editedIds.has(d.id)) continue;
    if (removeMemoryItem(chatId, d.id) !== null) deleted++;
  }
  return { edited, deleted };
}

/** Wipe a chat's memory items and any buffered samples. */
export function clearMemoryItems(chatId: number): void {
  const db = getDb();
  db.prepare('DELETE FROM chat_memory_item WHERE chat_id = ?').run(chatId);
  db.prepare('DELETE FROM chat_memory_sample WHERE chat_id = ?').run(chatId);
}

/** Only curated style notes may reach the optional confirmation aside. */
export function getVoiceDirectives(chatId: number, limit: number, halfLifeDays: number): string[] {
  const rows = getDb()
    .prepare("SELECT * FROM chat_memory_item WHERE chat_id = ? AND scope = 'persona'")
    .all(chatId) as ItemRow[];
  return selectPersona(rows.map(mapRow), Date.now(), halfLifeDays, limit).map(item => item.content);
}
