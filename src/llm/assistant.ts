import type Anthropic from '@anthropic-ai/sdk';
import { loadConfig } from '../config.js';
import { logger } from '../logger.js';
import { getAnthropic } from './client.js';
import {
  systemPromptFor,
  buildContextBlock,
  buildTutorContextBlock,
} from './prompts.js';
import type { ChatMode } from '../db/repos/chatSettings.repo.js';
import {
  buildTools,
  RECORD_EXPENSE_TOOL,
  CHOOSE_EXPENSE_GROUP_TOOL,
  REMEMBER_TOOL,
  EDIT_MEMORY_TOOL,
  RECALL_MEMORY_TOOL,
  LEARN_EXPENSE_TOOL,
  EDIT_LEXICON_TOOL,
  EDIT_PING_LIST_TOOL,
  SET_RULE_TOOL,
  SCHEDULE_TASK_TOOL,
  MANAGE_TASK_TOOL,
  WATCH_PAGE_TOOL,
  FLIGHT_STATUS_TOOL,
  WATCH_FLIGHT_TOOL,
  DOTA_LOOKUP_TOOL,
  SURF_FORECAST_TOOL,
  ADD_POI_TOOL,
  RESTAURANT_TOOL,
  SPENDING_REPORT_TOOL,
  SUMMARIZE_CHAT_TOOL,
  VIEW_MEDIA_TOOL,
  VIEW_FOOD_PHOTO_TOOL,
  CALENDAR_EVENTS_TOOL,
  SET_TIMEZONE_TOOL,
  LOG_FOOD_TOOL,
  FOOD_REPORT_TOOL,
} from './tools.js';
import {
  RecordExpenseZ,
  RememberZ,
  EditMemoryZ,
  RecallMemoryZ,
  LearnExpenseZ,
  EditLexiconZ,
  EditPingListZ,
  SetRuleZ,
  ScheduleTaskZ,
  ManageTaskZ,
  WatchPageZ,
  FlightStatusZ,
  WatchFlightZ,
  DotaLookupZ,
  SurfForecastZ,
  AddPoiZ,
  RestaurantZ,
  SpendingReportZ,
  SummarizeChatZ,
  ViewMediaZ,
  ViewFoodPhotoZ,
  CalendarEventsZ,
  SetTimezoneZ,
  LogFoodZ,
  FoodReportZ,
  toParsedExpense,
  type RecordExpenseInput,
  type RememberInput,
  type EditMemoryInput,
  type RecallMemoryInput,
  type LearnExpenseInput,
  type EditLexiconInput,
  type EditPingListInput,
  type SetRuleInput,
  type ScheduleTaskInput,
  type ManageTaskInput,
  type WatchPageInput,
  type FlightStatusInput,
  type WatchFlightInput,
  type DotaLookupInput,
  type SurfForecastInput,
  type AddPoiInput,
  type RestaurantInput,
  type SpendingReportInput,
  type SummarizeChatInput,
  type ViewMediaInput,
  type ViewFoodPhotoInput,
  type CalendarEventsInput,
  type SetTimezoneInput,
  type LogFoodInput,
  type FoodReportInput,
} from './schema.js';
import { buildChatVoice, type ChatVoice } from './chatVoice.js';
import type { Turn } from '../db/repos/conversation.repo.js';
import { flightFeedConfigured } from '../flight/feed.js';
import type { FoodToolResult } from '../food/handler.js';
import { claimsCompletedWrite, requestsDiaryWrite, foodReceiptText, type FoodWriteReceipt } from '../food/writeReceipt.js';

