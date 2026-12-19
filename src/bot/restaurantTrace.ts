import { GrammyError, HttpError, type Context } from 'grammy';
import { logger } from '../logger.js';

type Stage =
  | 'received' | 'auth_check' | 'denied' | 'routed'
  | 'missing_context' | 'inaccessible' | 'missing_keyboard' | 'button_mismatch'
  | 'missing_survey' | 'inactive_survey' | 'active_survey'
  | 'acknowledged' | 'ack_failed' | 'sending' | 'resending' | 'sent' | 'saved'
  | 'refresh_failed' | 'cleanup_failed' | 'failed';

// GrammyError includes the entire request, including the person's name,
// restaurant, chat and message IDs. Only log fixed categories for this tap.
function failureKind(err: unknown): string {
  if (err instanceof GrammyError) {
    if (/query is too old|query id is invalid/i.test(err.description)) return 'expired';
    if (/message to be replied|reply.*not found/i.test(err.description)) return 'missing_reply';
    if (/message thread/i.test(err.description)) return 'thread';
    if (err.error_code === 403 || /not enough rights/i.test(err.description)) return 'forbidden';
    if (err.error_code === 429) return 'rate_limit';
    if (err.error_code === 400) return 'bad_request';
    return 'telegram';
  }
  if (err instanceof HttpError) return 'network';
  if (err instanceof Error && err.name === 'SqliteError') return 'sqlite';
  return 'other';
}

export function traceRestaurantJoin(ctx: Context, stage: Stage, err?: unknown): void {
  if (ctx.callbackQuery?.data !== 'rest:join') return;
  if (err !== undefined) {
    logger.warn({ stage, reason: failureKind(err) }, 'restaurant join');
  } else {
    logger.info({ stage }, 'restaurant join');
  }
}
