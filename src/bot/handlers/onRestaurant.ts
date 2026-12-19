import { InlineKeyboard, type Context, type NextFunction } from 'grammy';
import {
  COMMENT_STEP, MIN_REVIEWS, SUBMITTED, advanceReview, criteria, endVisit, publishReview,
  reviewForMessage, reviewForUser, visitForMessage, visitForReview, visitProgress,
  type Review, type ReviewAction, type Visit,
} from '../../db/repos/restaurant.repo.js';
import { logger } from '../../logger.js';
import {
  BALLOT_PREFIX, NAME_PROMPT, clearButtons, restaurantRequest, reviewCard, showRestaurant, surveyCard,
} from '../commands/restaurants.js';
import { senderName } from '../flows/assist.js';
import { isForwarded } from '../forwarded.js';
import { canManageChat } from '../permissions.js';
import { traceRestaurantJoin } from '../restaurantTrace.js';
import { mentionsBotViaEntity } from '../triggers.js';

const stale = 'Эта кнопка устарела. Нажми «Оценить» под актуальным опросом.';
const voteButton = /^rest:(?:join|score:[0-4]:[1-5]|back:[1-6]|mine|skip|keep)$/;
const surveyControl = /^rest:(?:finish|cancel|confirm-finish|confirm-cancel|resume)$/;

// A direct ping can start a poll without sending the message to the assistant.
// An empty name asks the sender for one. Unrelated requests return undefined.
function pollNameFromMention(ctx: Context): string | undefined {
  const text = ctx.message?.text;
  if (!text || !mentionsBotViaEntity(ctx)) return;
  const request = text.replace(/@\w+/g, tag => tag.toLowerCase() === `@${ctx.me.username.toLowerCase()}` ? '' : tag)
    .replace(/\s+/gu, ' ').replace(/^[\s,!:]+|[\s,.!?]+$/gu, '');
  const direct = /^(?:давай(?:те)? )?(?:запиши|запишем|добавь|добавим|оценим|(?:создай|начни) опрос (?:про|для|по)) /iu;
  const visit = /^(?:мы )?(?:сходили|были) в /iu;
  const record = /[,!.]? (?:давай(?:те)? )?(?:его )?(?:запишем|запиши|оценим|добавим|добавь)$/iu;
  let place: string;
  if (direct.test(request)) place = request.replace(direct, '');
  else if (visit.test(request) && record.test(request)) place = request.replace(visit, '').replace(record, '');
  else return;
  const match = /^(?:ресторан[аеу]?|кафе)(?:[: ]+(.+))?$/iu.exec(place);
  return match ? match[1] ?? '' : undefined;
}

/** Consume only group poll actions here. Other commands, history and the assistant
 * stay behind normal auth. The stored author owns the survey controls. */
export async function tryGroupRestaurantPoll(ctx: Context): Promise<boolean> {
  if (!ctx.from || ctx.from.is_bot || !ctx.chat) return false;
  const { data, message } = ctx.callbackQuery ?? {};
  if (data) {
    if ((!voteButton.test(data) && !surveyControl.test(data)) ||
        message?.from?.id !== ctx.me.id || isForwarded(message)) return false;
    await restaurantButton(ctx, 'poll');
    return true;
  }
  if (!ctx.message?.text || ctx.message.sender_chat || isForwarded(ctx.message)) return false;
  const start = async (name: string) => {
    await restaurantRequest(ctx, 'start', name, { onlyRepostOwn: true });
    return true;
  };
  if (ctx.hasCommand('restaurant')) return start(ctx.match);
  if (ctx.message.text.startsWith('/')) return false;
  const reply = directReply(ctx);
  if (reply) {
    if (reply.target.text === NAME_PROMPT) return start(reply.text);
    const review = reviewForMessage(ctx.chat.id, reply.target.message_id);
    if (review) {
      if (review.user_id !== ctx.from.id) return false;
      await handleComment(ctx, review, reply.text);
      return true;
    }
    if (reply.target.text?.startsWith(BALLOT_PREFIX)) return false;
  }
  const name = pollNameFromMention(ctx);
  return name === undefined ? false : start(name);
}

async function answer(ctx: Context, text?: string, alert = false): Promise<void> {
  try {
    await ctx.answerCallbackQuery({ text, show_alert: alert });
    traceRestaurantJoin(ctx, 'acknowledged');
  } catch (err) {
    // An expired callback must not prevent rendering an already committed answer.
    if (ctx.callbackQuery?.data === 'rest:join') traceRestaurantJoin(ctx, 'ack_failed', err);
    else logger.debug({ err }, 'could not answer restaurant callback');
  }
}