export interface AssistantContext {
  /**
   * Chat personality preset. 'secretary' (default) is the usual chill surfer with
   * the full toolset. 'tutor' is the accuracy-first exam-prep tutor: strict
   * prompt, no expense/surf/poi/slang tools (memory, reminders and web search
   * stay), adaptive thinking with a bigger token budget, and replies are never
   * humorized. 'dota' behaves exactly like secretary (full toolset, humorizable
   * replies) but speaks as the schoolkid-turned-Dota-teacher persona. 'assistant'
   * is the calm one — persona removed, steered by the chat's own rules. 'funny'
   * is the jokester without the surfer theme. 'custom' speaks whatever persona
   * `personaPrompt` describes (without one it runs as the calm assistant).
   */
  mode?: ChatMode;
  /** The admin's own persona description for the «custom» preset (chat_settings.persona_prompt). */
  personaPrompt?: string | null;
  /** Only the live dialogue flow supplies this. Tool follow-ups use clean context. */
  chatVoice?: ChatVoice;
  defaultCurrency: string;
  members: { name: string; initials?: string; aliases?: string[] }[];
  senderName: string;
  /** Sender's Telegram @username (no @), for tools that need a handle. */
  senderUsername?: string | null;
  /** Chat IANA timezone, or null if not set yet. */
  timezone: string | null;
  /** Whether a Splid group is connected (gates the record_expense add-on). */
  splidConnected: boolean;
  /** Active reminders/tasks in this chat, shown so the model never recreates one. */
  activeReminders?: { id: number; title: string; when: string }[];
  /** Expose the remember tool (default true; false for scheduled runs). */
  allowRemember?: boolean;
  /** Expose the learn_expense_pattern tool (default true; false for scheduled runs). */
  allowExpenseLearning?: boolean;
  /** Expose the edit_lexicon tool (default true; false for scheduled runs). */
  allowLexiconEdit?: boolean;
  /** Expose the edit_ping_list tool (default true; false for scheduled runs). */
  allowPingEdit?: boolean;
  /** Expose the set_rule tool (default true; false for scheduled runs). */
  allowRules?: boolean;
  /** The chat's standing behaviour rules, injected as orders into the context block. */
  rules?: string[];
  /** Who runs the bot for this chat (display labels), for «кто ты?» answers. */
  botAdmins?: string[];
  /** Forum chats: the known topics + the one this message is in (pre-rendered). */
  forumLine?: string | null;
  /** DM only: the work chats the user can ask about from here (pre-rendered). */
  otherChatsLine?: string | null;
  /** Expose the schedule_task tool (default true; false for scheduled runs). */
  allowReminders?: boolean;
  /** Expose the watch_page tool (default true; false for scheduled runs). */
  allowWatch?: boolean;
  /** Active page watches in this chat, shown so the model never recreates one. */
  activeWatches?: { id: number; title: string; url: string }[];
  /** Expose the watch_flight tool (default true; false for scheduled/inline runs —
   *  same self-spawning/state-write risk as page watches). flight_status has no
   *  flag: it is read-only and rides the config gate alone. */
  allowFlightWatch?: boolean;
  /** Active flight watches in this chat, shown so the model never recreates one. */
  activeFlightWatches?: { id: number; flight: string; date: string | null; title: string }[];
  /** Expose the dota_lookup tool (dota-mode chats only; stays on for scheduled runs). */
  allowDota?: boolean;
  /** Expose the add_poi tool (default true; false for scheduled runs). */
  allowPoi?: boolean;
  allowRestaurants?: boolean;
  /**
   * Expose the summarize_chat tool (recap the chat's raw message log). Read-only
   * like recall_memory, so it stays on for scheduled runs — a recurring «утром
   * перескажи вчерашнее» task needs exactly this. Off when chat logging is off.
   */
  allowSummary?: boolean;
  /**
   * Expose the calendar_events tool. Default true where a calendar is connected;
   * set false for INLINE runs — an inline answer is posted into a chat the bot
   * can't see, and personal calendar events must never leak there.
   */
  allowCalendar?: boolean;
  /** Expose the set_timezone tool (default true; false for scheduled runs and
   *  inline — a one-shot must not change the chat's clock). */
  allowTimezone?: boolean;
  /** Expose the log_food tool (default true; false for scheduled runs and inline —
   *  a one-shot must not write someone's diary). food_report is read-only and
   *  rides ENABLE_FOOD alone. */
  allowFoodLog?: boolean;
  /** A private chat (DM)? Drives the per-kind feature split (core/chatScope.ts):
   *  the Splid line explains expenses live in group chats. Absent = unknown. */
  privateChat?: boolean;
  /** Opt in only for live owner messages with a Telegram group picker. */
  allowExpensePicker?: boolean;
  /** Is the calorie diary available here (private chats only)? Default true;
   *  false removes both diary tools and adds a «diary is in the DM» hint. */
  foodAvailable?: boolean;
  /** The sender's calorie diary for today, pre-rendered (null/absent = nothing to show). */
  foodLine?: string | null;
  /** Whether this chat has a connected calendar (gates the tool, like splidConnected). */
  calendarConnected?: boolean;
  /** Pre-rendered upcoming-event lines for the context block (chat-local time). */
  calendarLines?: string[];
  /** Saved places in this chat, shown so the model can recall them and not duplicate. */
  places?: { name: string; category: string }[];
  /** Top shared facts about the group (human-like weighted memory). */
  memoryChat?: { content: string }[];
  /** Per-person facts: the current sender first, then other recently-active participants. */
  memoryUsers?: { subject: string; items: { content: string }[] }[];
  /** Voice/style directives for this chat (how to talk here), kept apart from facts. */
  memoryPersona?: { content: string }[];
  /** Profile cards: the maintained portrait of the chat ('' subject) and its people. */
  profiles?: { subject: string; content: string }[];
  /** Total facts stored for this chat, so the context can point at the deeper tier. */
  memoryTotal?: number;
  /** Conversation-journal lines (episodic memory), oldest first, pre-rendered. */
  episodes?: string[];
  /** Total stored episodes, so the block can point at the searchable older ones. */
  episodeTotal?: number;
  /** Topic index for the depth hint: what the deep tier has material about. */
  memoryTopics?: string[];
  /**
   * EXPENSE-ONLY run: the silent auto-expense scan (a group message that was NOT
   * addressed to the bot but looks like a spend). Such a turn can only end in a
   * recorded expense or in silence — any text it produces is discarded by the
   * caller. So it is stripped down to exactly that job: `record_expense` is the ONLY
   * tool, and the context block carries no memory (nor reminders/watches/places).
   *
   * Memory is not just dead weight here, it MISFIRES: a remembered «я — Швед» led
   * the model to name the payer from memory instead of from the sender («Швед купил
   * круассан», with the sender being Андрей Шведов) and to reason about the identity
   * out loud. An unaddressed scan also must not WRITE anything — with the toolset cut
   * it can no longer quietly `remember`, `set_rule` or `schedule_task` on a message
   * nobody sent to the bot.
   */
  expenseOnly?: boolean;
  /**
   * MEMORY-FREE turn: an ADDRESSED message that is shaped like a spend (see
   * `isExpenseShaped` in bot/triggers.ts). Unlike the expense-only scan it keeps
   * the full toolset — the turn may still turn out to be a reminder or a question —
   * but the context block carries no memory, profile cards or journal, and the
   * tools that reach them on demand (recall_memory, summarize_chat) are off. An
   * expense's title, amount and people must come from THIS message alone; a
   * remembered or journaled past expense is neither an existing record nor a name
   * source. Implied by `expenseOnly`.
   */
  memoryFree?: boolean;
  history: Turn[];
  /** Plain text message, or image content blocks for a receipt photo. */
  userContent: string | Anthropic.ContentBlockParam[];
}

