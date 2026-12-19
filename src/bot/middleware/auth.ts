import type { Context, NextFunction } from 'grammy';
import { isApproved } from '../../db/repos/users.repo.js';
import { getChatConfig } from '../../db/repos/chatConfig.repo.js';
import { isChatTrusted } from '../../db/repos/chatSettings.repo.js';
import { traceRestaurantJoin } from '../restaurantTrace.js';

const EXEMPT = /^\/(start|help|request)(@\w+)?\b/;

/**
 * Default-deny gate. Apart from /start, /help, /request, only approved users
 * and configured groups can enter the general handler chain.
 *
 * Exception: a *configured* group is a trusted shared space, so every participant
 * there can use the bot. "Configured" means the admin either connected Splid via
 * /group, or explicitly trusted the chat (picked a mode from the "bot was added"
 * DM notification / ran /mode). A restricted group action can consume an update
 * without granting access to the rest of the bot. It never receives next.
 */
export async function authGate(
  ctx: Context, next: NextFunction, restrictedAction?: (ctx: Context) => Promise<boolean>,
): Promise<void> {
  traceRestaurantJoin(ctx, 'auth_check');
  const uid = ctx.from?.id;
  if (!uid) return; // channel posts, etc.

  const text = ctx.message?.text ?? '';
  if (EXEMPT.test(text)) {
    await next();
    return;
  }

  if (isApproved(uid)) {
    await next();
    return;
  }

  // Trusted shared space: any participant of a configured group passes —
  // Splid-connected, or explicitly trusted by the admin (mode picked/set).
  if (ctx.chat && ctx.chat.type !== 'private') {
    const chatCfg = getChatConfig(ctx.chat.id);
    if (chatCfg?.provider_group_id || isChatTrusted(ctx.chat.id)) {
      await next();
      return;
    }
    if ((ctx.chat.type === 'group' || ctx.chat.type === 'supergroup') && await restrictedAction?.(ctx)) return;
  }

  // Block silently in groups; nudge in private chats.
  traceRestaurantJoin(ctx, 'denied');
  if (ctx.chat?.type === 'private') {
    await ctx.reply(
      'Доступ закрыт. Отправьте /request, чтобы запросить доступ у администратора.',
    );
  } else if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: 'Нет доступа.' });
  }
}
