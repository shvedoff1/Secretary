import { handleDayTypeCallback } from './handlers/onFoodDayType.js';
import { Bot } from 'grammy';
import { sequentialize } from '@grammyjs/runner';
import { logger } from '../logger.js';
import { authGate } from './middleware/auth.js';
import { cmdStart } from './commands/start.js';
import { cmdHelp } from './commands/help.js';
import { cmdRequest } from './commands/request.js';
import { cmdApprove, cmdDeny, handleUserCallback } from './commands/approve.js';
import { cmdWhitelist, cmdAllow } from './commands/whitelist.js';
import { cmdAdmins, cmdSuperAdmin } from './commands/admins.js';
import { getChatMode, setChatTitle } from '../db/repos/chatSettings.repo.js';
import { modeAllowsReactions } from '../modes.js';
import { cmdGroup } from './commands/group.js';
import { cmdMembers } from './commands/members.js';
import { cmdAlias, cmdAliases, cmdUnalias } from './commands/aliases.js';
import { cmdLink } from './commands/link.js';
import { cmdWhoami } from './commands/whoami.js';
import { cmdMemory, cmdRemember, cmdForget } from './commands/memory.js';
import { cmdTasks, cmdCancelTask, cmdTaskHumor } from './commands/tasks.js';
import { cmdWatch } from './commands/watch.js';
import { cmdCalendar } from './commands/calendar.js';
import { cmdFlight } from './commands/flight.js';
import { cmdPoi, cmdDelPoi } from './commands/poi.js';
import { cmdRestaurant, cmdRestaurants } from './commands/restaurants.js';
import { handleRestaurantCallback, onRestaurantReply, tryGroupRestaurantPoll } from './handlers/onRestaurant.js';
import { traceRestaurantJoin } from './restaurantTrace.js';
import { cmdSlang } from './commands/lexicon.js';
import { cmdRules } from './commands/rules.js';
import { cmdFood } from './commands/food.js';
import { cmdTrata } from './commands/expenseTerm.js';
import { cmdPing } from './commands/ping.js';
import { cmdDota } from './commands/dota.js';
import {
  cmdChats,
  cmdChat,
  cmdSetGroup,
  cmdSetCurrency,
  cmdSetMemory,
  cmdAddMemory,
  cmdPersona,
  cmdDedupeMemory,
  cmdEditMemory,
  cmdReconcile,
  cmdClearMemory,
  cmdSetLink,
  cmdUnlink,
  cmdMode,
  cmdModes,
  cmdPrompt,
  cmdSetup,
  cmdTrust,
  cmdChime,
  cmdListen,
  cmdHumor,
  cmdReact,
  cmdChatLog,
  cmdEpisodes,
  cmdProfile,
} from './commands/admin.js';
import { cmdRecipes } from './handlers/onRecipe.js';
import { handleRecipeCallback } from './handlers/onRecipeActions.js';
import { onMessage } from './handlers/onMessage.js';
import { onPhoto } from './handlers/onPhoto.js';
import { onDocument } from './handlers/onDocument.js';
import { onVideo } from './handlers/onVideo.js';
import { learnTopicName } from './threads.js';
import { onVoice } from './handlers/onVoice.js';
import { onBotMembership, handleModeCallback } from './handlers/onBotMembership.js';
import { onInlineQuery, onChosenInlineResult } from './handlers/onInlineQuery.js';
import { onForwardReaction } from './handlers/onForwardReaction.js';
import { registerExpiryApi } from './forwardBuffer.js';
import { handleExpenseCallback } from './flows/confirm.js';
import { handleExpenseGroup } from './flows/privateExpense.js';
import { maybeAutoReact } from './reactions.js';
import { cancelChime } from './flows/chime.js';