export interface AssistantHandlers {
  /** Persist a remembered note (optionally superseding contradicted facts); confirm. */
  remember: (input: RememberInput) => string;
  /** Fix an existing remembered fact in place; return a short confirmation. */
  editMemory: (input: EditMemoryInput) => string;
  /** Search the full memory store; return the matching facts as text for the model. */
  recallMemory: (input: RecallMemoryInput) => string;
  /** Add trigger words to the chat's expense dictionary; return a confirmation. */
  learnExpense: (input: LearnExpenseInput) => string;
  /** Change the meaning of a learned slang word; return a short confirmation. */
  editLexicon: (input: EditLexiconInput) => string;
  /** Add/remove people on a /ping roll-call roster; return a short confirmation. */
  editPingList: (input: EditPingListInput) => string;
  /** Add/remove a standing behaviour rule for the chat; return a short confirmation. */
  setRule: (input: SetRuleInput) => string;
  /** Create a reminder / recurring task; return a short human confirmation. */
  scheduleTask: (input: ScheduleTaskInput) => string;
  /** Move or cancel an existing reminder / task; return a short human confirmation. */
  manageTask: (input: ManageTaskInput) => string;
  /** Arm a page watch (poll a URL for an event); return a short confirmation. */
  watchPage: (input: WatchPageInput) => string;
  /** Check a flight's live status; return a ready text card for the model to relay. */
  flightStatus: (input: FlightStatusInput) => Promise<string>;
  /** Arm a flight watch (poll until cancelled/rescheduled/landed); return a confirmation. */
  watchFlight: (input: WatchFlightInput) => string;
  /** Read current-patch Dota data out of the local base; return ready text cards. */
  dotaLookup: (input: DotaLookupInput) => string;
  /** Fetch a wave forecast for the given spots; return a compact data summary. */
  surfForecast: (input: SurfForecastInput) => Promise<string>;
  /** Save a point of interest; return a short human confirmation. */
  addPoi: (input: AddPoiInput) => string;
  /** Build a spending/balances report; return the ready-to-send (humorized) text. */
  spendingReport: (input: SpendingReportInput) => Promise<string>;
  /**
   * Read back the chat's message log; return the transcript (or, for a big window,
   * cheap-model notes plus a verbatim tail) for the model to recap.
   */
  summarizeChat: (input: SummarizeChatInput) => Promise<string>;
  /**
   * Open one logged picture by its «[медиа #N]» ref; returns text and/or an image
   * block. Optional: only the live chat flow (which has a bot Api to download
   * with) provides it, and the tool is exposed only when it's present.
   */
  viewMedia?: (input: ViewMediaInput) => Promise<string | Anthropic.ToolResultBlockParam['content']>;
  /** Read the chat's cached calendar window; return the events as ready text. */
  calendarEvents: (input: CalendarEventsInput) => string;
  /** Set the chat's timezone («я во Вьетнаме»); return a short confirmation. */
  setTimezone: (input: SetTimezoneInput) => string;
  /** Calorie diary write (add / remove / set_goal): model text + the day table card. */
  logFood: (input: LogFoodInput) => FoodToolResult;
  viewFoodPhoto?: (input: ViewFoodPhotoInput) => Promise<Anthropic.ToolResultBlockParam['content']>;
  /** Calorie diary read-back (a day in full or a period): model text + the table card. */
  foodReport: (input: FoodReportInput) => FoodToolResult;
}

export type AssistantResult =
  | { kind: 'expensePicker' }
  | { kind: 'restaurant'; request: RestaurantInput }
  // One turn can yield SEVERAL expenses: a receipt that splits into groups
  // ("всё моё кроме доширака — он Ивану; палки на всех кроме Иры") is decomposed
  // into one expense per group, each previewed/confirmed on its own. `preamble`
  // is the model's short plain-text explanation of the breakdown, shown once
  // above the previews (null when it didn't explain — e.g. a single expense).
  | { kind: 'expense'; inputs: RecordExpenseInput[]; preamble: string | null }
  // `scheduled` marks a turn that created/handled a reminder, so the caller can
  // keep it out of conversation history (a lingering request would re-fire).
  // `humorizable` is true only for a plain-chat answer (no tool was used), so
  // the caller may run the optional tone-only humorizer over it without risking
  // factual answers (expenses, surf, web search, reminders).
  // `toned` marks text whose PRODUCER already ran a tone pass over it (the
  // spending digest humorizes/slangs itself, because the figures must ship
  // verbatim and it owns that call). The caller must not tone it a second time.
  | {
      kind: 'text';
      text: string;
      scheduled?: boolean;
      humorizable?: boolean;
      toned?: boolean;
      // A ready, deterministic markdown TABLE (the calorie diary) the caller
      // appends under `text` verbatim — after any tone pass, so no rewrite and
      // no model re-typing can touch its figures. Last diary call of the turn wins.
      card?: string;
      // The diary asks which DAY TYPE this is (chat-local date): the caller
      // attaches the type buttons to the reply that carries the card.
      dayTypePick?: string;
    };

const MAX_ITERATIONS = 6;

/**
 * Turn stored conversation history into a valid Anthropic `messages` prefix.
 *
 * The API is strict: the first message must be `user`, and roles must strictly
 * alternate — two messages with the same role in a row is a hard error. Stored
 * history is NOT guaranteed to satisfy that: a sliding-window/age cut can drop a
 * user turn while keeping its assistant reply (leading assistant), and lone
 * assistant posts with no preceding user turn — a fired scheduled/recurring task
 * that the chat then replies to — can sit back-to-back (two assistants in a row).
 *
 * So we normalise instead of trusting the rows: skip any leading assistant turns,
 * and merge consecutive same-role turns into one message. Exported for testing.
 *
 * User turns are prefixed with their author's name ("Name: message") so the model
 * can tell speakers apart in a group — without it the history is a flat run of
 * "user" messages and the bot mixes people up (answers as if A said B's line).
 */