async function refreshSurvey(ctx: Context, visit: Visit): Promise<void> {
  const card = surveyCard(visit.name, visit);
  try {
    await ctx.api.editMessageText(visit.chat_id, visit.message_id, card.text, card.markup);
  } catch (err) {
    if (ctx.callbackQuery?.data === 'rest:join') traceRestaurantJoin(ctx, 'refresh_failed', err);
    else logger.warn({ err, visitId: visit.id }, 'could not refresh restaurant progress');
  }
}

async function join(ctx: Context, visit: Visit, review?: Review): Promise<void> {
  const userId = ctx.from!.id;
  const person = senderName(ctx).replace(/\s+/gu, ' ').trim();
  const card = reviewCard(visit.name, person, review);
  traceRestaurantJoin(ctx, review ? 'resending' : 'sending');
  const sent = await ctx.reply(card.text, {
    ...card.markup,
    // A tap on the reply header jumps back to the shared Finish button.
    reply_parameters: { message_id: visit.message_id, allow_sending_without_reply: true },
  });
  traceRestaurantJoin(ctx, 'sent');
  publishReview(visit, userId, person, sent.message_id);
  traceRestaurantJoin(ctx, 'saved');
  if (review) await clearButtons(ctx, review.message_id);
  else await refreshSurvey(ctx, visit);
}

async function updateReview(ctx: Context, visit: Visit, review: Review, action: ReviewAction) {
  const next = advanceReview(review, action);
  if (!next) {
    if (ctx.callbackQuery) await answer(ctx, stale);
    else await ctx.reply('Анкета уже изменилась. Проверь актуальный вопрос.');
    return;
  }
  if (ctx.callbackQuery) {
    await answer(ctx, action.kind === 'score' ? `Оценка — ${action.score} из 5` : undefined);
  }
  const card = reviewCard(visit.name, next.display_name, next);
  try {
    await ctx.api.editMessageText(visit.chat_id, next.message_id, card.text, card.markup);
  } catch (err) {
    logger.warn({ err, visitId: visit.id }, 'could not edit restaurant ballot, resending');
    await join(ctx, visit, next);
  }
  if (next.step === SUBMITTED || review.step === SUBMITTED) await refreshSurvey(ctx, visit);
}

async function handleSurveyButton(ctx: Context, visit: Visit, data: string): Promise<void> {
  const userId = ctx.from!.id;
  if (data === 'rest:join') {
    traceRestaurantJoin(ctx, 'active_survey');
    await answer(ctx);
    return join(ctx, visit, reviewForUser(visit, userId));
  }
  if (visit.author_id !== userId && !canManageChat(userId, visit.chat_id)) {
    return answer(ctx, 'Завершить или отменить опрос может его автор или администратор бота.');
  }
  if (data === 'rest:resume') {
    await answer(ctx);
    return refreshSurvey(ctx, visit);
  }
  const { ready, total } = visitProgress(visit);
  const cancel = data === 'rest:cancel' || data === 'rest:confirm-cancel';
  if (!cancel && ready < MIN_REVIEWS) {
    return answer(ctx, 'Нужна хотя бы одна готовая анкета. После пяти оценок оставь комментарий или нажми «Без комментария».', true);
  }
  if (data === 'rest:cancel' || (data === 'rest:finish' && total > ready)) {
    await answer(ctx);
    const warning = cancel
      ? 'Отменить опрос? Ответы не попадут в рейтинг.'
      : `Ещё заполняют анкету — ${total - ready}. Учесть только готовые (${ready})?`;
    await ctx.editMessageText(`🍽 «${visit.name}»\n${warning}`, {
      reply_markup: new InlineKeyboard()
        .text(cancel ? 'Да, отменить' : 'Да, завершить', cancel ? 'rest:confirm-cancel' : 'rest:confirm-finish')
        .text('Вернуться', 'rest:resume'),
      link_preview_options: { is_disabled: true },
    });
    return;
  }
  if (!['rest:finish', 'rest:confirm-finish', 'rest:confirm-cancel'].includes(data)) {
    return answer(ctx, stale);
  }
  if (!endVisit(visit, cancel ? 'cancelled' : 'closed')) return answer(ctx, stale);
  await answer(ctx, cancel ? 'Опрос отменён' : 'Оценки сохранены');
  const label = cancel ? 'Опрос отменён' : 'Опрос завершён · /restaurants';
  try {
    await ctx.editMessageText(`🍽 «${visit.name}»\n${label}`, { link_preview_options: { is_disabled: true } });
  } catch (err) {
    logger.warn({ err, visitId: visit.id }, 'could not retire restaurant survey');
  }
  if (!cancel) await showRestaurant(ctx, { visitId: visit.id });
}

export function handleRestaurantCallback(ctx: Context): Promise<void> {
  return restaurantButton(ctx, 'full');
}

