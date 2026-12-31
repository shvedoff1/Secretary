import type { Context } from 'grammy';
import { loadConfig } from '../../config.js';
import { logger } from '../../logger.js';
import { handleAliasText } from '../commands/aliases.js';
import { isAddressed } from '../triggers.js';
import { runAndRespond, senderName } from '../flows/assist.js';
import { privateExpenseRequest } from '../flows/privateExpense.js';
import { learnFromMessage } from '../flows/lexicon.js';
import { learnMemoryFromMessage } from '../flows/memory.js';
import { downloadTelegramFile } from '../../util/telegramFile.js';
import { isTranscriptionEnabled, transcribeAudio } from '../../llm/transcribe.js';
import { setTranscript } from '../transcriptCache.js';
import { handlePhotoTurn } from './onPhoto.js';
import { forwardOrigin, isForwarded, passiveLearningAllowed } from '../forwarded.js';
import { recordChatLog } from '../chatLog.js';
import { logRefs } from '../threads.js';
import { isListenOnly } from '../../db/repos/chatSettings.repo.js';
import {
  bufferForward,
  isForwardBufferEnabled,
  FORWARD_MARK,
} from '../forwardBuffer.js';

// "Writing it down" marker. We react with ✍️ as soon as a voice note arrives, so
// the chat sees it was heard; the mark stays only if it became an expense and is
// removed otherwise. Note: the valid Telegram reaction literal is the bare ✍
// (U+270D), without the emoji variation selector.
const WRITING = '✍' as const;

async function setWriting(ctx: Context): Promise<void> {
  try {
    await ctx.react(WRITING);
  } catch {
    /* reactions are best-effort (disabled in chat, missing rights, …) */
  }
}

async function clearWriting(ctx: Context): Promise<void> {
  try {
    await ctx.react([]);
  } catch {
    /* best-effort */
  }
}

/**
 * Forward a voice transcript to the admin's DM so flaky transcriptions can be
 * spotted even in chats the admin doesn't actively watch. Best-effort: never
 * throws, never blocks the main flow. Skipped when the admin sent the note in
 * their own DM (the transcript is already in front of them).
 */
