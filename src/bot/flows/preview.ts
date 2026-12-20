import type { Context } from 'grammy';
import type { ExpenseDraft, Member, Split } from '../../core/types.js';
import { formatMoney } from '../../util/money.js';
import { createPending, type PendingSource } from '../../db/repos/pending.repo.js';
import { previewKeyboard } from '../keyboards.js';
import { setEditTarget } from '../editTargets.js';
import { setQuip } from '../quipCache.js';
import { expenseQuip } from '../../llm/expenseQuip.js';
import { getChatMode, isChatHumorEnabled } from '../../db/repos/chatSettings.repo.js';
import { modeAllowsHumor } from '../../modes.js';

/**
 * Generate the expense's comic riff in the BACKGROUND and stash it by pendingId,
 * so the confirmation can render it instantly without an OpenAI call on the button
 * tap. Fire-and-forget and best-effort: any failure just leaves no cached joke.
 * Called when a preview is shown (and again after a reword changes the title).
 * Skipped entirely for a chat whose humor was switched off (/humor <chatId> off)
 * or whose MODE doesn't joke at all (the calm assistant, the tutor).
 */
export function prepareQuip(pendingId: string, title: string, chatId: number): void {
  if (!modeAllowsHumor(getChatMode(chatId)) || !isChatHumorEnabled(chatId)) return;
  void expenseQuip(title)
    .then((quip) => {
      if (quip) setQuip(pendingId, quip);
    })
    .catch(() => {
      /* decorative; never surfaces */
    });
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
      if (p.share != null) return `${name} (${Math.round(p.share * 100)}%)`;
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
