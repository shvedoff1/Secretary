import type { Context } from 'grammy';
import {
  disableRecipes, draftForMessage, enableRecipes, enqueueRecipe, recipeTopic, setRecipeStyle,
} from '../../db/repos/recipe.repo.js';
import { logger } from '../../logger.js';
import { wantsRecipe } from '../../recipes/chef.js';
import { recipeLink, recipeSiteConfigured, recipesConfigured } from '../../recipes/site.js';
import { runRecipes } from '../../recipes/worker.js';
import { isForwarded } from '../forwarded.js';
import { isQuietChat } from '../listenMode.js';
import { canManageChat } from '../permissions.js';
import { threadIdOf } from '../threads.js';
import { recipeAction } from './onRecipeActions.js';

const actions = [
  '/recipes rate — выбери блюдо из каталога, укажи ссылку или ответь на черновик.',
  '/recipes rating — рейтинг рецептов.',
  '/recipes publish — опубликовать черновик ответом на него (для верховного админа).',
].join('\n');

function draftNotice() {
  const link = recipeSiteConfigured() ? `\n${recipeLink('drafts')}` : '';
  return `Черновики открыты всем на сайте. Это кандидаты в основной раздел.${link}`;
}

export async function cmdRecipes(ctx: Context) {
  const thread = threadIdOf(ctx.message);
  if (!ctx.chat || !ctx.from) return;
  if (!thread || ctx.chat.type !== 'supergroup') {
    await ctx.reply('Открой отдельную тему в группе и напиши там /recipes on.');
    return;
  }
  const chat = ctx.chat.id;
  const arg = String(ctx.match ?? '').trim();
  const topic = recipeTopic(chat, thread);
  if (!arg) {
    await ctx.reply(topic ? [
      'Вишлист включён. Напиши название блюда. Вопросы и правки отправляй ответом на рецепт.',
      draftNotice(), actions, 'Правила темы — ' + (topic.style || 'ресторанный уровень дома.'),
    ].join('\n') : 'Здесь вишлист выключен. Администратор бота может включить его через /recipes on.');
    return;
  }
  if (/^(rate|rating|publish)(?:\s|$)/.test(arg)) {
    await recipeAction(ctx, thread, arg);
    return;
  }
  if (!canManageChat(ctx.from.id, chat)) {
    await ctx.reply('Настройка доступна администратору бота в этом чате.');
    return;
  }
  if (arg === 'off') {
    disableRecipes(chat, thread);
    await ctx.reply('Вишлист выключен. Готовые черновики остаются открытыми на сайте.');
  } else if (arg === 'on') {
    if (!recipesConfigured() || isQuietChat(ctx)) {
      await ctx.reply('Для вишлиста нужны настройки сайта, ключ OpenAI и отключённый режим /listen.');
      return;
    }
    enableRecipes(chat, thread);
    await ctx.reply([
      'Вишлист включён в этой теме. Напиши, например, «Ризотто с трюфелем». Для правок ответь на черновик.',
      draftNotice(), actions, 'Свои правила — /recipes style текст',
    ].join('\n'));
  } else if (topic && (arg === 'reset' || /^style\s+\S/.test(arg))) {
    const style = arg === 'reset' ? '' : arg.slice(5).trim();
    if (style.length > 3000) {
      await ctx.reply('Сократи правила до 3000 символов.');
      return;
    }
    setRecipeStyle(chat, thread, style);
    await ctx.reply(style ? 'Сохранил правила для этой темы.' : 'Вернул стандартные правила.');
  } else {
    await ctx.reply('/recipes on или off · /recipes style текст · /recipes reset\n' + actions);
  }
}

export async function onRecipe(ctx: Context): Promise<boolean> {
  const msg = ctx.message;
  const thread = threadIdOf(msg);
  if (!thread || !msg?.text || !ctx.chat || ctx.chat.type !== 'supergroup' ||
      !ctx.from || ctx.from.is_bot || msg.sender_chat || isForwarded(msg) ||
      !recipesConfigured() || isQuietChat(ctx)) return false;
  const chat = ctx.chat.id;
  if (!recipeTopic(chat, thread)) return false;
  const parent = msg.reply_to_message;
  // Telegram often reports the topic root as an implicit reply.
  const reply = parent && parent.message_id !== thread;
  const draft = reply ? draftForMessage(chat, thread, parent.message_id) : undefined;
  if (reply && !draft) return false;
  if (draftForMessage(chat, thread, msg.message_id)) return true;

  try {
    if (!await wantsRecipe(msg.text, !!draft)) return !!draft;
  } catch {
    logger.warn({ chat }, 'recipe classifier unavailable');
    if (draft) await ctx.reply('Не получилось разобрать ответ. Попробуй ещё раз под рецептом.');
    return !!draft;
  }
  if (enqueueRecipe(chat, thread, msg.message_id, msg.text, draft)) {
    await ctx.react('👀').catch(() => {});
    runRecipes(ctx.api);
  }
  return true;
}
