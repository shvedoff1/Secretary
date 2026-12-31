import { InlineKeyboard, type Context } from 'grammy';
import { loadConfig } from '../../config.js';
import { expensesAllowedIn } from '../../core/chatScope.js';
import { buildDraft } from '../../core/expenseService.js';
import { parseSharedList, recordingBody } from '../../core/sharedList.js';
import { getProvider } from '../../core/registry.js';
import { getChatConfig, listChatConfigs } from '../../db/repos/chatConfig.repo.js';
import { getTimezone } from '../../db/repos/chatSettings.repo.js';
import { getMapping } from '../../db/repos/memberMap.repo.js';
import { expenseRoster, getAliasMap } from '../../db/repos/nameAlias.repo.js';
import {
  createPending, getPending, privatePreview, setStatus, type Pending,
} from '../../db/repos/pending.repo.js';
import { parseExpenseOnly } from '../../llm/assistant.js';
import { toParsedExpense } from '../../llm/schema.js';
import { logger } from '../../logger.js';
import { shortId } from '../../util/ids.js';
import { isValidCurrencyCode } from '../../util/money.js';
import { isForwarded } from '../forwarded.js';
import { previewKeyboard } from '../keyboards.js';
import { chatLabel } from '../permissions.js';
import { isFreshBotRequest } from '../triggers.js';
import { senderName } from './assist.js';
import { nameMapFromMembers, renderDraft } from './preview.js';
import { startTyping } from './typing.js';

// High-confidence shortcuts only. Other wording can open the very same
// picker through the assistant, alongside the diary and reminders.
const EXPENSE = /^(?:трат[уы]|расходы?|в\s+(?:траты|расходы|сплид|splid))(?![\p{L}\d_])/iu;
const ALLOCATION = /(?<!\p{L})(?:(?:за|о)?платил[аи]?|плательщик|(?:раз|по)?делим|(?:раз|по)?дели(?:ть)?\s+на)(?!\p{L})/iu;

const STALE = 'Группа Splid изменилась или черновик устарел. Пришли трату заново.';

type Target = { chatId: number; provider: string; groupId: string };
type Request = { text: string; source: 'text' | 'voice' };
type Picker = Request & { choices: Target[] };
type Clarification = Request & { target: Target };

// Only the configured owner has this shortcut. Keying by the bot's DM message
// lets several purchases wait independently and binds each tap to its own list.
// The raw request stays in memory until selection/clarification or timeout.
const waiting = new Map<number, { request: Picker | Clarification; timer: NodeJS.Timeout }>();

function park(messageId: number, request: Picker | Clarification) {
  const timer = setTimeout(() => waiting.delete(messageId),
    loadConfig().PENDING_TTL_MINUTES * 60_000).unref();
  waiting.set(messageId, { request, timer });
}

function consume(messageId: number) {
  clearTimeout(waiting.get(messageId)?.timer);
  waiting.delete(messageId);
}

export function isOwnerDm(ctx: Context): boolean {
  return ctx.chat?.type === 'private' && ctx.chat.id === ctx.from?.id &&
    ctx.from.id === loadConfig().ADMIN_TELEGRAM_ID;
}

function currentTarget(chatId: number): Target | undefined {
  if (!expensesAllowedIn(chatId)) return;
  const cfg = getChatConfig(chatId);
  if (cfg?.provider_group_id) {
    return { chatId, provider: cfg.provider_name, groupId: cfg.provider_group_id };
  }
}

function stillConnected(target: Target) {
  const current = currentTarget(target.chatId);
  return current?.groupId === target.groupId && current.provider === target.provider;
}

