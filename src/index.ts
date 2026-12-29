import { importPeople } from './bot/flows/people.js';
import { run } from '@grammyjs/runner';
import { loadConfig } from './config.js';
import { logger } from './logger.js';
import { migrate } from './db/migrate.js';
import { closeDb } from './db/client.js';
import { ensureAdmin } from './db/repos/users.repo.js';
import { expireOld } from './db/repos/pending.repo.js';
import { buildBot, BOT_COMMANDS } from './bot/bot.js';
import { runRecipes } from './recipes/worker.js';
import { retryRatings } from './recipes/ratings.js';
import { runDueTasks } from './scheduler.js';
import { runDueWatches } from './watch/poller.js';
import { runDueCalendarFetches } from './calendar/poller.js';
import { runDueCalendarNotices } from './calendar/reminders.js';
import { runDueFlightWatches } from './flight/poller.js';
import { runDueEpisodes } from './episodes/closer.js';
import { runDueDotaSync } from './dota/sync.js';
import { flushStaleLexicons } from './bot/flows/lexicon.js';
import { flushStaleMemories } from './bot/flows/memory.js';
import { isHumorEnabled } from './llm/humorize.js';
import { isSlangPassEnabled } from './llm/slang.js';

async function main(): Promise<void> {
  const cfg = loadConfig();

  // Log resolved feature flags at startup (no secrets) so a deploy can be
  // verified from the logs. `humor` is true only when the flag is on AND an
  // OpenAI key is present — exactly the condition for the humorizer to run.
  const humor = isHumorEnabled();
  // Same shape for the slang pass: on only with the flag AND an OpenAI key.
  const slangPass = isSlangPassEnabled();
  logger.info(
    {
      model: cfg.ANTHROPIC_MODEL,
      webSearch: cfg.ENABLE_WEB_SEARCH,
      surf: cfg.ENABLE_SURF,
      memory: cfg.ENABLE_MEMORY,
      watch: cfg.ENABLE_WATCH,
      calendar: cfg.ENABLE_CALENDAR,
      dota: cfg.ENABLE_DOTA,
      humor,
      humorModel: humor ? cfg.OPENAI_HUMOR_MODEL : undefined,
      slang: slangPass,
      inline: cfg.ENABLE_INLINE,
    },
    'startup config',
  );

  migrate();
  ensureAdmin(cfg.ADMIN_TELEGRAM_ID);
  void importPeople().catch(err => logger.warn({ err }, 'nickname import failed'));

  const bot = buildBot(cfg.BOT_TOKEN);

  runRecipes(bot.api); // Resume any unfinished drafts after a restart.

  // Periodically expire stale pending previews.
  const sweeper = setInterval(() => {
    try {
      const n = expireOld(cfg.PENDING_TTL_MINUTES);
      if (n > 0) logger.debug({ n }, 'expired pending previews');
    } catch (err) {
      logger.warn({ err }, 'pending sweep failed');
    }
  }, 5 * 60_000);
  sweeper.unref();

  // Fire due reminders / recurring tasks every minute; page watches poll on the
  // same tick (each watch keeps its own next-check time, so the minute tick is
  // just the heartbeat).
  const scheduler = setInterval(() => {
    void retryRatings().catch(() => logger.warn('recipe rating retry failed'));
    void runDueTasks(bot).catch((err) => {
      logger.warn({ err }, 'scheduler tick failed');
    });
    void runDueWatches(bot).catch((err) => {
      logger.warn({ err }, 'watch tick failed');
    });
    // Flight watches poll on the same heartbeat (their own next-check pacing).
    void runDueFlightWatches(bot).catch((err) => {
      logger.warn({ err }, 'flight watch tick failed');
    });
    // Episodic memory rides the same heartbeat: close finished conversation
    // sessions (chats that have gone quiet) into journal entries.
    void runDueEpisodes().catch((err) => {
      logger.warn({ err }, 'episode tick failed');
    });
    // Calendars ride it too: re-fetch due ICS feeds, then plan/send the smart
    // reminders (each keeps its own due times, the tick is just the heartbeat).
    void runDueCalendarFetches(bot)
      .then(() => runDueCalendarNotices(bot))
      .catch((err) => {
        logger.warn({ err }, 'calendar tick failed');
      });
  }, 60_000);
  scheduler.unref();

  // Catch-up extraction for chats that went quiet before filling a batch, so the
  // "once a day" lexicon/memory triggers still fire. Best-effort; the per-message
  // path handles active chats.
  const lexiconFlusher = setInterval(() => {
    void flushStaleLexicons().catch((err) => {
      logger.warn({ err }, 'lexicon flush tick failed');
    });
    void flushStaleMemories().catch((err) => {
      logger.warn({ err }, 'memory flush tick failed');
    });
    // The Dota knowledge base decides for itself whether anything is due (a
    // once-a-day probe, a crawl only at night or when the patch moved), so the
    // hourly heartbeat is all it needs.
    void runDueDotaSync();
  }, 60 * 60_000);
  lexiconFlusher.unref();

  // Startup catch-up: an empty base would leave the dota chat unanswerable until
  // the night hour, so the first boot (and any boot with no data) syncs now.
  void runDueDotaSync();

  // Concurrent long polling: the runner processes updates concurrently instead of
  // one-at-a-time, so a slow LLM turn in one chat no longer blocks every other chat.
  // Per-chat ordering is preserved by the `sequentialize` middleware (see bot.ts).
  // allowed_updates must name message_reaction EXPLICITLY — Telegram's default
  // set omits it, and without it the forward batch's reaction-button taps never
  // reach the bot. The rest mirrors what the handlers actually consume. (In
  // groups Telegram additionally requires the bot to be an admin to deliver
  // reaction updates at all.)
  const runner = run(bot, {
    runner: {
      fetch: {
        allowed_updates: [
          'message',
          'callback_query',
          'my_chat_member',
          'message_reaction',
          // Inline mode: the query (a card per keystroke) and the pick that
          // triggers the real answer. chosen_inline_result additionally needs
          // /setinlinefeedback enabled at 100% in BotFather.
          'inline_query',
          'chosen_inline_result',
        ],
      },
    },
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'shutting down');
    clearInterval(sweeper);
    clearInterval(scheduler);
    clearInterval(lexiconFlusher);
    if (runner.isRunning()) await runner.stop();
    closeDb();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    const me = await bot.api.getMe();
    logger.info({ username: me.username }, 'bot started (concurrent long polling)');
    await bot.api.setMyCommands(BOT_COMMANDS);
  } catch (err) {
    logger.warn({ err }, 'could not set command menu');
  }

  // Keep the process alive until the runner stops (SIGINT/SIGTERM → shutdown()).
  await runner.task();
}

main().catch((err) => {
  logger.error({ err }, 'fatal startup error');
  process.exit(1);
});
