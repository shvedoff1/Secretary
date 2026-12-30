import type { Context } from 'grammy';
import type { ExpenseDraft, Member, Split } from '../../core/types.js';
import { formatMoney } from '../../util/money.js';
import { createPending, type PendingSource } from '../../db/repos/pending.repo.js';
import { previewKeyboard } from '../keyboards.js';
import { setEditTarget } from '../editTargets.js';
import { beginQuip, clearQuip, takeQuip } from '../quipCache.js';
import { expenseQuip, isExpenseQuipEnabled, type QuipVoice } from '../../llm/expenseQuip.js';
import { humorPersonaForMode } from '../../llm/humorize.js';
import { getChatMode, getPersonaPrompt, isChatHumorEnabled } from '../../db/repos/chatSettings.repo.js';
import { getVoiceLexicon } from '../../db/repos/lexicon.repo.js';
import { getVoiceDirectives } from '../../db/repos/memoryItem.repo.js';
import { loadConfig } from '../../config.js';
import { modeAllowsHumor } from '../../modes.js';
import { logger } from '../../logger.js';

function quipVoice(chatId: number): QuipVoice | null {
  try {
    if (!isExpenseQuipEnabled()) return null;
    const mode = getChatMode(chatId);
    if (!modeAllowsHumor(mode) || !isChatHumorEnabled(chatId)) return null;
    const cfg = loadConfig();
    return {
      persona: humorPersonaForMode(mode, mode === 'custom' ? getPersonaPrompt(chatId) : null),
      lexicon: cfg.ENABLE_SLANG ? getVoiceLexicon(chatId, cfg.LEXICON_MAX_TERMS) : [],
      directives: cfg.ENABLE_MEMORY
        ? getVoiceDirectives(chatId, cfg.MEMORY_CONTEXT_PERSONA, cfg.MEMORY_HALFLIFE_DAYS)
        : [],
    };
  } catch (err) {
    // Style lookup is optional, including after a successful provider write.
    logger.warn({ err, chatId }, 'expense voice unavailable');
    return null;
  }
}

// Never wait for generation on the confirmation path.
export function prepareQuip(pendingId: string, title: string, chatId: number): void {
  const voice = quipVoice(chatId);
  if (!voice) return clearQuip(pendingId);
  const finish = beginQuip(pendingId, JSON.stringify(voice));
  void expenseQuip(title, voice).then(finish).catch(() => finish(null));
}

// The admin can change /mode, /prompt, /humor or /slang between preview and tap.
export function takeCurrentQuip(pendingId: string, chatId: number): string | undefined {
  const voice = quipVoice(chatId);
  if (!voice) {
    clearQuip(pendingId);
    return;
  }
  return takeQuip(pendingId, JSON.stringify(voice));
}

export function renderDraft(
  draft: ExpenseDraft,
  nameOf: (id: string) => string,
  roster?: string[],
): string {
  const lines: string[] = [];
  lines.push(`🧾 ${draft.title}`);
  lines.push(`💰 ${formatMoney(draft.amountMinor, draft.currency)}`);

  const payerNames = draft.payers.map((p) => nameOf(p.memberId)).join(', ');
  lines.push(`👤 Платил: ${payerNames || '—'}`);
  lines.push(`👥 Делим на: ${describeProfiteers(draft.profiteers, nameOf)}`);

  if (draft.unresolved.length > 0) {
    lines.push(`⚠️ Не распознаны: ${draft.unresolved.join(', ')}`);
    if (roster && roster.length > 0) {
      lines.push(`Участники группы: ${roster.join(', ')}`);
    }
    lines.push('Клички можно проверить и подтвердить через /aliases.');
    lines.push('✏️ Ответь на это сообщение и уточни, кто это (напр. «это Миша»).');
  }
  if (draft.notes) lines.push(`📝 ${draft.notes}`);
  if (draft.confidence < 0.6) {
    lines.push(`🤔 Не очень уверен (${Math.round(draft.confidence * 100)}%) — проверьте.`);
  }
  return lines.join('\n');
}

/**
 * Final message shown after the expense is recorded. Unlike the one-line
 * confirmation it keeps the meaningful details (payer, split, notes) so they
 * aren't lost when the preview message is edited in place. Rendered from the
 * draft (not the preview text) so it's correct even on the retry path.
 *
 * `quip` is an optional comic riff appended at the very bottom (a separate block,
 * never mixed with the data lines). It is display-only and added AFTER the
 * expense is already written, so it can never affect the recorded amounts/names.
 */
export function renderConfirmed(
  draft: ExpenseDraft,
  nameOf: (id: string) => string,
  providerName: string,
  quip?: string | null,
): string {
  const lines = [`✅ Записано в ${providerName}`];
  lines.push(`🧾 ${draft.title}`);
  lines.push(`💰 ${formatMoney(draft.amountMinor, draft.currency)}`);
  const payerNames = draft.payers.map((p) => nameOf(p.memberId)).join(', ');
  lines.push(`👤 Платил: ${payerNames || '—'}`);
  lines.push(`👥 Делим на: ${describeProfiteers(draft.profiteers, nameOf)}`);
  if (draft.notes) lines.push(`📝 ${draft.notes}`);
  const text = lines.join('\n');
  return quip?.trim() ? `${text}\n\n${quip.trim()}` : text;
}

// Keep thirds and similar repeating fractions intact in previews, including
// the preview a model sees when the user replies to change only the price.
function describeShare(share: number): string {
  for (let d = 3; d <= 12; d++) {
    const n = Math.round(share * d);
    if (n > 0 && n < d && (100 * n) % d !== 0 && Math.abs(share - n / d) < 1e-8) {
      return `${n}/${d}`;
    }
  }
  return `${Number((share * 100).toFixed(2))}%`;
}

function describeProfiteers(
  profiteers: Split[],
  nameOf: (id: string) => string,
): string {
  if (profiteers.length === 0) return '—';
  const uneven = profiteers.some((p) => p.amount != null || p.share != null);
  if (!uneven) return profiteers.map((p) => nameOf(p.memberId)).join(', ');
  return profiteers
    .map((p) => {
      const name = nameOf(p.memberId);
      if (p.amount != null) return `${name} (фикс.)`;
      if (p.share != null) return `${name} (${describeShare(p.share)})`;
      return name;
    })
    .join(', ');
}

export function nameMapFromMembers(members: Member[]): (id: string) => string {
  const map = new Map(members.map((m) => [m.id, m.name]));
  return (id: string) => map.get(id) ?? '(?)';
}

export async function presentDraft(
  ctx: Context,
  args: {
    chatId: number;
    tgUserId: number;
    draft: ExpenseDraft;
    source: PendingSource;
    members: Member[];
  },
): Promise<void> {
  const pending = createPending({
    chatId: args.chatId,
    tgUserId: args.tgUserId,
    draft: args.draft,
    source: args.source,
  });

  const text = renderDraft(
    args.draft,
    nameMapFromMembers(args.members),
    args.members.map((m) => m.name),
  );
  const sent = await ctx.reply(text, {
    reply_markup: previewKeyboard(pending.id),
  });
  // Allow rewording by replying to this preview message.
  setEditTarget(args.chatId, sent.message_id, pending.id);
  // Pre-generate the joke now (in the background) so confirming is instant.
  prepareQuip(pending.id, args.draft.title, args.chatId);
}
