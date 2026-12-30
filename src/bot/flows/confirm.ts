import type { Context } from 'grammy';
import type { Member } from '../../core/types.js';
import { getProvider } from '../../core/registry.js';
import { ProviderError } from '../../core/provider.js';
import { getChatConfig } from '../../db/repos/chatConfig.repo.js';
import {
  getPending,
  claimForConfirm,
  setStatus,
  type Pending,
} from '../../db/repos/pending.repo.js';
import { recordAudit } from '../../db/repos/audit.repo.js';
import { previewKeyboard } from '../keyboards.js';
import { renderConfirmed, nameMapFromMembers, takeCurrentQuip } from './preview.js';
import { clearEditTarget } from '../editTargets.js';
import { clearQuip } from '../quipCache.js';
import { logger } from '../../logger.js';
import { chatLabel } from '../permissions.js';
import { isOwnerDm } from './privateExpense.js';

function matchesPreview(ctx: Context, pending: Pending): boolean {
  const messageId = ctx.callbackQuery?.message?.message_id;
  if (!messageId) return false;
  if (pending.privateMessageId !== null) {
    return isOwnerDm(ctx) && ctx.from?.id === pending.tgUserId && messageId === pending.privateMessageId;
  }
  return ctx.chat?.id === pending.chatId && ctx.chat.type !== 'private';
}

/** Handles callback queries with the `e:` prefix (expense preview actions). */
export async function handleExpenseCallback(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data ?? '';
  const parts = data.split(':');
  const action = parts[1];
  const pendingId = parts[2];
  if (!action || !pendingId) {
    await ctx.answerCallbackQuery();
    return;
  }
  const pending = getPending(pendingId);
  // Private drafts are owned by a single DM, even though chatId points to
  // the group for Splid. An old or forwarded keyboard cannot authorize a write.
  if (!pending || !matchesPreview(ctx, pending) || (action === 'rt' && pending.privateMessageId !== null)) {
    await ctx.answerCallbackQuery({ text: 'Черновик недоступен.' });
    return;
  }
  const dismissRetry = action === 'no' && pending.privateMessageId === null && pending.status === 'confirmed';
  if (!dismissRetry && pending.status !== (action === 'rt' ? 'confirmed' : 'awaiting')) {
    await ctx.answerCallbackQuery({ text: 'Черновик уже обработан или устарел.' });
    return;
  }

  switch (action) {
    case 'no':
      return cancel(ctx, pendingId);
    case 'ed':
      await ctx.answerCallbackQuery({
        text: 'Ответьте на это сообщение исправленным текстом — я пересоберу трату.',
        show_alert: false,
      });
      return;
    case 'ok':
    case 'rt':
      return submit(ctx, pending, action === 'rt');
    default:
      await ctx.answerCallbackQuery();
  }
}

async function cancel(ctx: Context, pendingId: string): Promise<void> {
  setStatus(pendingId, 'cancelled');
  clearQuip(pendingId); // drop the pre-generated joke for an abandoned preview
  await ctx.answerCallbackQuery({ text: 'Отменено' });
  await safeEdit(ctx, '❌ Отменено.');
  if (ctx.chat) clearEditTarget(ctx.chat.id, ctx.callbackQuery!.message!.message_id);
}

async function submit(
  ctx: Context,
  pending: Pending,
  isRetry: boolean,
): Promise<void> {
  const pendingId = pending.id;
  const privatePreview = pending.privateMessageId !== null;
  if (pending.draft.unresolved.length > 0) {
    await ctx.answerCallbackQuery({
      text: 'Сначала исправьте нераспознанных участников (✏️).',
      show_alert: true,
    });
    return;
  }

  const cfg = getChatConfig(pending.chatId);
  if (!cfg?.provider_group_id) {
    await ctx.answerCallbackQuery({ text: 'Чат не настроен (/group).', show_alert: true });
    return;
  }

  await ctx.answerCallbackQuery({ text: 'Записываю…' });
  // A concurrent /group can expire the preview during the Telegram round trip.
  if (!isRetry && !claimForConfirm(pendingId)) {
    if (getPending(pendingId)?.status === 'expired') {
      await safeEdit(ctx, 'Черновик устарел. Пришли трату заново.');
    }
    return;
  }

  try {
    const provider = getProvider(cfg.provider_name);
    const result = await provider.submitExpense(
      { groupId: cfg.provider_group_id },
      pending.draft,
    );
    recordAudit({
      chatId: pending.chatId,
      tgUserId: pending.tgUserId,
      pendingId,
      providerName: cfg.provider_name,
      externalId: result.externalId,
      draft: pending.draft,
      outcome: 'submitted',
    });
    // Re-render from the draft so the confirmation keeps the details (payer,
    // split, notes) instead of collapsing to a single line. Names need members;
    // a failed lookup just falls back to "(?)" without losing the rest.
    let members: Member[] = [];
    try {
      members = await provider.listMembers({ groupId: cfg.provider_group_id });
    } catch (err) {
      logger.warn({ err, pendingId }, 'could not load members for confirmation');
    }
    // Append the comic riff that was pre-generated in the background when the
    // preview was shown — read it from the cache (no OpenAI call here, so the
    // confirmation renders instantly). Display-only and added after the write, so
    // it can never affect the recorded data; absent → confirmation shown without it.
    const quip = privatePreview ? undefined : takeCurrentQuip(pendingId, pending.chatId);
    const destination = privatePreview
      ? `${cfg.provider_name} · ${chatLabel(pending.chatId)}` : cfg.provider_name;
    await safeEdit(
      ctx,
      renderConfirmed(pending.draft, nameMapFromMembers(members), destination, quip),
    );
    if (ctx.chat) clearEditTarget(ctx.chat.id, ctx.callbackQuery!.message!.message_id);
  } catch (err) {
    const retriable = !privatePreview && err instanceof ProviderError && err.retriable;
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ err, pendingId }, 'expense submit failed');
    recordAudit({
      chatId: pending.chatId,
      tgUserId: pending.tgUserId,
      pendingId,
      providerName: cfg.provider_name,
      externalId: null,
      draft: pending.draft,
      outcome: 'failed',
      error: msg,
    });
    await safeEdit(
      ctx,
      privatePreview
        ? '⚠️ Не удалось подтвердить запись. Проверь Splid перед повторной отправкой.'
        : `⚠️ Не удалось записать: ${msg}${retriable ? '\nМожно повторить.' : ''}`,
      retriable ? previewKeyboard(pendingId, true) : undefined,
    );
  }
}

async function safeEdit(
  ctx: Context,
  text: string,
  keyboard?: ReturnType<typeof previewKeyboard>,
): Promise<void> {
  try {
    await ctx.editMessageText(text, keyboard ? { reply_markup: keyboard } : {});
  } catch {
    await ctx.reply(text, keyboard ? { reply_markup: keyboard } : {});
  }
}
