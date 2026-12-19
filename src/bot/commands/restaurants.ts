import { InlineKeyboard, type Context } from 'grammy';
import { loadConfig } from '../../config.js';
import { getTimezone } from '../../db/repos/chatSettings.repo.js';
import {
  COMMENT_STEP, SUBMITTED, criteria, openRestaurants, openVisit, publishVisit,
  restaurantComments, restaurantName, restaurantRatings, visitProgress,
  type Rating, type Review, type Visit,
} from '../../db/repos/restaurant.repo.js';
import { logger } from '../../logger.js';
import { formatInTimezone } from '../../util/schedule.js';
import { splitTelegramMessage } from '../../util/telegramText.js';
import { traceRestaurantJoin } from '../restaurantTrace.js';

export const NAME_PROMPT = 'Как называется ресторан? Пришли название в ответ на это сообщение.';
export const BALLOT_PREFIX = '🍽 Анкета · ';
const noPreview = { link_preview_options: { is_disabled: true } };

export function surveyCard(name: string, visit?: Visit) {
  const { ready, total } = visit ? visitProgress(visit) : { ready: 0, total: 0 };
  const text = [
    `🍽 Оцениваем «${name}»`,
    '',
    ...criteria.map(([, label], i) => `${i + 1}. ${label}`),
    '6. Общий комментарий (по желанию)',
    '',
    'Оценить ресторан может каждый участник чата. Нажми «Оценить», чтобы открыть свою анкету.',
    `Готовых анкет — ${ready}. Заполняют — ${total - ready}.`,
    'После первой готовой анкеты автор или администратор бота может завершить опрос.',
  ].join('\n');
  const keyboard = new InlineKeyboard()
    .text('⭐ Оценить / продолжить', 'rest:join').row()
    .text('✅ Завершить', 'rest:finish').text('Отменить опрос', 'rest:cancel');
  return { text, markup: { reply_markup: keyboard, ...noPreview } };
}

export function reviewCard(name: string, person: string, review?: Review) {
  const step = review?.step ?? 0;
  const lines = [`${BALLOT_PREFIX}${person} · «${name}»`, ''];
  const keyboard = new InlineKeyboard();
  if (step === SUBMITTED) {
    lines.push(
      '✅ Анкета принята. Пока опрос открыт, ответы можно изменить.',
      'Автор может нажать «Завершить» под общим опросом сейчас или дождаться других участников.',
    );
    keyboard.text('Мои оценки', 'rest:mine');
    keyboard.text('Изменить ответы', `rest:back:${step}`);
  } else if (step === COMMENT_STEP) {
    lines.push(
      '6/6 · Общий комментарий',
      'Что запомнилось? Ответь текстом на эту анкету (до 1000 символов). Комментарий увидит весь чат.',
    );
    if (review?.comment) keyboard.text('Оставить прежний', 'rest:keep').row();
    keyboard.text('Без комментария', 'rest:skip').row().text('Мои оценки', 'rest:mine');
  } else {
    const [column, label] = criteria[step]!;
    lines.push(`${step + 1}/6 · ${label}`, '1 — плохо, 5 — отлично');
    for (let score = 1; score <= 5; score++) {
      keyboard.text(review?.[column] === score ? `✓ ${score}` : String(score), `rest:score:${step}:${score}`);
    }
    if (step > 0) keyboard.row();
  }
  if (step > 0 && step < SUBMITTED) keyboard.text('← Назад', `rest:back:${step}`);
  return { text: lines.join('\n'), markup: { reply_markup: keyboard, ...noPreview } };
}

export async function clearButtons(ctx: Context, messageId: number): Promise<void> {
  try {
    await ctx.api.editMessageReplyMarkup(ctx.chat!.id, messageId);
  } catch (err) {
    if (ctx.callbackQuery?.data === 'rest:join') traceRestaurantJoin(ctx, 'cleanup_failed', err);
    else logger.debug({ err }, 'could not retire restaurant buttons');
  }
}

function points(score: number): string {
  return score.toFixed(2).replace('.', ',');
}

function breakdown(r: Rating): string {
  return [
    `⭐ ${points(r.score)} / 5 · анкет — ${r.reviews} · визитов — ${r.visits}`,
    ...criteria.map(([column, label]) => `${label} — ${points(r[column])}`),
  ].join('\n');
}