// Bind both routes to the actual Telegram input once. The model can request
// a picker, but cannot provide a destination, an amount or substitute text.
export function privateExpenseRequest(
  ctx: Context, text: string, source: Request['source'],
) {
  if (!isOwnerDm(ctx) || !ctx.message || isForwarded(ctx.message)) return;
  const chooseGroup = () => showExpenseGroups(ctx, { text, source });
  return {
    chooseGroup,
    handleDirect: async () => {
      const body = recordingBody(text);
      const structured = parseSharedList(text) !== undefined;
      // A fresh recording command in a reply must not replace an earlier draft.
      const fresh = body !== undefined && (structured || EXPENSE.test(body) ||
        (/\d/.test(body) && ALLOCATION.test(body)));
      if (!fresh && await handlePrivateReply(ctx, { text, source })) return true;
      if (!fresh && !structured) return false;
      await chooseGroup();
      return true;
    },
  };
}

async function handlePrivateReply(ctx: Context, { text, source }: Request): Promise<boolean> {
  const replyId = ctx.message?.reply_to_message?.message_id;
  if (replyId && !isFreshBotRequest(ctx, text)) {
    const prior = waiting.get(replyId)?.request;
    if (prior && 'target' in prior) {
      consume(replyId);
      await draftInDm(ctx, replyId, prior.target, {
        source: prior.source, text: prior.text + '\nУточнение: ' + text,
      });
      return true;
    }
    const pending = privatePreview(ctx.from!.id, replyId);
    if (pending) {
      const target = currentTarget(pending.chatId);
      if (!target) await ctx.reply(STALE);
      else await draftInDm(ctx, replyId, target, { text, source }, pending);
      return true;
    }
  }
  return false;
}

async function showExpenseGroups(ctx: Context, request: Request): Promise<void> {
  if (!isOwnerDm(ctx) || !ctx.message || isForwarded(ctx.message)) return;
  const choices = listChatConfigs().flatMap(c =>
    expensesAllowedIn(c.chat_id) && c.provider_group_id
      ? [{ chatId: c.chat_id, provider: c.provider_name, groupId: c.provider_group_id }]
      : [],
  );
  if (!choices.length) {
    await ctx.reply('Нет групп со Splid. Подключи его в нужном групповом чате командой /group <код>.');
    return;
  }
  const labels = choices.map(c => chatLabel(c.chatId));
  const keyboard = new InlineKeyboard();
  labels.forEach((label, i) => {
    const name = labels.indexOf(label) === labels.lastIndexOf(label)
      ? label : `${label} (${choices[i]!.chatId})`;
    keyboard.text(name, `eg:${i}`).row();
  });
  keyboard.text('❌ Отмена', 'eg:no');
  const sent = await ctx.reply('В какую группу записать трату?', {
    reply_markup: keyboard, reply_parameters: { message_id: ctx.message!.message_id },
  });
  park(sent.message_id, { ...request, choices });
}

export async function handleExpenseGroup(ctx: Context): Promise<void> {
  const messageId = ctx.callbackQuery?.message?.message_id;
  const action = /^eg:(no|\d+)$/.exec(ctx.callbackQuery?.data ?? '')?.[1];
  const picker = messageId && isOwnerDm(ctx) ? waiting.get(messageId)?.request : undefined;
  if (!messageId || !picker || !('choices' in picker) || !action ||
      (action !== 'no' && !picker.choices[Number(action)])) {
    await ctx.answerCallbackQuery({ text: 'Выбор недоступен. Пришли трату заново.' });
    return;
  }
  // Consume before the first await: double taps cannot create a second draft.
  consume(messageId);
  await ctx.answerCallbackQuery();
  if (action === 'no') {
    await ctx.editMessageText('❌ Отменено.');
    return;
  }
  await draftInDm(ctx, messageId, picker.choices[Number(action)]!, picker);
}