async function dmTranscriptToAdmin(ctx: Context, transcript: string): Promise<void> {
  try {
    const adminId = loadConfig().ADMIN_TELEGRAM_ID;
    if (!ctx.chat || ctx.chat.id === adminId) return;
    const chatLabel =
      ctx.chat.type !== 'private' && 'title' in ctx.chat && ctx.chat.title
        ? ctx.chat.title
        : 'личка';
    const from = ctx.from
      ? [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') ||
        (ctx.from.username ? `@${ctx.from.username}` : `id ${ctx.from.id}`)
      : 'кто-то';
    await ctx.api.sendMessage(
      adminId,
      `🎤 Голосовое (${chatLabel}, ${from}) расшифровалось как:\n\n${transcript}`,
    );
  } catch (err) {
    logger.warn({ err }, 'failed to DM voice transcript to admin');
  }
}

/**
 * Voice messages: download the audio, transcribe it, then feed the transcript
 * into the same path as a typed message. Every voice note is treated as a message
 * addressed TO the bot — exactly as if the transcript had been typed with a ping —
 * so the bot always responds to what was said (an expense still becomes a preview,
 * anything else a normal reply). It no longer stays silent on notes that don't name
 * the bot or look like a spend.
 *
 * We mark every (transcribable) voice note with a ✍️ reaction up front and clear
 * it unless the note turned into a recorded expense, so the chat gets a light
 * acknowledgement that the bot heard it.
 */
export async function onVoice(ctx: Context): Promise<void> {
  const voice = ctx.message?.voice;
  if (!voice || !ctx.chat || !ctx.from) return;

  // Whether the user was clearly, directly talking to us (DM / @mention / reply to
  // the bot). The voice CONTENT is always answered now (see below), but the
  // "couldn't hear you" edge-case replies stay gated on this so a failed or empty
  // voice note in a group doesn't fire an error message at everyone.
  const addressed = isAddressed(ctx);

  if (!isTranscriptionEnabled()) {
    // Only nag when the user is clearly talking to us; stay quiet in groups.
    if (addressed) {
      await ctx.reply('Распознавание голоса не настроено. Напиши текстом, пожалуйста.');
    }
    return;
  }

  // LISTEN-ONLY chats (/listen): a voice note is a line of the work chat to be
  // transcribed and remembered, not a question — it's answered only when it is a
  // REPLY to the bot (or carries an @mention in its caption). Saying the bot's
  // name in the speech does NOT count: a work chat says «бот» about the product
  // all day. Everything else stays silent: no ✍ mark, no reply, no admin DM.
  const listenOnly = ctx.chat.type !== 'private' && isListenOnly(ctx.chat.id);

  // Acknowledge receipt; cleared below unless this becomes an expense. A
  // listen-only chat gets no mark — dozens of ✍ blinking on and off is noise.
  if (!listenOnly) await setWriting(ctx);

  let transcript: string;
  try {
    const audio = await downloadTelegramFile(ctx, voice.file_id);
    transcript = await transcribeAudio(audio, 'voice.ogg', voice.mime_type ?? 'audio/ogg');
  } catch (err) {
    logger.error({ err }, 'failed to transcribe voice message');
    await clearWriting(ctx);
    if (addressed) await ctx.reply('Не смог распознать голосовое, попробуй ещё раз.');
    return;
  }

  if (!transcript) {
    await clearWriting(ctx);
    if (addressed) await ctx.reply('Не расслышал — в голосовом не было речи.');
    return;
  }

  const expense = privateExpenseRequest(ctx, transcript, 'voice');
  if (await expense?.handleDirect()) {
    await clearWriting(ctx);
    return;
  }

  // Remember the transcript keyed by this voice note's message id, so if someone
  // later REPLIES to it («запомни, это трата» / «это была трата») the reply handler
  // can recover what was said — a voice note carries no text/caption of its own.
  setTranscript(ctx.chat.id, ctx.message!.message_id, transcript);

  // The transcript is what this message SAID, so it goes into the chat's raw log
  // like any typed line — otherwise a voice-heavy chat would recap as silence.
  recordChatLog({
    chatId: ctx.chat.id,
    role: 'user',
    kind: 'voice',
    tgUserId: ctx.from.id,
    senderName: senderName(ctx),
    content: transcript,
    forwarded: isForwarded(ctx.message),
    ...logRefs(ctx.message),
  });

  // DM the admin what we heard, so they can catch flaky transcriptions even in
  // chats they don't actively watch. Best-effort; skip when the admin themselves
  // sent the note in their own DM (they'd just get a duplicate).
  // (Not in a listen-only chat: there every note is transcribed, so the DM would
  // be a second copy of the whole chat.)
  if (!listenOnly) void dmTranscriptToAdmin(ctx, transcript);

  if ((!listenOnly || addressed) && !isForwarded(ctx.message) && await handleAliasText(ctx, transcript)) {
    await clearWriting(ctx);
    return;
  }

  // Learn the chat's slang from the transcript too — every message counts, not
  // just the ones we reply to. Fire-and-forget and best-effort. A FORWARDED voice
  // note is someone else's voice, so passive learning skips it exactly like a
  // forwarded text message does (see passiveLearningAllowed).
  const learnable = passiveLearningAllowed(ctx.message);
  if (learnable) void learnFromMessage(ctx.chat.id, transcript);
  // Build weighted long-term memory from the transcript too. Best-effort.
  if (learnable && ctx.from) {
    void learnMemoryFromMessage(ctx.chat.id, ctx.from.id, senderName(ctx), transcript);
  }

  // Listen-only: logged and learned above — that's the job. Answer only a note
  // that explicitly replies to / pings the bot.
  if (listenOnly && !addressed) {
    logger.info({ chatId: ctx.chat.id }, 'voice logged silently (listen-only)');
    return;
  }

  // A FORWARDED voice note is someone else's voice, not the sender talking to the
  // bot — so it joins the forward batch instead of getting an instant reply. The
  // transcript is ready (cached above, admin already DM'd), the ✍ ack is swapped
  // for the pack mark, and the content is answered when the user asks — or the
  // moment they tap the mark, which is the no-typing path for a single note.
  if (isForwardBufferEnabled() && isForwarded(ctx.message)) {
    bufferForward(ctx.chat.id, {
      messageId: ctx.message!.message_id,
      origin: forwardOrigin(ctx.message) ?? 'источник неизвестен',
      kind: 'voice',
      text: transcript,
    });
    try {
      await ctx.react(FORWARD_MARK);
    } catch {
      /* best-effort */
    }
    return;
  }

  // A voice note REPLYING to a photo is a receipt split spoken aloud — the amounts
  // are in the picture, the voice says who had what. Feed BOTH the photo and the
  // transcript to the receipt handler (mirroring the text «reply to a photo» path in
  // onMessage) instead of routing the transcript as standalone text: on its own it
  // carries no numbers and wouldn't look like an expense. Keep the photo's original
  // caption too — it may hold the real instruction («Скай, на меня Ивана и Антона»).
  // Passed as addressed (like every voice note), matching the text ping-a-photo path
  // in onMessage, so the receipt handler shows its preview/answer rather than staying
  // silent.
  const replyTo = ctx.message!.reply_to_message;
  if (replyTo?.photo && replyTo.photo.length > 0) {
    const caption = replyTo.caption ? `${replyTo.caption}\n\n${transcript}` : transcript;
    // The ✍️ was just a "heard you" ack; the receipt handler owns the UI from here
    // (its own 👀 while working, then a preview), so drop our mark before delegating.
    await clearWriting(ctx);
    await handlePhotoTurn(ctx, replyTo.photo, caption, true);
    return;
  }

  // Every voice note is treated as a message addressed to the bot — the same as a
  // text message that pings it. We no longer route/ignore transcripts by whether
  // they name the bot or look like an expense: the bot always responds to what was
  // said (an expense still becomes a preview, anything else a normal reply).
  //
  // We own the reaction here (✍️ already set), so tell runAndRespond not to
  // manage its own 👀 indicator. Keep ✍️ only when an expense was drafted.
  const outcome = await runAndRespond(ctx, {
    userContent: transcript,
    chooseExpenseGroup: expense?.chooseGroup,
    addressed: true,
    source: 'voice',
    allowRestaurants: true,
    historyText: `[голос] ${transcript}`,
    manageReaction: false,
    // A spoken ask consumes a pending forwarded pack exactly like a typed one.
    includeForwardBatch: true,
  });
  if (outcome !== 'expense') await clearWriting(ctx);
}
