import { onRecipe } from './onRecipe.js';
import { privateExpenseRequest } from '../flows/privateExpense.js';
import { handleAliasText } from '../commands/aliases.js';
import type { Context } from 'grammy';
import {
  routeMessage,
  isAddressed,
  addressesBotByName,
  isFreshBotRequest,
} from '../triggers.js';
import { getEditTarget } from '../editTargets.js';
import { runAndRespond, rewordPending, senderName } from '../flows/assist.js';
import { learnFromMessage } from '../flows/lexicon.js';
import { learnMemoryFromMessage } from '../flows/memory.js';
import { recordChatMessage, armChime } from '../flows/chime.js';
import { getTranscript } from '../transcriptCache.js';
import { handlePhotoTurn } from './onPhoto.js';
import { runFileTurn } from './onDocument.js';
import { takePendingFile } from '../pendingFile.js';
import { classifyFile } from '../media.js';
import { getChatMode } from '../../db/repos/chatSettings.repo.js';
import { modeAllowsChime, modeAllowsSlang } from '../../modes.js';
import { forwardOrigin, isForwarded, passiveLearningAllowed } from '../forwarded.js';
import { recordChatLog } from '../chatLog.js';
import { isQuietChat } from '../listenMode.js';
import { expenseScanAllowed } from '../expenseScan.js';
import { logRefs } from '../threads.js';
import {
  bufferForward,
  isForwardBufferEnabled,
  FORWARD_MARK,
} from '../forwardBuffer.js';

