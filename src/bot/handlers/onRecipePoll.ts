import { type Context, InlineKeyboard } from 'grammy';
import {
  type Poll, type Review, SUBMITTED, advanceReview, criteria, endPoll, openPoll,
  pollForMessage, pollForReview, pollProgress, pollResult, publishPoll,
  publishReview, reviewForMessage, reviewForUser,
} from '../../db/repos/recipeRating.repo.js';
import { syncRating } from '../../recipes/ratings.js';
import { type CatalogEntry, recipeLink } from '../../recipes/site.js';
import { canManageChat } from '../permissions.js';

const noPreview = { link_preview_options: { is_disabled: true } };
const stale = 'Кнопка устарела. Открой актуальный опрос через /recipes rate.';

export async function answer(ctx: Context, text?: string, alert = false) {
  // Telegram may expire a callback while another request in the chat runs.
  await ctx.answerCallbackQuery({ text, show_alert: alert }).catch(() => {});
}

function survey(recipe: CatalogEntry, poll?: Poll) {
  const { ready, total } = poll ? pollProgress(poll) : { ready: 0, total: 0 };
  const text = [
    `🍴 Оцениваем «${recipe.title}»`, recipeLink(recipe.slug), '',
    ...criteria.map(([, label], i) => `${i + 1}. ${label}`),
    '',
    'Нажми «Оценить», чтобы заполнить свою анкету.',
    recipe.slug.startsWith('draft-')
      ? 'Черновик уже открыт всем на сайте. После опроса в рейтинге появятся ссылка на рецепт, пометка «Черновик» и оценки без имён.'
      : 'На сайт уйдут только итоги без имён.',
    `Готовых анкет — ${ready}. Заполняют — ${total - ready}.`,
    'После первой анкеты автор опроса или администратор может завершить голосование.',
  ].join('\n');
  const keyboard = new InlineKeyboard()
    .text('⭐ Оценить / продолжить', 'rc:join').row()
    .text('Завершить', 'rc:finish').text('Отменить опрос', 'rc:cancel');
  return { text, markup: { reply_markup: keyboard, ...noPreview } };
}

export async function startRecipePoll(ctx: Context, thread: number, recipe: CatalogEntry) {
  const chat = ctx.chat!.id;
  const old = openPoll(chat, thread, recipe.slug);
  const card = survey(recipe, old);
  const sent = await ctx.reply(card.text, { ...card.markup, message_thread_id: thread });
  publishPoll(chat, thread, recipe.slug, recipe.title, ctx.from!.id, sent.message_id);
  if (old) await ctx.api.editMessageReplyMarkup(chat, old.message_id).catch(() => {});
}

async function refreshSurvey(ctx: Context, poll: Poll) {
  const card = survey(poll, poll);
  // Progress is informational. A deleted survey can be reposted via /recipes rate.
  await ctx.api.editMessageText(poll.chat_id, poll.message_id, card.text, card.markup).catch(() => {});
}

function ballot(ctx: Context, poll: Poll, review?: Review) {
  const step = review?.step ?? 0;
  const name = ctx.from!.first_name.replace(/\s+/gu, ' ');
  const lines = [`🍴 Анкета · ${name} · «${poll.title}»`, ''];
  const keyboard = new InlineKeyboard();
  if (step === SUBMITTED) {
    lines.push('Анкета принята. Пока опрос открыт, оценки можно изменить.');
    keyboard.text('Мои оценки', 'rc:mine').text('Изменить', `rc:back:${step}`);
  } else {
    const [field, label, hint] = criteria[step]!;
    lines.push(`${step + 1}/${SUBMITTED} · ${label}`, hint);
    for (let score = 1; score <= 5; score++) {
      keyboard.text(review?.[field] === score ? `✓ ${score}` : String(score), `rc:score:${step}:${score}`);
    }
    if (step > 0) keyboard.row().text('← Назад', `rc:back:${step}`);
  }
  return { text: lines.join('\n'), markup: { reply_markup: keyboard, ...noPreview } };
}

async function join(ctx: Context, poll: Poll, review?: Review) {
  const card = ballot(ctx, poll, review);
  const sent = await ctx.reply(card.text, {
    ...card.markup, message_thread_id: poll.thread_id,
    reply_parameters: { message_id: poll.message_id, allow_sending_without_reply: true },
  });
  publishReview(poll, ctx.from!.id, sent.message_id);
  if (review) await ctx.api.editMessageReplyMarkup(poll.chat_id, review.message_id).catch(() => {});
  else await refreshSurvey(ctx, poll);
}