async function draftInDm(
  ctx: Context, messageId: number, target: Target, request: Request, previous?: Pending,
): Promise<void> {
  const { chatId, groupId, provider } = target;
  const dm = ctx.from!.id;
  const cfg = getChatConfig(chatId);
  if (!cfg || !stillConnected(target)) {
    await ctx.api.editMessageText(dm, messageId, STALE);
    return;
  }
  const typing = startTyping(ctx);
  let shown = 0;
  try {
    const members = await getProvider(provider).listMembers({ groupId });
    if (!members.length) {
      await ctx.reply('В группе Splid нет участников. Проверь состав и пришли трату заново.');
      return;
    }
    if (!stillConnected(target)) {
      await ctx.api.editMessageText(dm, messageId, STALE);
      return;
    }
    const nameOf = nameMapFromMembers(members);
    const userContent = previous
      ? `Исправь эту трату и верни её целиком через record_expense.\n` +
        `${renderDraft(previous.draft, nameOf)}\nПравка: ${request.text}`
      : request.text;
    let expenses = previous ? undefined : parseSharedList(request.text, cfg.default_currency);
    if (!expenses) {
      const inputs = await parseExpenseOnly({
        defaultCurrency: cfg.default_currency, members: expenseRoster(chatId, members),
        senderName: senderName(ctx), timezone: getTimezone(chatId), userContent,
      });
      expenses = inputs.map(toParsedExpense);
    }
    // The group and the DM run concurrently. A reconnect expires pending
    // previews in SQLite, but a picker or in-flight parse has no row yet.
    if (!stillConnected(target) || (previous && getPending(previous.id)?.status !== 'awaiting')) {
      await ctx.api.editMessageText(dm, messageId, STALE);
      return;
    }

    const heading = `📍 ${chatLabel(chatId)}`;
    const senderMemberId = getMapping(chatId, dm)?.provider_member_id ?? null;
    const aliases = getAliasMap(chatId);
    const drafts = expenses.map(parsed => buildDraft({
      parsed, members, senderMemberId, defaultCurrency: cfg.default_currency, aliases,
    }));
    if (!drafts.length || (previous && drafts.length !== 1) || drafts.some(d =>
      !Number.isSafeInteger(d.amountMinor) || d.amountMinor <= 0 || !isValidCurrencyCode(d.currency) ||
      new Set(d.profiteers.map(p => p.memberId)).size !== d.profiteers.length)) {
      if (previous) {
        await ctx.reply('Не понял правку. Ответь на прежний черновик одной тратой с суммой.');
      } else {
        const question = heading + '\nУточни ответом на это сообщение суммы покупок и на кого их делим.';
        // A second clarification can't edit the same question to identical text.
        if (ctx.callbackQuery) await ctx.api.editMessageText(dm, messageId, question);
        else messageId = (await ctx.reply(question)).message_id;
        park(messageId, { target, text: request.text, source: request.source });
      }
      return;
    }
    // Each purchase gets its own buttons and reply target. DM updates are
    // serialized, so a tap cannot run before Telegram returns the message id.
    for (const draft of drafts) {
      const hint = !draft.payers.length && !members.some(m => m.id === senderMemberId)
        ? '\nЧтобы распознать «я», укажи имя плательщика в ответе или выполни /link <имя> в самой группе.'
        : '';
      const position = drafts.length > 1 ? ` (${shown + 1} из ${drafts.length})` : '';
      const preview = heading + position + '\n' +
        renderDraft(draft, nameOf, members.map(m => m.name)) + hint;
      const id = shortId();
      const options = { reply_markup: previewKeyboard(id) };
      if (shown === 0) await ctx.api.editMessageText(dm, messageId, preview, options);
      else messageId = (await ctx.reply(preview, options)).message_id;
      if (!stillConnected(target) || (previous && getPending(previous.id)?.status !== 'awaiting')) {
        await ctx.api.editMessageText(dm, messageId, STALE);
        return;
      }
      if (previous) setStatus(previous.id, 'cancelled');
      createPending({ chatId, tgUserId: dm, draft, source: request.source, privateMessageId: messageId }, id);
      shown++;
    }
  } catch (err) {
    logger.warn({ err, chatId }, 'private expense preview failed');
    await ctx.reply(shown
      ? 'Успел показать только часть списка. Остальные покупки пришли отдельно. В Splid пока ничего не записано.'
      : 'Не удалось подготовить черновик. Ничего не записано. Пришли трату заново.');
  } finally {
    typing.stop();
  }
}