async function restaurantButton(ctx: Context, access: 'poll' | 'full'): Promise<void> {
  traceRestaurantJoin(ctx, 'routed');
  const message = ctx.callbackQuery?.message;
  const data = ctx.callbackQuery?.data;
  if (!message || !ctx.from || !data || !ctx.chat || ctx.chat.type === 'private') {
    traceRestaurantJoin(ctx, 'missing_context');
    return answer(ctx, stale);
  }
  // Telegram warns callback data can be forged. Only accept a key on the
  // actual keyboard, then check the persisted binding, owner and current step.
  const buttons = message.reply_markup?.inline_keyboard.flat();
  if (!buttons?.some(b => 'callback_data' in b && b.callback_data === data)) {
    traceRestaurantJoin(ctx, message.date === 0 ? 'inaccessible' : buttons ? 'button_mismatch' : 'missing_keyboard');
    return answer(ctx, stale);
  }
  const chatId = ctx.chat.id;
  const visit = visitForMessage(chatId, message.message_id);
  if (visit?.status === 'open') {
    if (access === 'poll' && data !== 'rest:join' && !surveyControl.test(data)) return answer(ctx, stale);
    return handleSurveyButton(ctx, visit, data);
  }
  traceRestaurantJoin(ctx, visit ? 'inactive_survey' : 'missing_survey');
  const review = reviewForMessage(chatId, message.message_id);
  if (!review) return answer(ctx, stale);
  if (review.user_id !== ctx.from.id) return answer(ctx, 'Это чужая анкета. Нажми «Оценить» под общим опросом.');
  const parent = visitForReview(review);
  if (data === 'rest:mine' && review.step >= COMMENT_STEP && (parent.status === 'open' || access === 'full')) {
    return answer(ctx, criteria.map(([column, label]) => `${label} — ${review[column]}`).join('\n'), true);
  }
  if (parent.status !== 'open') return answer(ctx, 'Опрос уже закрыт.');
  const score = /^rest:score:([0-4]):([1-5])$/.exec(data);
  if (score && Number(score[1]) === review.step) {
    return updateReview(ctx, parent, review, { kind: 'score', score: Number(score[2]) });
  }
  if (data === `rest:back:${review.step}`) {
    return updateReview(ctx, parent, review, { kind: 'back' });
  }
  if (review.step === COMMENT_STEP && (data === 'rest:skip' || data === 'rest:keep')) {
    return updateReview(ctx, parent, review, {
      kind: 'submit', comment: data === 'rest:keep' ? review.comment : null,
    });
  }
  return answer(ctx, stale);
}

function directReply(ctx: Context) {
  const target = ctx.message?.reply_to_message;
  const text = ctx.message?.text;
  if (!target || target.chat.id !== ctx.chat?.id || target.from?.id !== ctx.me.id || !text || text.startsWith('/') ||
      isForwarded(ctx.message) || isForwarded(target)) return;
  return { target, text };
}

/** Only direct replies to the bot's question belong here. Never use a chat-wide
 * "next message" slot, or pass a review through the expense / assistant flow. */
export async function onRestaurantReply(ctx: Context, next: NextFunction): Promise<void> {
  if (!ctx.chat || !ctx.from || ctx.chat.type === 'private') return next();
  const reply = directReply(ctx);
  if (!reply) return next();
  const { target, text } = reply;
  if (target.text === NAME_PROMPT) return restaurantRequest(ctx, 'start', text);
  const review = reviewForMessage(ctx.chat.id, target.message_id);
  if (!review) {
    if (!target.text?.startsWith(BALLOT_PREFIX)) return next();
    await ctx.reply('Эта анкета устарела. Нажми «Оценить» в текущем опросе.');
    return;
  }
  if (review.user_id !== ctx.from.id || ctx.message?.sender_chat) {
    await ctx.reply('Оставь комментарий в своей анкете. Её можно открыть кнопкой «Оценить».');
    return;
  }
  return handleComment(ctx, review, text);
}

async function handleComment(ctx: Context, review: Review, text: string): Promise<void> {
  const visit = visitForReview(review);
  if (visit.status !== 'open') {
    await ctx.reply('Этот опрос уже закрыт.');
  } else if (review.step !== COMMENT_STEP) {
    await ctx.reply(review.step === SUBMITTED
      ? 'Анкета уже принята. Для правки нажми «Изменить ответы».'
      : 'Сначала поставь все пять оценок кнопками под анкетой.');
  } else if (!text.trim() || text.trim().length > 1000) {
    await ctx.reply('Пришли от 1 до 1000 символов в ответ на анкету.');
  } else {
    await updateReview(ctx, visit, review, { kind: 'submit', comment: text });
  }
}
