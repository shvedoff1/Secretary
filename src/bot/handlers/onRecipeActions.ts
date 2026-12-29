import { type Context, InlineKeyboard } from 'grammy';
import { draftForMessage, recipeTopic } from '../../db/repos/recipe.repo.js';
import { renameOpenPoll } from '../../db/repos/recipeRating.repo.js';
import { logger } from '../../logger.js';
import {
  currentDraft, draftIdForRating, draftLink, publicRecipes, publishDraft, recipeLink, recipeSiteConfigured,
} from '../../recipes/site.js';
import { isForwarded } from '../forwarded.js';
import { isQuietChat } from '../listenMode.js';
import { isSupremeAdmin } from '../permissions.js';
import { threadIdOf } from '../threads.js';
import { answer, pollButton, startRecipePoll } from './onRecipePoll.js';

const noPreview = { link_preview_options: { is_disabled: true } };
const inactive = 'Нужна активная тема рецептов. Проверь /recipes и режим /listen.';
const adminOnly = 'Опубликовать рецепт на сайте может только верховный администратор бота.';
const pageSize = 8;

function enabled(ctx: Context, thread: number) {
  return recipeSiteConfigured() && !isQuietChat(ctx) && recipeTopic(ctx.chat!.id, thread);
}

function normalized(text: string) {
  return text.toLowerCase().replace(/ё/g, 'е').replace(/\s+/gu, ' ').trim();
}