export async function onMessage(ctx: Context): Promise<void> {
  const text = ctx.message?.text;
  if (!text || !ctx.chat || !ctx.from) return;
  if (text.startsWith('/')) return; // commands handled elsewhere

  const expense = privateExpenseRequest(ctx, text, 'text');
  if (await expense?.handleDirect()) return;
  if (await onRecipe(ctx)) return;

  // Handle explicit nickname requests before passive memory can learn a stale mapping.
  const quiet = isQuietChat(ctx);
  if (!isForwarded(ctx.message) && (isAddressed(ctx) || (!quiet && addressesBotByName(text)))
      && await handleAliasText(ctx, text)) return;

  // What the chat's MODE structurally allows: a tutor room learns no slang (the
  // tutor never speaks it) and never chimes in on its own — just question →
  // answer. Every other preset defers to the per-chat switches, which the preset
  // set when it was picked. (armChime re-checks the mode itself.)
  const mode = getChatMode(ctx.chat.id);
  const learnsSlang = modeAllowsSlang(mode);
  const chimes = modeAllowsChime(mode);

  // FORWARDED messages are someone else's words about someone else's life: learning
  // slang from them makes the bot speak a stranger's voice, and learning facts from
  // them fills the chat's memory with things nobody here said. Skipped by default
  // (LEARN_FROM_FORWARDS brings it back) — the model still SEES the message, marked
  // as forwarded, so chat rules decide the rest.
  const learnable = passiveLearningAllowed(ctx.message);

  // Passively learn the chat's slang from every message — even ones we won't reply
  // to (that's the point: read the whole room). Fire-and-forget and best-effort, so
  // it never delays or breaks the reply below.
  if (learnsSlang && learnable) void learnFromMessage(ctx.chat.id, text);
  // Likewise build the chat's weighted long-term memory (durable facts about the
  // group and its people) from every message. Fire-and-forget and best-effort.
  if (learnable) void learnMemoryFromMessage(ctx.chat.id, ctx.from.id, senderName(ctx), text);
  // Keep a rolling buffer of recent chatter so a later spontaneous chime has the
  // conversation to continue from — independent of whether we reply to this one.
  recordChatMessage(ctx.chat.id, senderName(ctx), text);

  // Persist the same line to the chat's raw log — the durable, per-chat record the
  // `summarize_chat` tool reads back («перескажи последние 200 сообщений»). Unlike
  // the ring buffer above it survives restarts, and unlike conversation_turn it
  // keeps the messages the bot never replied to. A forward is tagged as such.
  recordChatLog({
    chatId: ctx.chat.id,
    role: 'user',
    kind: 'text',
    tgUserId: ctx.from.id,
    senderName: senderName(ctx),
    content: text,
    forwarded: isForwarded(ctx.message),
    ...logRefs(ctx.message),
  });

  // FORWARDED message → the batch, not a reply. Forwards are someone else's words
  // passed along: answering each one (or scanning it for expenses) is noise, so it
  // is collected into the per-chat pack and marked with a reaction. The pack is
  // consumed by the user's next addressed message («сделай саммари») or by a tap
  // on the mark — see forwardBuffer.ts. In a DM this also stops the bot from
  // replying to every single forward.
  // Listen-only chats (/listen) record forwards like any message but never mark
  // or answer them — only an explicit ping/reply makes the bot speak there.
  if (!quiet && isForwardBufferEnabled() && isForwarded(ctx.message)) {
    bufferForward(ctx.chat.id, {
      messageId: ctx.message!.message_id,
      origin: forwardOrigin(ctx.message) ?? 'источник неизвестен',
      kind: 'text',
      text,
    });
    try {
      await ctx.react(FORWARD_MARK);
    } catch {
      /* reactions are best-effort */
    }
    return;
  }

  const replyTo = ctx.message?.reply_to_message;
  if (replyTo) {
    // Reword: a reply to a preview message re-parses the expense — but only when
    // it's an actual correction. A reply that @mentions the bot or addresses it by
    // name with a question/request ("@bot обнови прогноз по Бали") is a NEW ask, not
    // an edit to the trade, so let it fall through to normal processing (full
    // history/memory/tools) instead of being force-parsed as an expense and dying
    // with "Не понял правку". Bare corrections ("это Миша", "дели на всех") aren't
    // fresh requests, so they still reword. The reword flow itself also degrades
    // gracefully now (answers a non-correction) as a backstop for this heuristic.
    const pendingId = getEditTarget(ctx.chat.id, replyTo.message_id);
    if (pendingId && !isFreshBotRequest(ctx, text)) {
      await rewordPending(ctx, pendingId, replyTo.message_id, text);
      return;
    }
    // Reply to a photo while pinging the bot → look at that photo regardless,
    // using this message's text as the instruction/context. Keep the photo's
    // ORIGINAL caption too: it usually carries the real instruction (e.g.
    // «Скай, на меня Ивана и Антона»), and replying «это трата» without it
    // would drop that and make the bot split the expense among everyone.
    if (replyTo.photo && replyTo.photo.length > 0 && isAddressed(ctx)) {
      const photoCaption = replyTo.caption ? `${replyTo.caption}\n\n${text}` : text;
      await handlePhotoTurn(ctx, replyTo.photo, photoCaption, true);
      return;
    }
    // Same for a reply to a FILE («что тут по суммам?» under a PDF): the reply is
    // the request, the file is what it's about. This is also the answer path for a
    // file the bot asked about and the user replied to directly rather than just
    // typing — the parked slot below covers the typing case.
    if (replyTo.document && !replyTo.animation && isAddressed(ctx)) {
      const doc = replyTo.document;
      const kind = classifyFile(doc.mime_type, doc.file_name);
      if (kind !== 'unsupported') {
        takePendingFile(ctx.chat.id); // this reply names the file — drop any parked one
        const instruction = replyTo.caption ? `${replyTo.caption}\n\n${text}` : text;
        await runFileTurn(
          ctx,
          {
            fileId: doc.file_id,
            fileName: doc.file_name?.trim() || 'файл',
            mimeType: doc.mime_type,
            kind,
            messageId: replyTo.message_id,
          },
          instruction,
        );
        return;
      }
    }
  }

  // A file the bot asked about is waiting: THIS message is the answer to "что с
  // ним сделать?", so it becomes the instruction and the file is read now. Only on
  // an addressed message — in a group, chatter around a parked file must not claim
  // it (and burn the tokens the parking was there to save).
  if (isAddressed(ctx)) {
    const parked = takePendingFile(ctx.chat.id);
    if (parked) {
      await runFileTurn(ctx, parked, text);
      return;
    }
  }

  // Addressed → process; looks-like-expense → silent auto-expense; else ignore.
  // Also answer a by-name question to the bot ("Скай, какая погода?") even when
  // it isn't a reply/@mention — same rule as voice notes.
  //
  // A LISTEN-ONLY chat is stricter: an @mention or a reply to the bot, nothing
  // else — no by-name asks («бот, …» is how a work chat talks ABOUT the product),
  // and no silent expense scan (a model call on every number-bearing line).
  let decision = quiet ? (isAddressed(ctx) ? 'process' : 'ignore') : routeMessage(ctx, text);
  // The silent spend scan exists only where Splid is connected — elsewhere a
  // spend-looking line is plain chatter (no model call, the chime timer arms).
  if (decision === 'auto-expense' && !expenseScanAllowed(ctx.chat.id)) decision = 'ignore';
  if (!quiet && decision !== 'process' && addressesBotByName(text)) {
    decision = 'process';
  }
  if (decision === 'ignore') {
    // Not for us — start the silence countdown. If the chat then stays quiet for a
    // minute, the bot rolls the dice and may chime in to keep the conversation going.
    if (chimes && !quiet) armChime(ctx);
    return;
  }

  // When the user replies to some other message and addresses us (e.g. «запомни,
  // это трата» pointing at a spend we missed), include that referenced message as
  // context so the assistant can act on the example — e.g. record it or learn its
  // expense keywords. Earlier branches already handled replies to our preview/photo.
  // A replied-to VOICE note has no text/caption, so fall back to its cached
  // transcript (stashed when we transcribed it) — otherwise the bot would see the
  // user's «это трата» with no idea which expense they mean.
  const quoted =
    replyTo?.text ??
    replyTo?.caption ??
    (replyTo ? getTranscript(ctx.chat.id, replyTo.message_id) : undefined);
  // Name the author of the quoted message so the assistant attributes it correctly
  // (and doesn't answer/tag the wrong person when acting on a reply).
  const quotedAuthor = replyTo?.from
    ? [replyTo.from.first_name, replyTo.from.last_name].filter(Boolean).join(' ') ||
      (replyTo.from.username ? `@${replyTo.from.username}` : null)
    : null;
  const quotedLabel = quotedAuthor ? `сообщение от ${quotedAuthor}` : 'сообщение';
  const userContent =
    decision === 'process' && quoted
      ? `[В ответ на ${quotedLabel}: "${quoted}"]\n${text}`
      : text;

  await runAndRespond(ctx, {
    userContent,
    chooseExpenseGroup: expense?.chooseGroup,
    addressed: decision === 'process',
    allowRestaurants: true,
    source: 'text',
    historyText: text,
    // An addressed message right after a forwarded pack is the ask the pack was
    // forwarded for («сделай саммари») — pull it into this turn.
    includeForwardBatch: true,
  });
}