async function surveyButton(ctx: Context, poll: Poll, data: string) {
  const user = ctx.from!.id;
  if (poll.status !== 'open') return answer(ctx, 'Опрос уже закрыт.');
  if (data === 'rc:join') {
    await answer(ctx);
    return join(ctx, poll, reviewForUser(poll, user));
  }
  if (poll.author_id !== user && !canManageChat(user, poll.chat_id)) {
    return answer(ctx, 'Завершить или отменить опрос может его автор или администратор бота.');
  }
  if (data === 'rc:resume') {
    await answer(ctx);
    return refreshSurvey(ctx, poll);
  }
  const { ready, total } = pollProgress(poll);
  const cancel = data === 'rc:cancel' || data === 'rc:confirm-cancel';
  if (!cancel && !ready) return answer(ctx, 'Нужна хотя бы одна готовая анкета.', true);
  if (data === 'rc:cancel' || (data === 'rc:finish' && total > ready)) {
    const warning = cancel
      ? 'Отменить опрос? Ответы не попадут в рейтинг.'
      : `Ещё заполняют анкету — ${total - ready}. Учесть только готовые (${ready})?`;
    await answer(ctx);
    await ctx.editMessageText(`🍴 «${poll.title}»\n${warning}`, {
      ...noPreview,
      reply_markup: new InlineKeyboard()
        .text(cancel ? 'Да, отменить' : 'Да, завершить', cancel ? 'rc:confirm-cancel' : 'rc:confirm-finish')
        .text('Вернуться', 'rc:resume'),
    });
    return;
  }
  if (!['rc:finish', 'rc:confirm-finish', 'rc:confirm-cancel'].includes(data) ||
      !endPoll(poll, cancel ? 'cancelled' : 'closed')) return answer(ctx, stale);

  await answer(ctx, cancel ? 'Опрос отменён' : 'Оценки сохранены');
  const lines = [`🍴 «${poll.title}»`];
  if (cancel) {
    lines.push('Опрос отменён.');
  } else {
    const totals = pollResult(poll);
    lines.push(`Опрос завершён · анкет — ${totals.count}`, '');
    for (const [field, label] of criteria) {
      lines.push(`${label} — ${(totals[field] / totals.count).toFixed(2).replace('.', ',')} / 5`);
    }
    const synced = await syncRating(poll);
    if (!synced) lines.push('', 'Сайт пока недоступен. Повторю отправку автоматически.');
    lines.push('', recipeLink('rating'));
  }
  const text = lines.join('\n');
  await ctx.editMessageText(text, noPreview).catch(() => ctx.reply(text, noPreview));
}

export async function pollButton(ctx: Context, thread: number, message: number, data: string) {
  const chat = ctx.chat!.id;
  const poll = pollForMessage(chat, thread, message);
  if (poll) return surveyButton(ctx, poll, data);

  const review = reviewForMessage(chat, thread, message);
  if (!review) return answer(ctx, stale);
  if (review.user_id !== ctx.from!.id) return answer(ctx, 'Это чужая анкета. Нажми «Оценить» под опросом.');
  const parent = pollForReview(review);
  if (data === 'rc:mine' && review.step === SUBMITTED) {
    return answer(ctx, criteria.map(([field, label]) => `${label} — ${review[field]}`).join('\n'), true);
  }
  if (parent.status !== 'open') return answer(ctx, 'Опрос уже закрыт.');
  const score = /^rc:score:([0-3]):([1-5])$/.exec(data);
  const action = data === `rc:back:${review.step}` ? 'back'
    : score && Number(score[1]) === review.step ? Number(score[2]) : null;
  const next = action !== null && advanceReview(review, action);
  if (!next) return answer(ctx, stale);
  await answer(ctx, typeof action === 'number' ? `Оценка — ${action} из 5` : undefined);
  const card = ballot(ctx, parent, next);
  try {
    await ctx.editMessageText(card.text, card.markup);
  } catch {
    await join(ctx, parent, next);
  }
  if (review.step === SUBMITTED || next.step === SUBMITTED) await refreshSurvey(ctx, parent);
}