async function fromCatalog(ctx: Context, thread: number, query = '', page = 0) {
  const recipes = await publicRecipes();
  // Never send credentials to a user-provided origin. Look up the slug in
  // the public catalogue, including for URLs copied from a recipe page.
  if (query) {
    const key = normalized(query);
    const slug = query.split(/[?#]/)[0]!.replace(/\/$/, '');
    const exact = recipes.find(r => r.slug === slug || recipeLink(r.slug) === slug);
    const sameName = recipes.filter(r => normalized(r.title) === key);
    const matches = sameName.length ? sameName : recipes.filter(r => normalized(r.title).includes(key));
    const selected = exact ?? (matches.length === 1 ? matches[0] : undefined);
    if (selected) return startRecipePoll(ctx, thread, selected);
  }
  if (!recipes.length) {
    await ctx.reply('В каталоге пока нет опубликованных рецептов.');
    return;
  }
  page = Math.min(page, Math.ceil(recipes.length / pageSize) - 1);
  const start = page * pageSize;
  const keyboard = InlineKeyboard.from(recipes.slice(start, start + pageSize).map(
    r => [InlineKeyboard.text(r.title, `rc:pick:${r.slug}`)],
  ));
  if (recipes.length > pageSize) keyboard.row();
  if (page) keyboard.text('← Назад', `rc:page:${page - 1}`);
  if (start + pageSize < recipes.length) keyboard.text('Дальше →', `rc:page:${page + 1}`);
  const text = (query ? 'Не смог однозначно определить блюдо. ' : '') +
    'Выбери рецепт из каталога или отправь /recipes rate со ссылкой на рецепт или черновик.';
  if (ctx.callbackQuery?.data?.startsWith('rc:page:')) {
    await ctx.editMessageText(text, { reply_markup: keyboard });
  } else {
    await ctx.reply(text, { reply_markup: keyboard });
  }
}

async function fromDraft(ctx: Context, thread: number, message: number, publish: boolean) {
  const id = draftForMessage(ctx.chat!.id, thread, message);
  if (!id) {
    await ctx.reply(`Отправь /recipes ${publish ? 'publish' : 'rate'} в ответ на черновик в этой теме.`);
    return;
  }
  return draftAction(ctx, thread, id, publish ? message : undefined);
}

// A public URL can start a poll. Publication still requires a message mapped
// to the original draft in this chat and topic.
async function draftAction(ctx: Context, thread: number, id: string, publishMessage?: number) {
  const draft = await currentDraft(id);
  if (!draft) {
    await ctx.reply('Черновик не найден или ещё не готов.');
    return;
  }
  const slug = draft.publishedSlug ?? `draft-${id}`;
  if (draft.publishedSlug) renameOpenPoll(ctx.chat!.id, thread, `draft-${id}`, slug);
  if (publishMessage === undefined) return startRecipePoll(ctx, thread, { slug, title: draft.recipe.title });
  if (draft.publishedSlug) {
    await ctx.reply(`Уже в основном разделе.\n${recipeLink(slug)}`, noPreview);
    return;
  }
  await ctx.reply([
    `Опубликовать «${draft.recipe.title}»?`, draftLink(id), '',
    'Проверь рецепт по ссылке. Он появится в основном разделе сайта. Оценки сохранятся, а правки через черновик закроются.',
  ].join('\n'), {
    ...noPreview,
    reply_markup: new InlineKeyboard()
      .text('Да, опубликовать', `rc:confirm:${publishMessage}:${draft.revision}`)
      .text('Оставить в черновиках', 'rc:keep'),
  });
}

async function confirmPublication(ctx: Context, thread: number, message: number, revision: number) {
  const chat = ctx.chat!.id;
  const id = draftForMessage(chat, thread, message);
  if (!id) return;
  const published = await publishDraft(id, revision);
  if (!published) {
    await ctx.editMessageText('Черновик изменился. Проверь его и заново нажми «Опубликовать».');
    return;
  }
  renameOpenPoll(chat, thread, `draft-${id}`, published.slug);
  await ctx.editMessageText(`«${published.title}» в основном разделе.\n${recipeLink(published.slug)}`, {
    ...noPreview,
    reply_markup: new InlineKeyboard().text('⭐ Оценить', `rc:pick:${published.slug}`),
  });
}

async function runAction(ctx: Context, action: () => Promise<void>) {
  try {
    await action();
  } catch {
    // Don't log the draft link, incoming message or API response body.
    logger.warn({ chat: ctx.chat?.id }, 'recipe action failed');
    await ctx.reply('Не удалось получить подтверждение. Попробуй ещё раз.');
  }
}

export async function recipeAction(ctx: Context, thread: number, arg: string) {
  if (ctx.message?.sender_chat || isForwarded(ctx.message) || ctx.from?.is_bot) {
    await ctx.reply('Отправь команду от своего имени в теме с рецептами.');
    return;
  }
  if (!enabled(ctx, thread)) {
    await ctx.reply(inactive);
    return;
  }
  if (arg.startsWith('rating')) {
    await ctx.reply(`Рейтинг рецептов\n${recipeLink('rating')}`, noPreview);
    return;
  }
  const reply = ctx.message?.reply_to_message?.message_id;
  if (arg.startsWith('publish')) {
    if (!isSupremeAdmin(ctx.from!.id)) {
      await ctx.reply(adminOnly);
      return;
    }
    return runAction(ctx, () => fromDraft(ctx, thread, reply ?? 0, true));
  }
  const query = arg.slice('rate'.length).trim();
  if (!query && reply && reply !== thread) {
    return runAction(ctx, () => fromDraft(ctx, thread, reply, false));
  }
  const id = draftIdForRating(query);
  if (id) return runAction(ctx, () => draftAction(ctx, thread, id));
  return runAction(ctx, () => fromCatalog(ctx, thread, query));
}

export async function handleRecipeCallback(ctx: Context) {
  const { message, data } = ctx.callbackQuery!;
  const thread = threadIdOf(message);
  if (!thread || !data || !message || ctx.chat?.type !== 'supergroup' || ctx.from?.is_bot ||
      message.from?.id !== ctx.me.id || isForwarded(message) ||
      !message.reply_markup?.inline_keyboard.flat().some(b => 'callback_data' in b && b.callback_data === data)) {
    return answer(ctx, 'Эта кнопка недоступна.');
  }
  if (!enabled(ctx, thread)) return answer(ctx, inactive);
  const confirm = /^rc:confirm:(\d+):(\d+)$/.exec(data);
  const publish = data === 'rc:publish' || data === 'rc:keep' || !!confirm;
  if (publish && !isSupremeAdmin(ctx.from!.id)) return answer(ctx, adminOnly, true);
  if (!publish && data !== 'rc:rate' && !data.startsWith('rc:pick:') && !data.startsWith('rc:page:')) {
    return pollButton(ctx, thread, message.message_id, data);
  }
  await answer(ctx);
  return runAction(ctx, async () => {
    if (confirm) return confirmPublication(ctx, thread, Number(confirm[1]), Number(confirm[2]));
    if (data === 'rc:keep') {
      await ctx.editMessageText('Оставил рецепт в черновиках.');
    } else if (data.startsWith('rc:pick:')) {
      await fromCatalog(ctx, thread, data.slice('rc:pick:'.length));
    } else if (data.startsWith('rc:page:')) {
      await fromCatalog(ctx, thread, '', Number(data.slice('rc:page:'.length)));
    } else {
      await fromDraft(ctx, thread, message.message_id, publish);
    }
  });
}