export function historyToMessages(history: Turn[]): Anthropic.MessageParam[] {
  const messages: Anthropic.MessageParam[] = [];
  for (const turn of history) {
    // The conversation must open on the user; drop assistant turns until one lands.
    if (messages.length === 0 && turn.role !== 'user') continue;
    const rendered =
      turn.role === 'user' && turn.senderName
        ? `${turn.senderName}: ${turn.content}`
        : turn.content;
    const last = messages[messages.length - 1];
    if (last && last.role === turn.role) {
      // Two same-role turns in a row (e.g. two scheduled posts, or two people
      // speaking before we replied) — fold into the first so alternation holds.
      // Each turn keeps its own "Name:" prefix so the authors stay distinct.
      last.content = `${last.content as string}\n${rendered}`;
    } else {
      messages.push({ role: turn.role, content: rendered });
    }
  }
  return messages;
}

export async function runAssistant(
  ctx: AssistantContext,
  handlers: AssistantHandlers,
): Promise<AssistantResult> {
  return runTurn(ctx, handlers);
}

/** Parse a DM request against the selected roster without either chat's history or tools. */
export async function parseExpenseOnly(
  ctx: Pick<AssistantContext, 'defaultCurrency' | 'members' | 'senderName' | 'timezone' | 'userContent'>,
): Promise<RecordExpenseInput[]> {
  // Pick fields explicitly. A caller may have a wider context with rules, a persona or history.
  const { defaultCurrency, members, senderName, timezone, userContent } = ctx;
  const result = await runTurn({
    defaultCurrency, members, senderName, timezone, userContent,
    splidConnected: true,
    expenseOnly: true,
    history: [],
  }, null);
  return result.kind === 'expense' ? result.inputs : [];
}