async function sendReport(ctx: Context, text: string): Promise<void> {
  for (const chunk of splitTelegramMessage(text)) await ctx.reply(chunk, noPreview);
}

export async function showRestaurant(ctx: Context, filter: { name: string } | { visitId: number }) {
  const chatId = ctx.chat!.id;
  const rating = restaurantRatings(chatId, filter)[0];
  if (!rating) {
    await ctx.reply('У этого ресторана пока нет завершённых опросов. Список — /restaurants.');
    return;
  }
  const visit = 'visitId' in filter;
  const lines = [
    `🍽 ${visit ? 'Итоги визита в ' : ''}«${rating.name}»`,
    breakdown(rating),
  ];
  const timezone = getTimezone(chatId) ?? loadConfig().DEFAULT_TIMEZONE;
  for (const c of restaurantComments(chatId, filter)) {
    const date = visit ? '' : ` · ${formatInTimezone(c.created_at, timezone)}`;
    lines.push('', `💬 ${c.display_name}${date}`, c.comment);
  }
  lines.push('', 'Рейтинг чата — /restaurants');
  await sendReport(ctx, lines.join('\n'));
}

export async function restaurantRequest(
  ctx: Context, action: 'start' | 'ranking', rawName?: string | null,
  options?: { onlyRepostOwn?: boolean },
): Promise<void> {
  if (!ctx.chat || !ctx.from) return;
  if (ctx.chat.type !== 'group' && ctx.chat.type !== 'supergroup') {
    await ctx.reply('Опросы и рейтинг ресторанов доступны в группе. Напиши там /restaurant и название.');
    return;
  }
  const chatId = ctx.chat.id;
  const name = restaurantName(rawName ?? '');
  if (name.length > 100) {
    await ctx.reply('Сократи название ресторана до 100 символов и повтори команду.');
    return;
  }
  if (action === 'ranking') {
    if (name) return showRestaurant(ctx, { name });
    const ratings = restaurantRatings(chatId);
    const open = openRestaurants(chatId);
    const lines = ['🏆 Рестораны чата · средний балл из 5', ''];
    if (!ratings.length) lines.push('Пока нет завершённых опросов.');
    ratings.forEach((r, i) => lines.push(
      `${i + 1}. ${r.name} — ${points(r.score)} · анкет ${r.reviews} · визитов ${r.visits}`,
    ));
    if (open.length) lines.push('', 'Ещё голосуем', ...open.map(n => `• ${n}`));
    lines.push('', '/restaurant Название — начать или продолжить', '/restaurants Название — оценки и комментарии');
    return sendReport(ctx, lines.join('\n'));
  }
  if (ctx.message?.sender_chat) {
    await ctx.reply('Начни опрос от своего имени, чтобы потом его завершить.');
    return;
  }
  if (!name) {
    await ctx.reply(NAME_PROMPT, {
      reply_parameters: { message_id: ctx.message!.message_id },
      reply_markup: { force_reply: true, selective: true, input_field_placeholder: 'Название ресторана' },
    });
    return;
  }
  // The runner serializes a chat. Publish the binding only once Telegram
  // accepted the new message, so a failed send leaves the old controls usable.
  const old = openVisit(chatId, name);
  if (old && options?.onlyRepostOwn && old.author_id !== ctx.from.id) {
    await ctx.reply(`Опрос «${old.name}» уже идёт. Нажми «Оценить» под исходным сообщением.`, {
      ...noPreview,
      reply_parameters: { message_id: old.message_id, allow_sending_without_reply: true },
    });
    return;
  }
  const card = surveyCard(old?.name ?? name, old);
  const sent = await ctx.reply(card.text, card.markup);
  publishVisit(chatId, name, ctx.from.id, sent.message_id);
  if (old) await clearButtons(ctx, old.message_id);
}

export function cmdRestaurant(ctx: Context) {
  return restaurantRequest(ctx, 'start', ctx.match as string);
}

export function cmdRestaurants(ctx: Context) {
  return restaurantRequest(ctx, 'ranking', ctx.match as string);
}