export function buildBot(token: string): Bot {
  const bot = new Bot(token);

  // Concurrency ordering: updates are processed concurrently (via @grammyjs/runner
  // in index.ts) so one slow LLM turn no longer blocks every other chat. But within
  // a SINGLE chat order still matters — pending expense previews, edit-target maps,
  // the chime silence timer and the lexicon/memory buffers are all per-chat mutable
  // state, and a correction must not overtake the message it corrects. sequentialize
  // keyed by chat id keeps each chat strictly in order while letting different chats
  // run in parallel. Must be the FIRST middleware so the whole chain is ordered.
  bot.use(sequentialize((ctx) => {
    // Log arrival before any slow turn in the same chat can delay this tap.
    traceRestaurantJoin(ctx, 'received');
    return ctx.chat?.id.toString();
  }));

  // "Bot was added/removed" onboarding runs BEFORE the auth gate: the person
  // adding the bot to a chat is usually not whitelisted, but the admin must
  // still get the join notification (with the mode picker). The handler only
  // ever DMs the admin, so it's safe in front of the gate.
  bot.on('my_chat_member', onBotMembership);

  // Inline mode runs BEFORE the auth gate for the same reason: an inline query
  // can come from anyone anywhere, and the gate would swallow a stranger's query
  // silently — leaving their Telegram client spinning forever. The handlers do
  // their own STRICTER check (whitelisted users only, no trusted-group exemption
  // — inline carries no chat id to exempt by) and answer strangers with an
  // explicit «доступ закрыт» stub, never an LLM call.
  bot.on('inline_query', onInlineQuery);
  bot.on('chosen_inline_result', onChosenInlineResult);

  // Group polls are handled directly without opening the general command,
  // assistant or reaction routes below to participants without bot access.
  bot.use((ctx, next) => authGate(ctx, next, tryGroupRestaurantPoll));

  // Light auto-reactions: with a small probability, drop a random positive
  // reaction on a message. Runs for any message type that passed the gate, then
  // continues the chain so normal routing (commands, expense/chat) still happens.
  bot.on('message', async (ctx, next) => {
    // Any new message (of any type) means the chat is active: cancel a pending
    // spontaneous chime so the bot only ever chimes into a genuine lull.
    if (ctx.chat?.id != null) cancelChime(ctx.chat.id);
    // Keep the chat's display name fresh so /chats shows names, not bare ids
    // (the SQL no-ops when the title hasn't changed).
    if (ctx.chat && 'title' in ctx.chat && ctx.chat.title) {
      setChatTitle(ctx.chat.id, ctx.chat.title);
    }
    // Forum topic names are only ever revealed in passing (Telegram has no
    // "list topics" call for bots) — pick them up from every message.
    if (ctx.chat?.id != null && ctx.message) learnTopicName(ctx.chat.id, ctx.message);
    // No playful reactions where the mode structurally forbids them (the tutor's
    // study room); everywhere else the per-chat /react switch decides inside
    // maybeAutoReact.
    if (ctx.chat?.id == null || modeAllowsReactions(getChatMode(ctx.chat.id))) {
      await maybeAutoReact(ctx);
    }
    await next();
  });

  bot.command('start', cmdStart);
  bot.command('help', cmdHelp);
  bot.command('request', cmdRequest);
  bot.command('approve', cmdApprove);
  bot.command('deny', cmdDeny);
  bot.command('whitelist', cmdWhitelist);
  bot.command('allow', cmdAllow);
  bot.command('group', cmdGroup);
  bot.command('members', cmdMembers);
  bot.command('link', cmdLink);
  bot.command('alias', cmdAlias);
  bot.command('aliases', cmdAliases);
  bot.command('unalias', cmdUnalias);
  bot.command('whoami', cmdWhoami);
  bot.command('memory', cmdMemory);
  bot.command('remember', cmdRemember);
  bot.command('forget', cmdForget);
  bot.command('tasks', cmdTasks);
  bot.command('canceltask', cmdCancelTask);
  bot.command('taskhumor', cmdTaskHumor);
  bot.command('watch', cmdWatch);
  bot.command('calendar', cmdCalendar);
  bot.command('flight', cmdFlight);
  bot.command('poi', cmdPoi);
  bot.command('delpoi', cmdDelPoi);
  bot.command('restaurant', cmdRestaurant);
  bot.command('restaurants', cmdRestaurants);
  bot.command('slang', cmdSlang);
  bot.command('rules', cmdRules);
  bot.command('recipes', cmdRecipes);
  bot.command('food', cmdFood);
  bot.command('trata', cmdTrata);
  bot.command('ping', cmdPing);

  // Chat administration (private chat with the bot): supreme admins manage every
  // chat, chat admins the chats granted to them via /admins.
  bot.command('admins', cmdAdmins);
  bot.command('superadmin', cmdSuperAdmin);
  bot.command('chats', cmdChats);
  bot.command('chat', cmdChat);
  bot.command('setgroup', cmdSetGroup);
  bot.command('setcurrency', cmdSetCurrency);
  bot.command('setmemory', cmdSetMemory);
  bot.command('addmemory', cmdAddMemory);
  bot.command('persona', cmdPersona);
  bot.command('dedupememory', cmdDedupeMemory);
  bot.command('editmemory', cmdEditMemory);
  bot.command('reconcile', cmdReconcile);
  bot.command('clearmemory', cmdClearMemory);
  bot.command('setlink', cmdSetLink);
  bot.command('unlink', cmdUnlink);
  bot.command('mode', cmdMode);
  bot.command('modes', cmdModes);
  bot.command('prompt', cmdPrompt);
  bot.command('setup', cmdSetup);
  bot.command('trust', cmdTrust);
  bot.command('chime', cmdChime);
  bot.command('listen', cmdListen);
  bot.command('humor', cmdHumor);
  bot.command('react', cmdReact);
  bot.command('chatlog', cmdChatLog);
  bot.command('episodes', cmdEpisodes);
  bot.command('profile', cmdProfile);
  bot.command('dota', cmdDota);

  bot.callbackQuery(/^u:/, handleUserCallback);
  bot.callbackQuery(/^e:/, handleExpenseCallback);
  bot.callbackQuery(/^eg:/, handleExpenseGroup);
  bot.callbackQuery(/^m:/, handleModeCallback);
  bot.callbackQuery(/^fdt:/, handleDayTypeCallback);
  bot.callbackQuery(/^rest:/, handleRestaurantCallback);
  bot.callbackQuery(/^rc:/, handleRecipeCallback);

  // Reaction taps: the forward batch's "process now" button. Delivered only
  // because index.ts requests message_reaction in allowed_updates; runs behind
  // the auth gate like everything else.
  bot.on('message_reaction', onForwardReaction);

  bot.on('message:photo', onPhoto);
  bot.on('message:document', onDocument);
  bot.on('message:voice', onVoice);
  bot.on(['message:video', 'message:video_note'], onVideo);
  bot.on('message:text', onRestaurantReply, onMessage);

  // Let the batch-expiry timer clear its reaction marks (it has no ctx of its own).
  registerExpiryApi(bot.api);

  bot.catch(async (err) => {
    if (err.ctx.callbackQuery?.data === 'rest:join') {
      traceRestaurantJoin(err.ctx, 'failed', err.error);
      return;
    }
    logger.error({ err: err.error, update: err.ctx.update.update_id }, 'bot error');
    // A handler that throws mid-way (e.g. a reply Telegram rejects) would
    // otherwise leave the user staring at silence. For an explicit command,
    // surface that something broke so it's never a silent no-op. Best-effort:
    // if even this reply fails, just swallow it.
    const wasCommand = (err.ctx.message?.text ?? '').startsWith('/');
    if (wasCommand) {
      try {
        await err.ctx.reply('⚠️ Не смог выполнить команду — что-то пошло не так.');
      } catch {
        /* nothing more we can do */
      }
    }
  });

  return bot;
}

