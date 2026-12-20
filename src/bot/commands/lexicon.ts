import type { Context } from 'grammy';
import { getLexicon, clearLexicon, copyTopSlang } from '../../db/repos/lexicon.repo.js';
import {
  isChatSlangEnabled,
  setChatSlangEnabled,
} from '../../db/repos/chatSettings.repo.js';
import { canManageChat } from '../permissions.js';
import { replyLong } from '../../util/telegramText.js';

const CLEAR_ARGS = new Set(['clear', 'reset', 'очистить', 'сброс', 'забудь']);
const ON_ARGS = new Set(['on', 'вкл', 'включи', 'включить']);
const OFF_ARGS = new Set(['off', 'выкл', 'выключи', 'выключить']);

/**
 * Split the argument string into an optional leading chat id and the rest.
 * A chat id is a (possibly negative) integer — Telegram group ids are negative,
 * so `/slang -100123` targets that chat while `/slang clear` does not.
 */
function parseSlangArgs(raw: string): { chatId: number | null; rest: string } {
  const trimmed = raw.trim();
  const m = /^(-?\d+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (m) {
    const id = Number(m[1]);
    if (Number.isSafeInteger(id) && id !== 0) {
      return { chatId: id, rest: (m[2] ?? '').trim() };
    }
  }
  return { chatId: null, rest: trimmed };
}

/**
 * `/slang` — show the slang/distorted words the bot has picked up from the chat.
 * `/slang clear` (reset/очистить/сброс) — wipe the learned lexicon for this chat.
 * `/slang on|off` (вкл/выкл) — admin switch for APPLYING that slang to replies:
 * it is the knob for the whole chat's voice, independent of `/humor`. Off means
 * neither the humorizer nor the standalone slang pass speaks the chat's lingo
 * (learning keeps running, so turning it back on picks up where it left off).
 *
 * `/slang <targetId> copy <sourceId> <N>` — one-time copy in a manager DM.
 * Admins can also target another chat from a private chat with the bot:
 * `/slang <chatId>` shows that chat's slang, `/slang <chatId> clear` wipes it,
 * `/slang <chatId> on|off` toggles it — so the group's learned lingo can be
 * inspected/reset/switched from the DM (a group's lexicon is otherwise
 * invisible from anywhere else).
 */
export async function cmdSlang(ctx: Context): Promise<void> {
  if (!ctx.chat) return;
  const { chatId, rest } = parseSlangArgs((ctx.match as string | undefined) ?? '');

  const targetId = chatId ?? ctx.chat.id;
  const arg = rest.toLowerCase();
  const forOther = targetId !== ctx.chat.id;

  // Only an explicit destination in a DM can receive a snapshot. Check both
  // grants before reading the source, including its size.
  if (/^(?:\S+\s+)?copy(?:\s|$)/.test(arg)) {
    if (ctx.chat.type !== 'private') {
      await ctx.reply('Копировать сленг можно только в личке с ботом.');
      return;
    }
    const match = /^copy\s+(-?\d+)\s+(\d+)$/.exec(arg);
    const sourceId = Number(match?.[1]);
    const topN = Number(match?.[2]);
    if (
      chatId === null || !Number.isSafeInteger(sourceId) || sourceId === 0 ||
      !Number.isSafeInteger(topN) || topN < 1
    ) {
      await ctx.reply('В личке: /slang <куда> copy <откуда> <сколько>. Например, /slang -222 copy -111 10. ID чатов — /chats.');
      return;
    }
    if (targetId === sourceId) {
      await ctx.reply('Укажи два разных чата.');
      return;
    }
    const uid = ctx.from?.id ?? 0;
    if (!canManageChat(uid, targetId) || !canManageChat(uid, sourceId)) {
      await ctx.reply('Копировать сленг может только админ обоих чатов.');
      return;
    }
    const { selected, added } = copyTopSlang(sourceId, targetId, topN);
    if (!selected) {
      await ctx.reply('В чате-источнике пока нет словечек.');
      return;
    }
    const muted = isChatSlangEnabled(targetId) ? '' : `\nСленг выключен. Включить: /slang ${targetId} on`;
    await ctx.reply(
      `Из ${sourceId} в ${targetId} · топ ${topN}\n` +
      `В топе: ${selected}. Добавлено: ${added}. Уже было: ${selected - added}.\n` +
      `Разовая копия без синхронизации. Посмотреть: /slang ${targetId}${muted}`,
    );
    return;
  }

  // Targeting another chat by id is an admin-only inspection from the DM. Reading
  // one chat's slang while sitting in another would leak between chats, so gate it.
  if (chatId !== null && chatId !== ctx.chat.id && !canManageChat(ctx.from?.id ?? 0, chatId)) {
    await ctx.reply('Чужой чат по id смотрит только его админ.');
    return;
  }

  // The on/off switch changes how the bot TALKS to everyone in the chat, so it's
  // admin-only (reading and clearing your own chat's words stays open).
  if (ON_ARGS.has(arg) || OFF_ARGS.has(arg)) {
    if (!canManageChat(ctx.from?.id ?? 0, targetId)) {
      await ctx.reply('Включать и выключать сленг может только админ этого чата.');
      return;
    }
    const on = ON_ARGS.has(arg);
    setChatSlangEnabled(targetId, on);
    const where = forOther ? `Чат ${targetId}: с` : 'С';
    const back = forOther ? `/slang ${targetId} ${on ? 'off' : 'on'}` : `/slang ${on ? 'off' : 'on'}`;
    await ctx.reply(
      on
        ? `🗣️ ${where}ленг ВКЛючен — буду вставлять ваши словечки во все ответы (факты не трогаю). Выключить: ${back}`
        : `😐 ${where}ленг ВЫКЛючен — отвечаю обычными словами. Словечки продолжаю запоминать. Включить: ${back}`,
    );
    return;
  }

  if (CLEAR_ARGS.has(arg)) {
    clearLexicon(targetId);
    await ctx.reply(forOther ? `🧹 Сленг чата ${targetId} очищен.` : '🧹 Выученный сленг очищен.');
    return;
  }

  const entries = getLexicon(targetId);
  if (entries.length === 0) {
    await ctx.reply(
      forOther
        ? `У чата ${targetId} пока нет выученных словечек.`
        : 'Пока не набрал ваших словечек — поболтайте, со временем подхвачу. (Сброс: /slang clear)',
    );
    return;
  }

  const lines = entries.map((e) =>
    e.gloss ? `• ${e.term} — ${e.gloss} (×${e.frequency})` : `• ${e.term} (×${e.frequency})`,
  );
  const header = forOther ? `🗣️ Словечки чата ${targetId}:` : '🗣️ Словечки чата:';
  // Show whether the words actually reach the replies — a full list with the
  // switch off otherwise looks like the bot is ignoring its own lexicon.
  const idArg = forOther ? `${targetId} ` : '';
  const state = isChatSlangEnabled(targetId)
    ? `Сленг в ответах: ВКЛ (выключить: /slang ${idArg}off)`
    : `Сленг в ответах: ВЫКЛ (включить: /slang ${idArg}on)`;
  const footer = `${state}\nСброс: /slang ${idArg}clear`;
  // The lexicon is unbounded, so this list can outgrow Telegram's 4096-char cap
  // in a chatty group — chunk it instead of letting the send silently 400.
  await replyLong(ctx, `${header}\n${lines.join('\n')}\n\n${footer}`);
}