async function runTurn(
  ctx: AssistantContext,
  handlers: AssistantHandlers | null,
): Promise<AssistantResult> {
  const cfg = loadConfig();
  const anthropic = getAnthropic();
  const tutor = ctx.mode === 'tutor';
  // An expense-only scan (an unaddressed message that merely looks like a spend) is
  // cut to the single tool it may use: it can only record an expense or stay silent,
  // and anything else it called would either be discarded or — for remember /
  // set_rule / schedule_task — silently write on a message nobody sent to the bot.
  // Guarded on splidConnected so the cut can never produce an empty tool list
  // (without a Splid group record_expense isn't exposed either — such a chat runs as usual).
  const expenseOnly = ctx.expenseOnly === true && ctx.splidConnected && !tutor;
  // Memory-free is the wider cut (see the field docs): every expense-only scan is
  // memory-free, and so is an addressed turn the caller flagged as spend-shaped.
  const memoryFree = expenseOnly || ctx.memoryFree === true;
  const enableRestaurants = !expenseOnly && !tutor && ctx.privateChat === false && ctx.allowRestaurants === true;
  const enableExpensePicker = !tutor && !ctx.splidConnected && ctx.privateChat === true &&
    ctx.allowExpensePicker === true;

  // Tutor mode keeps only what a study chat needs: memory (exam dates, weak
  // topics), reminders (study schedule) and web search. Everything money/surf/
  // slang-flavoured is off so the model can't wander back into secretary land.
  const tools = buildTools({
    enableWebSearch: !expenseOnly && cfg.ENABLE_WEB_SEARCH,
    enableExpense: !tutor && ctx.splidConnected,
    enableExpensePicker,
    enableRemember: !expenseOnly && ctx.allowRemember !== false,
    enableMemoryEdit: !expenseOnly && ctx.allowRemember !== false,
    // Recall is READ-ONLY, so unlike remember/edit it stays on everywhere memory is:
    // scheduled runs and tutor chats need to look things up just as much. (An
    // expense-only scan is the one place it's off — that turn has no memory at all.)
    enableRecall: !memoryFree && cfg.ENABLE_MEMORY,
    enableExpenseLearning: !expenseOnly && !tutor && ctx.allowExpenseLearning !== false,
    enableLexiconEdit: !expenseOnly && !tutor && ctx.allowLexiconEdit !== false,
    enablePingEdit: !expenseOnly && !tutor && ctx.allowPingEdit !== false,
    // Rules steer behaviour in EVERY mode (a study chat sets them too), and are
    // off only for scheduled runs — a firing task must not rewrite the chat's rules.
    enableRules: !expenseOnly && ctx.allowRules !== false,
    enableReminders: !expenseOnly && ctx.allowReminders !== false,
    enableWatch: !expenseOnly && !tutor && cfg.ENABLE_WATCH && ctx.allowWatch !== false,
    // Flight tools appear only where the feed is configured (a key is set), so
    // unconfigured deployments keep their cached tool prefix untouched. The
    // status check is read-only and stays on for scheduled/inline runs; arming
    // a watch writes state, so it follows the page-watch flag discipline.
    enableFlightStatus: !expenseOnly && !tutor && flightFeedConfigured(cfg),
    enableFlightWatch:
      !expenseOnly &&
      !tutor &&
      flightFeedConfigured(cfg) &&
      ctx.allowFlightWatch !== false,
    // Dota reference data is only ever relevant in a dota chat, and keeping it
    // out of the default tool list leaves every other chat's cached prefix alone.
    enableDota:
      !expenseOnly && ctx.mode === 'dota' && cfg.ENABLE_DOTA && ctx.allowDota !== false,
    enableSurf: !expenseOnly && !tutor && cfg.ENABLE_SURF,
    enablePoi: !expenseOnly && !tutor && ctx.allowPoi !== false,
    enableRestaurants,
    enableSpending: !expenseOnly && !tutor && ctx.splidConnected,
    // Recapping the log is read-only, so (like recall_memory) it survives scheduled
    // runs; a tutor room has no chatter to recap, and without the log there is
    // nothing to read.
    enableSummary:
      !memoryFree && !tutor && cfg.ENABLE_CHAT_LOG && ctx.allowSummary !== false,
    enableMediaView: !!handlers?.viewMedia,
    // Calendar reads are gated on a calendar actually being connected (like
    // record_expense on splidConnected), so unconnected chats keep their cached
    // tool prefix. Read-only, hence live for scheduled runs; off for inline
    // (allowCalendar: false there — see the ToolOptions doc).
    enableCalendar:
      !expenseOnly &&
      !tutor &&
      cfg.ENABLE_CALENDAR &&
      ctx.calendarConnected === true &&
      ctx.allowCalendar !== false,
    // «я во Вьетнаме» must work in every mode — the chat clock drives reminders
    // and digests everywhere. Off only where state writes are off.
    enableTimezone: !expenseOnly && ctx.allowTimezone !== false,
    // The calorie diary: every non-tutor mode (a study room isn't a food log),
    // never on the expense-only scan. Logging writes state, so it follows the
    // scheduled/inline discipline; the report only reads, so it stays live for a
    // recurring «вечером присылай итог по калориям».
    enableFoodLog:
      !expenseOnly && !tutor && cfg.ENABLE_FOOD && ctx.foodAvailable !== false && ctx.allowFoodLog !== false,
    enableFoodPhoto: !expenseOnly && !tutor && cfg.ENABLE_FOOD && ctx.foodAvailable !== false && !!handlers?.viewFoodPhoto,
    enableFoodReport: !expenseOnly && !tutor && cfg.ENABLE_FOOD && ctx.foodAvailable !== false,
  });

  const contextBlock = tutor
    ? buildTutorContextBlock({
        senderName: ctx.senderName,
        timezone: ctx.timezone,
        activeReminders: ctx.activeReminders ?? [],
        memoryChat: ctx.memoryChat ?? [],
        memoryUsers: ctx.memoryUsers ?? [],
        memoryTotal: ctx.memoryTotal ?? 0,
        episodes: ctx.episodes ?? [],
        episodeTotal: ctx.episodeTotal ?? 0,
        memoryTopics: ctx.memoryTopics ?? [],
        rules: ctx.rules ?? [],
      })
    : buildContextBlock({
        defaultCurrency: ctx.defaultCurrency,
        members: ctx.members,
        senderName: ctx.senderName,
        senderUsername: ctx.senderUsername ?? null,
        timezone: ctx.timezone,
        splidConnected: ctx.splidConnected,
        activeReminders: ctx.activeReminders ?? [],
        activeWatches: ctx.activeWatches ?? [],
        activeFlightWatches: ctx.activeFlightWatches ?? [],
        places: ctx.places ?? [],
        calendarConnected: ctx.calendarConnected ?? false,
        calendarLines: ctx.calendarLines ?? [],
        memoryChat: memoryFree ? [] : (ctx.memoryChat ?? []),
        memoryUsers: memoryFree ? [] : (ctx.memoryUsers ?? []),
        memoryPersona: memoryFree ? [] : (ctx.memoryPersona ?? []),
        // Profile cards are memory too — same memory-free rule (and the same
        // misfire risk: a card names people, and the payer must come from the
        // message, never from a portrait).
        profiles: memoryFree ? [] : (ctx.profiles ?? []),
        // Total held, so the block can tell the model how much memory it does NOT
        // see and that recall_memory reaches the rest (the hint is skipped when
        // nothing is hidden, and on an expense-only scan there is no memory at all).
        memoryTotal: memoryFree ? 0 : (ctx.memoryTotal ?? 0),
        // The journal is conversation-only context, so the expense-only scan
        // drops it for the same reason it drops memory (and the section renders
        // after the expense-only early return anyway).
        episodes: memoryFree ? [] : (ctx.episodes ?? []),
        episodeTotal: memoryFree ? 0 : (ctx.episodeTotal ?? 0),
        memoryTopics: memoryFree ? [] : (ctx.memoryTopics ?? []),
        rules: ctx.rules ?? [],
        botAdmins: ctx.botAdmins ?? [],
        forumLine: ctx.forumLine ?? null,
        otherChatsLine: ctx.otherChatsLine ?? null,
        // The diary lists dish names — on a spend-shaped turn they'd be one more
        // title source besides the message, so it goes with memory there.
        foodLine:
          cfg.ENABLE_FOOD && !memoryFree && ctx.foodAvailable !== false ? (ctx.foodLine ?? null) : null,
        // The feature split, stated to the model so it redirects instead of
        // improvising: in a group the diary lives in the DM; in a DM shared
        // expenses live in the group chat.
        foodElsewhere: cfg.ENABLE_FOOD && !tutor && ctx.foodAvailable === false,
        privateChat: ctx.privateChat === true,
        expensePicker: enableExpensePicker,
        expenseOnly,
      });

  let scheduled = false;
  // Tracks whether any tool ran this turn. A plain-chat answer (no tools) is the
  // only thing safe to hand to the tone-only humorizer downstream.
  let usedTool = false;
  // The diary table to show under the reply (see AssistantResult.card).
  let card: string | undefined;
  let dayTypePick: string | undefined;
  const foodWrites: FoodWriteReceipt[] = [];
  // Validation happens before the handler: no write took place, so a corrected
  // call can recover without carrying a stale failure into the final receipt.
  let foodValidationFailure: FoodWriteReceipt | undefined;
  const foodReceipts = () => foodValidationFailure
    ? [...foodWrites, foodValidationFailure] : foodWrites;
  const maxFoodRetries = 2;
  let foodRetries = 0;
  let iterationLimit = MAX_ITERATIONS;
  const missingFoodWrite = () => {
    logger.error({ foodRetries }, 'diary confirmation without log_food');
    return { kind: 'text' as const, text: `Дневник не изменён. Модель подтвердила запись, но не вызвала log_food. Автоматических повторов: ${foodRetries}.`, humorizable: false, toned: true };
  };
  let otherWriteAttempted = false;
  const foodLoggingEnabled = tools.some((t) => t.name === LOG_FOOD_TOOL);
  const currentText = typeof ctx.userContent === 'string' ? ctx.userContent
    : ctx.userContent.filter((b): b is Anthropic.TextBlockParam => b.type === 'text').map((b) => b.text).join('\n');
  const retryFoodWrite = requestsDiaryWrite(currentText,
    Array.isArray(ctx.userContent) && ctx.userContent.some((b) => b.type === 'image'));

  // Normalise stored history into a valid alternating prefix (first turn user, no
  // two same-role turns in a row) before appending the current user message —
  // otherwise a window cut or a lone scheduled-task post would make the API reject
  // the whole request. The current turn below is always `user`, and normalised
  // history always ends on `assistant` (or is empty), so the append stays alternating.
  const messages: Anthropic.MessageParam[] = historyToMessages(ctx.history);

  // Label the current message with its sender the same way history turns are
  // labelled ("Name: message"), so the model attributes it to the right person and
  // never confuses the current speaker with someone named in the conversation.
  const currentContent: Anthropic.ContentBlockParam[] = [
    { type: 'text', text: contextBlock },
  ];
  if (typeof ctx.userContent === 'string') {
    currentContent.push({ type: 'text', text: `${ctx.senderName}: ${ctx.userContent}` });
  } else {
    currentContent.push({ type: 'text', text: `${ctx.senderName}:` });
    currentContent.push(...ctx.userContent);
  }
  // Keep the canonical conversation clean. The first request alone gets the
  // optional glossary; tool continuations, retries and stored turns never get it.
  const system = systemPromptFor(ctx.mode ?? 'secretary', ctx.personaPrompt);
  const voice = buildChatVoice(tutor || memoryFree ? undefined : ctx.chatVoice);
  const firstMessages: Anthropic.MessageParam[] | undefined = voice.vocabulary
    ? [...messages, {
        role: 'user',
        content: [{ type: 'text', text: contextBlock + '\n\n' + voice.vocabulary }, ...currentContent.slice(1)],
      }]
    : undefined;
  messages.push({ role: 'user', content: currentContent });

  for (let i = 0; i < iterationLimit; i++) {
    const res = await anthropic.messages.create({
      model: cfg.ANTHROPIC_MODEL,
      // Thinking spends from this same budget, so it has to leave room for the
      // reasoning AND the answer / tool-call JSON — a 2048 cap with thinking on
      // would truncate. 16k stays under the SDK's non-streaming timeout limit.
      max_tokens: 16_000,
      // Adaptive thinking on EVERY turn, every mode: the model decides how much
      // to reason (a «привет» costs little, a receipt split or a bug recap more).
      // Chosen deliberately for answer quality; costs are watched via the
      // `assistant usage` log line below. Valid on every current model (Sonnet
      // 5.5 / Opus 5.5 reject `disabled`, adaptive is accepted everywhere).
      thinking: { type: 'adaptive' },
      // Thinking depth: ANTHROPIC_EFFORT, else the model's default.
      ...(cfg.ANTHROPIC_EFFORT ? { output_config: { effort: cfg.ANTHROPIC_EFFORT } } : {}),
      // Cache the stable prefix (tools render before system, so one breakpoint on
      // the system block caches both tool schemas + system prompt). Re-reads cost
      // ~0.1x: this is the main lever against per-call token cost. Tutor chats
      // form their own (also static) cache prefix.
      system: [
        {
          type: 'text',
          // The suffix varies only with the chat's style switches, never its glossary.
          text: i === 0 ? system + voice.suffix : system,
          cache_control: { type: 'ephemeral' },
        },
      ],
      tools,
      messages: i === 0 && firstMessages ? firstMessages : messages,
    });

    // INFO, not debug: with thinking on, per-turn spend is the number to watch
    // (output includes the thinking tokens).
    logger.info(
      {
        // On LLM_PROVIDER=openai/deepseek the client is a translator (see
        // client.ts) and the turn ran on that vendor's dialogue model instead.
        provider: cfg.LLM_PROVIDER,
        model:
          cfg.LLM_PROVIDER === 'openai'
            ? cfg.OPENAI_ASSISTANT_MODEL
            : cfg.LLM_PROVIDER === 'deepseek'
              ? cfg.DEEPSEEK_ASSISTANT_MODEL
              : cfg.ANTHROPIC_MODEL,
        iteration: i,
        input: res.usage.input_tokens,
        output: res.usage.output_tokens,
        cacheRead: res.usage.cache_read_input_tokens,
        cacheWrite: res.usage.cache_creation_input_tokens,
      },
      'assistant usage',
    );

    // A DM can only ask for a picker. Even a stray record_expense call has
    // no authority over the draft. Ignore model arguments and sibling tools.
    if (enableExpensePicker && res.content.some(b => b.type === 'tool_use' &&
      (b.name === CHOOSE_EXPENSE_GROUP_TOOL || b.name === RECORD_EXPENSE_TOOL))) {
      return { kind: 'expensePicker' };
    }

    // record_expense short-circuits: it's a side-effecting action gated by a
    // human confirmation, so we stop and let the bot render a preview. The model
    // may emit SEVERAL record_expense calls in one turn (a receipt split into
    // per-group expenses) — collect them all, plus any text block it wrote
    // alongside to explain the breakdown.
    const recordBlocks = res.content.filter(
      (b): b is Anthropic.ToolUseBlock =>
        b.type === 'tool_use' && b.name === RECORD_EXPENSE_TOOL,
    );
    if (recordBlocks.length > 0) {
      const inputs: RecordExpenseInput[] = [];
      for (const block of recordBlocks) {
        const parsed = RecordExpenseZ.safeParse(block.input);
        if (parsed.success) inputs.push(parsed.data);
        else logger.warn({ err: parsed.error }, 'record_expense input failed validation');
      }
      // A malformed item in a private list must not silently disappear.
      if (inputs.length === 0 || (!handlers && inputs.length !== recordBlocks.length)) {
        return {
          kind: 'text',
          text: 'Не смог разобрать трату — попробуй сформулировать иначе (сумма, на кого делим).',
        };
      }
      const preamble = res.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('')
        .trim();
      return { kind: 'expense', inputs, preamble: preamble || null };
    }

    // The isolated parser ends here even if the model requested an unadvertised tool.
    if (!handlers) return { kind: 'text', text: '' };

    // Let Telegram render the poll or exact ranking directly. The model
    // cannot supply chat/user ids, votes, or a request to close a survey.
    const restaurant = enableRestaurants && res.content.find(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use' && b.name === RESTAURANT_TOOL,
    );
    if (restaurant) {
      const parsed = RestaurantZ.safeParse(restaurant.input);
      if (parsed.success) return { kind: 'restaurant', request: parsed.data };
      return { kind: 'text', text: 'Укажи название после /restaurant или открой рейтинг через /restaurants.', toned: true };
    }

    // spending_report short-circuits too: the handler returns ready, exact,
    // already-humorized text (figures must reach the user verbatim, so we don't
    // feed it back for the model to re-phrase). humorizable=false keeps the
    // downstream humorizer off — the handler already ran it.
    const spendingBlock = res.content.find(
      (b): b is Anthropic.ToolUseBlock =>
        b.type === 'tool_use' && b.name === SPENDING_REPORT_TOOL,
    );
    if (spendingBlock) {
      const parsed = SpendingReportZ.safeParse(spendingBlock.input);
      if (!parsed.success) {
        logger.warn({ err: parsed.error }, 'spending_report input failed validation');
        return {
          kind: 'text',
          text: 'Не понял период для отчёта — уточни, за какие дни.',
        };
      }
      const text = await handlers.spendingReport(parsed.data);
      return { kind: 'text', text, humorizable: false, toned: true };
    }

    if (res.stop_reason === 'tool_use') {
      usedTool = true;
      messages.push({ role: 'assistant', content: res.content });
      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      for (const block of res.content) {
        if (block.type !== 'tool_use') continue;
        if ([REMEMBER_TOOL, EDIT_MEMORY_TOOL, LEARN_EXPENSE_TOOL, EDIT_LEXICON_TOOL,
          SET_RULE_TOOL, EDIT_PING_LIST_TOOL, SCHEDULE_TASK_TOOL, MANAGE_TASK_TOOL,
          WATCH_PAGE_TOOL, WATCH_FLIGHT_TOOL, SET_TIMEZONE_TOOL, ADD_POI_TOOL].includes(block.name)) {
          otherWriteAttempted = true;
        }
        if (block.name === REMEMBER_TOOL) {
          const parsed = RememberZ.safeParse(block.input);
          const confirmation = parsed.success
            ? handlers.remember(parsed.data)
            : 'Could not parse the note.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === RECALL_MEMORY_TOOL) {
          const parsed = RecallMemoryZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'recall_memory input failed validation');
          }
          const found = parsed.success
            ? handlers.recallMemory(parsed.data)
            : 'Could not parse the memory query.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: found,
            is_error: !parsed.success,
          });
        } else if (block.name === EDIT_MEMORY_TOOL) {
          const parsed = EditMemoryZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'edit_memory input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.editMemory(parsed.data)
            : 'Could not parse the memory edit.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === LEARN_EXPENSE_TOOL) {
          const parsed = LearnExpenseZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'learn_expense_pattern input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.learnExpense(parsed.data)
            : 'Could not parse the expense keywords.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === EDIT_LEXICON_TOOL) {
          const parsed = EditLexiconZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'edit_lexicon input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.editLexicon(parsed.data)
            : 'Could not parse the slang edit.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === SET_RULE_TOOL) {
          const parsed = SetRuleZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'set_rule input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.setRule(parsed.data)
            : 'Could not parse the rule.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === EDIT_PING_LIST_TOOL) {
          const parsed = EditPingListZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'edit_ping_list input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.editPingList(parsed.data)
            : 'Could not parse the ping-list edit.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === SCHEDULE_TASK_TOOL) {
          scheduled = true;
          const parsed = ScheduleTaskZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'schedule_task input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.scheduleTask(parsed.data)
            : 'Could not parse the task.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === MANAGE_TASK_TOOL) {
          // Same history discipline as schedule_task: a lingering «перенеси на
          // час» would re-fire on the next turn if the turn stayed in history.
          scheduled = true;
          const parsed = ManageTaskZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'manage_task input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.manageTask(parsed.data)
            : 'Could not parse the task change.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === WATCH_PAGE_TOOL) {
          const parsed = WatchPageZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'watch_page input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.watchPage(parsed.data)
            : 'Could not parse the page watch.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === FLIGHT_STATUS_TOOL) {
          const parsed = FlightStatusZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'flight_status input failed validation');
          }
          const card = parsed.success
            ? await handlers.flightStatus(parsed.data)
            : 'Could not parse the flight query.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: card,
            is_error: !parsed.success,
          });
        } else if (block.name === WATCH_FLIGHT_TOOL) {
          const parsed = WatchFlightZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'watch_flight input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.watchFlight(parsed.data)
            : 'Could not parse the flight watch.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === DOTA_LOOKUP_TOOL) {
          const parsed = DotaLookupZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'dota_lookup input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.dotaLookup(parsed.data)
            : 'Could not parse the dota lookup.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === SURF_FORECAST_TOOL) {
          const parsed = SurfForecastZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'surf_forecast input failed validation');
          }
          const confirmation = parsed.success
            ? await handlers.surfForecast(parsed.data)
            : 'Could not parse the forecast request.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === SUMMARIZE_CHAT_TOOL) {
          const parsed = SummarizeChatZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'summarize_chat input failed validation');
          }
          // Deliberately NOT a short-circuit like spending_report: the transcript
          // goes back to the model, which writes the recap in the chat's voice and
          // can then answer follow-ups about it from the same window.
          const transcript = parsed.success
            ? await handlers.summarizeChat(parsed.data)
            : 'Could not parse the summary request.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: transcript,
            is_error: !parsed.success,
          });
        } else if (block.name === VIEW_MEDIA_TOOL) {
          const parsed = ViewMediaZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'view_media input failed validation');
          }
          const content =
            parsed.success && handlers.viewMedia
              ? await handlers.viewMedia(parsed.data)
              : 'Could not parse the media ref.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content,
            is_error: !parsed.success,
          });
        } else if (block.name === SET_TIMEZONE_TOOL) {
          const parsed = SetTimezoneZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'set_timezone input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.setTimezone(parsed.data)
            : 'Could not parse the timezone.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else if (block.name === CALENDAR_EVENTS_TOOL) {
          const parsed = CalendarEventsZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'calendar_events input failed validation');
          }
          const found = parsed.success
            ? handlers.calendarEvents(parsed.data)
            : 'Could not parse the calendar query.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: found,
            is_error: !parsed.success,
          });
        } else if (block.name === VIEW_FOOD_PHOTO_TOOL) {
          const parsed = ViewFoodPhotoZ.safeParse(block.input);
          const content = parsed.success && handlers.viewFoodPhoto
            ? await handlers.viewFoodPhoto(parsed.data)
            : 'Не удалось открыть фото записи: неверный id или инструмент недоступен.';
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, content,
            is_error: !parsed.success || !handlers.viewFoodPhoto });
        } else if (block.name === LOG_FOOD_TOOL) {
          const parsed = LogFoodZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'log_food input failed validation');
            const issues = parsed.error.issues.map((issue) =>
              `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
            foodValidationFailure = {
              status: 'failed',
              message: `Не записал в дневник: не удалось разобрать аргументы log_food. ${issues}`,
            };
            toolResults.push({
              type: 'tool_result', tool_use_id: block.id, is_error: true,
              content: `Дневник не изменён: log_food отклонён до записи. Ошибки аргументов: ${issues}. Исправь аргументы и повтори вызов log_food в этом ходе; для неиспользуемых полей передай null.`,
            });
            continue;
          }
          foodValidationFailure = undefined;
          let out: FoodToolResult | null = null;
          try {
            out = handlers.logFood(parsed.data);
          } catch (err) {
            logger.error({ err }, 'food write failed');
          }
          const receipt = out?.write ?? {
            status: 'failed' as const,
            message: 'Не удалось подтвердить сохранение в дневнике. Проверь дневник перед повторной записью.',
          };
          foodWrites.push(receipt);
          if (out?.card) card = out.card;
          if (out?.dayTypePick) dayTypePick = out.dayTypePick;
          const confirmation = out ? out.text : 'Could not parse the food entry.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success || receipt.status === 'failed',
          });
        } else if (block.name === FOOD_REPORT_TOOL) {
          const parsed = FoodReportZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'food_report input failed validation');
          }
          const out = parsed.success ? handlers.foodReport(parsed.data) : null;
          if (out?.card) card = out.card;
          const report = out ? out.text : 'Could not parse the food report period.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: report,
            is_error: !parsed.success,
          });
        } else if (block.name === ADD_POI_TOOL) {
          const parsed = AddPoiZ.safeParse(block.input);
          if (!parsed.success) {
            logger.warn({ err: parsed.error }, 'add_poi input failed validation');
          }
          const confirmation = parsed.success
            ? handlers.addPoi(parsed.data)
            : 'Could not parse the place.';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: confirmation,
            is_error: !parsed.success,
          });
        } else {
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: 'Not handled.',
            is_error: true,
          });
        }
      }
      if (toolResults.length === 0) break;
      messages.push({ role: 'user', content: toolResults });
      continue;
    }

    if (res.stop_reason === 'pause_turn') {
      // Server-side tool (web_search) hit the loop limit — resume. This is a
      // tool answer, so it must not be humorized.
      usedTool = true;
      messages.push({ role: 'assistant', content: res.content });
      continue;
    }

    const receipts = foodReceipts();
    const text = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();
    if (foodLoggingEnabled && foodWrites.length === 0 && !otherWriteAttempted && claimsCompletedWrite(text)) {
      if (retryFoodWrite && foodRetries < maxFoodRetries) {
        foodRetries++;
        iterationLimit = Math.max(iterationLimit, i + 2);
        logger.warn('blocked confirmation without a diary write; retrying');
        messages.push({ role: 'assistant', content: res.content });
        messages.push({ role: 'user', content: [{ type: 'text', text:
          '[Проверка выполнения] Ты подтвердил запись/исправление, но в этом ходе нет успешного log_food. Дневник не изменён. Проверь исходное сообщение. Выполняй log_food только если пользователь просил внести еду или исправить дневник (update для правки). Для вопроса или постороннего поручения ответь по существу. Учти ошибки аргументов предыдущих вызовов. Если нужно перечитать фото, вызови view_food_photo. Иначе объясни, что не выполнено, и уточни недостающие данные. Не повторяй подтверждение без результата инструмента.' }] });
        continue;
      }
      if (!foodValidationFailure) return missingFoodWrite();
    }
    // Tutor answers are never humorizable: precision is the whole point of the
    // mode, so the OpenAI tone pass must not touch them (this also covers the
    // scheduler path, which trusts this flag).
    return {
      kind: 'text',
      // With a card attached an empty reply is fine — the table says it all.
      text: receipts.length ? foodReceiptText(receipts) : (text || (card ? '' : '…')),
      scheduled,
      humorizable: !usedTool && !tutor,
      ...(receipts.length ? { toned: true } : {}),
      ...(card ? { card } : {}),
      ...(dayTypePick && card ? { dayTypePick } : {}),
    };
  }

  if (foodRetries && !foodReceipts().length) return missingFoodWrite();
  return {
    kind: 'text',
    text: foodReceipts().length ? foodReceiptText(foodReceipts()) : 'Что-то пошло не так, попробуй ещё раз.',
    scheduled,
    ...(foodReceipts().length ? { humorizable: false, toned: true } : {}),
    ...(card ? { card } : {}),
  };
}