export const BOT_COMMANDS = [
  { command: 'help', description: 'Что я умею' },
  { command: 'group', description: 'Подключить группу Splid' },
  { command: 'members', description: 'Участники группы' },
  { command: 'alias', description: 'Привязать кличку к участнику Splid' },
  { command: 'aliases', description: 'Клички участников Splid' },
  { command: 'unalias', description: 'Удалить кличку участника Splid' },
  { command: 'link', description: 'Привязать аккаунт к участнику Splid' },
  { command: 'memory', description: 'Заметки чата' },
  { command: 'remember', description: 'Добавить заметку' },
  { command: 'forget', description: 'Забыть пункт (/forget N) или очистить всё' },
  { command: 'tasks', description: 'Напоминания и регулярные задачи' },
  { command: 'canceltask', description: 'Отменить задачу по id' },
  { command: 'taskhumor', description: 'Юмор для задачи: /taskhumor <id> on|off' },
  { command: 'watch', description: 'Вотчеры страниц (/watch del <id> — снять)' },
  { command: 'calendar', description: 'Google Календарь: события и умные напоминания' },
  { command: 'flight', description: 'Слежки за рейсами (/flight del <id> — снять)' },
  { command: 'poi', description: 'Список мест (кафе, достопримечательности, планы)' },
  { command: 'delpoi', description: 'Удалить место по id' },
  { command: 'restaurant', description: 'Оценить ресторан вместе — /restaurant Название' },
  { command: 'restaurants', description: 'Рейтинг ресторанов и отзывы этого чата' },
  { command: 'slang', description: 'Словечки, которые я подхватил из чата' },
  { command: 'rules', description: 'Правила поведения в этом чате (/rules add <текст>)' },
  { command: 'recipes', description: 'Рецепты, голосование и рейтинг в этой теме' },
  { command: 'food', description: 'Дневник еды: калории за день/неделю, цель' },
  { command: 'trata', description: 'Слова, которые я считаю тратами' },
  { command: 'ping', description: 'Пингануть состав (/ping show — глянуть без пинга)' },
  { command: 'dota', description: 'База по доте: /dota, /dota sync, /dota <название>' },
  { command: 'whoami', description: 'Кто я для бота' },
  { command: 'request', description: 'Запросить доступ' },
];
