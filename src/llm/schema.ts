import { z } from 'zod';
import type { ParsedExpense } from '../core/types.js';
import { majorToMinor } from '../util/money.js';

// Zod schema used to validate the `record_expense` tool input the model emits.
// Amounts are in the currency's NATURAL (major) units, exactly as said — the code
// converts to minor units (knowing which currencies have no sub-unit), so the
// model never has to guess the decimal scale (and can't ×100 a currency like IDR).
export const ParsedSplitZ = z.object({
  memberHint: z.string(),
  amount: z.number().nonnegative().nullable(),
  share: z.number().nullable(),
});

export const RecordExpenseZ = z.object({
  title: z.string().min(1),
  amount: z.number().nonnegative(),
  currency: z.string().min(3).max(3),
  payerHints: z.array(z.string()),
  profiteerHints: z.array(z.string()),
  splits: z.array(ParsedSplitZ).nullable(),
  confidence: z.number().min(0).max(1),
  notes: z.string().nullable(),
});

export type RecordExpenseInput = z.infer<typeof RecordExpenseZ>;

export function toParsedExpense(input: RecordExpenseInput): ParsedExpense {
  const currency = input.currency.toUpperCase();
  return {
    title: input.title,
    amountMinor: majorToMinor(input.amount, currency),
    currency,
    payerHints: input.payerHints,
    profiteerHints: input.profiteerHints,
    splits:
      input.splits?.map((s) => ({
        memberHint: s.memberHint,
        amountMinor: s.amount == null ? null : majorToMinor(s.amount, currency),
        share: s.share,
      })) ?? null,
    confidence: input.confidence,
    notes: input.notes,
  };
}

export const RememberZ = z.object({
  note: z.string().min(1),
  // Existing remembered facts (verbatim, as shown in context) that this note
  // supersedes/contradicts and should replace. The handler fuzzy-matches and removes
  // them before pinning the new note, so a correction overrides instead of piling up.
  replaces: z.array(z.string().min(1)).optional(),
});
export type RememberInput = z.infer<typeof RememberZ>;

export const EditMemoryZ = z.object({
  find: z.string().min(1),
  replace: z.string().min(1),
});
export type EditMemoryInput = z.infer<typeof EditMemoryZ>;

export const RecallMemoryZ = z.object({
  query: z.string().nullable(),
  about: z.string().nullable(),
});
export type RecallMemoryInput = z.infer<typeof RecallMemoryZ>;

export const LearnExpenseZ = z.object({
  keywords: z.array(z.string().min(1)).min(1).max(20),
});
export type LearnExpenseInput = z.infer<typeof LearnExpenseZ>;

export const EditLexiconZ = z.object({
  term: z.string().min(1),
  gloss: z.string().min(1),
});
export type EditLexiconInput = z.infer<typeof EditLexiconZ>;

export const SetRuleZ = z.object({
  action: z.enum(['add', 'remove']),
  text: z.string().min(1),
});
export type SetRuleInput = z.infer<typeof SetRuleZ>;

export const MuteWindowInputZ = z.object({
  days: z.array(z.number().int().min(1).max(7)).min(1),
  from: z.string().regex(/^\d{1,2}:\d{2}$/),
  to: z.string().regex(/^\d{1,2}:\d{2}$/),
});
export type MuteWindowInput = z.infer<typeof MuteWindowInputZ>;

export const EditPingListZ = z.object({
  action: z.enum(['add', 'remove', 'mute', 'unmute', 'rename']),
  list: z.string().min(1).nullable(),
  members: z.array(z.string().min(1)).min(1).max(20),
  mute: z.array(MuteWindowInputZ).min(1).nullable().optional(),
  timezone: z.string().min(1).nullable().optional(),
  // For action=rename: the corrected handle; members[0] is the old/wrong one.
  renameTo: z.string().min(1).nullable().optional(),
  // For action=mute: true → the windows REPLACE the member's previous schedule
  // (a full restatement: «теперь только…», a correction); false → they are
  // ADDED on top («ещё не тегай в субботу утром»). Absent/null defaults to
  // append — adding preserves data, replacing destroys it.
  replace: z.boolean().nullable().optional(),
});
export type EditPingListInput = z.infer<typeof EditPingListZ>;

export const AddPoiZ = z.object({
  name: z.string().min(1),
  category: z.enum(['cafe', 'sight', 'plan', 'place']),
  description: z.string().nullable(),
  address: z.string().nullable(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
});
export type AddPoiInput = z.infer<typeof AddPoiZ>;

export const RestaurantZ = z.object({
  action: z.enum(['start', 'ranking']),
  name: z.string().trim().max(100).nullable(),
});
export type RestaurantInput = z.infer<typeof RestaurantZ>;

export const ScheduleTaskZ = z.object({
  title: z.string().min(1),
  prompt: z.string().min(1),
  // Absolute timing — a cron in the chat's LOCAL time. Null when the reminder is
  // relative (then `inMinutes` carries the delay and the handler derives the cron).
  cron: z.string().nullable(),
  // Relative timing («через час 50») as a plain delay in minutes: the handler
  // computes the fire instant from the server clock, so a delay can never be
  // mis-converted between zones by the model. Absent/null => `cron` is used.
  inMinutes: z.number().int().positive().nullable().optional(),
  timezone: z.string().min(1),
  once: z.boolean(),
  humor: z.boolean(),
});
export type ScheduleTaskInput = z.infer<typeof ScheduleTaskZ>;

/**
 * Move or cancel an EXISTING reminder by its id from "Active reminders" — the
 * «перенеси на 19:30» / «отмени напоминание про сушилку» flow. Without it the
 * model's only move was a fresh schedule_task that left the old one standing.
 */
export const ManageTaskZ = z.object({
  action: z.enum(['reschedule', 'cancel']),
  id: z.number().int().positive(),
  cron: z.string().nullable().optional(),
  inMinutes: z.number().int().positive().nullable().optional(),
  timezone: z.string().nullable().optional(),
});
export type ManageTaskInput = z.infer<typeof ManageTaskZ>;

export const WatchPageZ = z.object({
  title: z.string().min(1),
  url: z.string().url(),
  condition: z.string().min(1),
  keywords: z.array(z.string().min(1)).min(1).max(10),
  intervalMinutes: z.number().int().positive().nullable(),
  expiresInDays: z.number().int().positive().nullable(),
});
export type WatchPageInput = z.infer<typeof WatchPageZ>;

const FLIGHT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const FlightStatusZ = z.object({
  flight: z.string().min(2),
  date: z.string().regex(FLIGHT_DATE_RE).nullable(),
});
export type FlightStatusInput = z.infer<typeof FlightStatusZ>;

export const WatchFlightZ = z.object({
  title: z.string().min(1),
  flight: z.string().min(2),
  date: z.string().regex(FLIGHT_DATE_RE).nullable(),
});
export type WatchFlightInput = z.infer<typeof WatchFlightZ>;

export const DotaLookupZ = z.object({
  kind: z.enum(['hero', 'item', 'patch', 'any']),
  names: z.array(z.string().min(1)).max(8).nullable(),
  query: z.string().nullable(),
});
export type DotaLookupInput = z.infer<typeof DotaLookupZ>;

export const SurfForecastZ = z.object({
  spots: z
    .array(
      z.object({
        name: z.string().min(1),
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
      }),
    )
    .min(1)
    .max(8),
  day: z.enum(['today', 'tomorrow']),
  timezone: z.string().min(1),
});
export type SurfForecastInput = z.infer<typeof SurfForecastZ>;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const SpendingReportZ = z.object({
  fromDate: z.string().regex(DATE_RE).nullable(),
  toDate: z.string().regex(DATE_RE).nullable(),
  balances: z.boolean(),
  filterLabel: z.string().nullable(),
  filterKeywords: z.array(z.string()).nullable(),
  timezone: z.string().min(1),
});
export type SpendingReportInput = z.infer<typeof SpendingReportZ>;

// Set THIS chat's timezone in plain words («я во Вьетнаме», «мой часовой пояс —
// Бали») — it drives reminders, calendar digests and how times are shown.
export const SetTimezoneZ = z.object({
  timezone: z.string().min(1),
  place: z.string().nullable(),
});
export type SetTimezoneInput = z.infer<typeof SetTimezoneZ>;

// Read the chat's cached calendar window (connected via /calendar) so the model
// can answer «что у меня завтра», «когда самолёт». Read-only and chat-scoped.
export const CalendarEventsZ = z.object({
  fromDate: z.string().regex(DATE_RE).nullable(),
  toDate: z.string().regex(DATE_RE).nullable(),
  timezone: z.string().min(1),
});
export type CalendarEventsInput = z.infer<typeof CalendarEventsZ>;

// Read back the chat's raw message log (chat_message_log) so the model can recap
// what was said — including everything the bot never replied to.
// Optional narrowing for work chats: one forum topic, only some channels («из
// голосовых»), and a FOCUS («кандидаты в баги») that the cheap condense tier keeps
// in full instead of compressing away. Optional in Zod so older callers/tests that
// omit them still parse.
export const SUMMARY_KINDS = ['text', 'voice', 'photo', 'video', 'file'] as const;
export const SummarizeChatZ = z.object({
  limit: z.number().int().positive().nullable(),
  fromDate: z.string().regex(DATE_RE).nullable(),
  toDate: z.string().regex(DATE_RE).nullable(),
  timezone: z.string().min(1),
  thread: z.string().trim().min(1).max(200).nullable().optional(),
  kinds: z.array(z.enum(SUMMARY_KINDS)).max(5).nullable().optional(),
  focus: z.string().trim().min(1).max(500).nullable().optional(),
  chat: z.string().trim().min(1).max(200).nullable().optional(),
});
export type SummarizeChatInput = z.infer<typeof SummarizeChatZ>;

// Calorie diary («дневник еды»): log what the SENDER ate — one call per meal,
// one item per dish/product, each with the model's own estimate. Totals are
// computed by the handler, never by the model.
export const FoodItemZ = z.object({
  name: z.string().min(1).max(120),
  grams: z.number().positive().max(5000).nullable(),
  kcal: z.number().min(0).max(5000),
  protein: z.number().min(0).max(500).nullable(),
  fat: z.number().min(0).max(500).nullable(),
  carbs: z.number().min(0).max(1000).nullable(),
});
export type FoodItemInput = z.infer<typeof FoodItemZ>;

export const LogFoodZ = z.object({
  action: z.enum(['add', 'update', 'remove', 'set_goal', 'note', 'set_day_type']),
  items: z.array(FoodItemZ).max(30).nullable(),
  meal: z.enum(['breakfast', 'lunch', 'dinner', 'snack']).nullable(),
  date: z.string().regex(DATE_RE).nullable(),
  entryIds: z.array(z.number().int().positive()).max(50).nullable(),
  // remove by dish NAME («убери шпроты»), when no id is at hand.
  match: z.array(z.string().min(1).max(120)).max(20).nullable().optional(),
  // action=note: the day's short comment («была тренировка»); ''/null clears it.
  note: z.string().max(400).nullable().optional(),
  // action=note: true → the text REPLACES the day's note; otherwise it is appended.
  noteReplace: z.boolean().nullable().optional(),
  // set_goal: name a DAY TYPE to set that type's goal; set_day_type: the type to
  // mark the day with (null/«обычный» = back to the default goal).
  dayType: z.string().max(40).nullable().optional(),
  goal: z
    .object({
      kcal: z.number().min(0).max(10000),
      protein: z.number().min(0).max(1000).nullable(),
      fat: z.number().min(0).max(1000).nullable(),
      carbs: z.number().min(0).max(2000).nullable(),
    })
    .nullable(),
});
export type LogFoodInput = z.infer<typeof LogFoodZ>;

// Read the sender's diary back: one day in full, or a period as statistics.
export const FoodReportZ = z.object({
  fromDate: z.string().regex(DATE_RE).nullable(),
  toDate: z.string().regex(DATE_RE).nullable(),
});
export type FoodReportInput = z.infer<typeof FoodReportZ>;

// --- JSON Schemas for the Anthropic tool definitions (strict tool use) ---

export const recordExpenseJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', description: 'Short human-readable title, e.g. "Taxi", "Dinner".' },
    amount: {
      type: 'number',
      description:
        'Total amount in the currency\'s NATURAL units, exactly as written/spoken — NOT minor units. ' +
        '12.50 EUR => 12.50; 10000 IDR => 10000; 1500 JPY => 1500. Never multiply by 100.',
    },
    currency: {
      type: 'string',
      description: 'ISO 4217 currency code (3 letters). Use the chat default if unstated.',
    },
    payerHints: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Who paid, as written. Empty array => the message sender paid. "me"/"я" allowed.',
    },
    profiteerHints: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Who the expense is split among, as written. Empty array or ["all"]/["все"] => everyone.',
    },
    splits: {
      type: ['array', 'null'],
      description:
        'Uneven split. null => equal split among profiteers. Each entry: amount (absolute, in the same natural units as the top-level amount) OR share (0..1), not both.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          memberHint: { type: 'string' },
          amount: { type: ['number', 'null'] },
          share: { type: ['number', 'null'] },
        },
        required: ['memberHint', 'amount', 'share'],
      },
    },
    confidence: { type: 'number', description: '0..1 confidence in this extraction.' },
    notes: {
      type: ['string', 'null'],
      description:
        'DATA the user needs to check the trade: the itemised breakdown (items with prices) and any genuine ambiguity about the amount, currency or participants. NOT your reasoning — never narrate how you identified someone («голосовое распознало X как Y», «судя по памяти чата»), and never mention the transcript, the chat history or the memory sections. Null when nothing needs flagging.',
    },
  },
  required: [
    'title',
    'amount',
    'currency',
    'payerHints',
    'profiteerHints',
    'splits',
    'confidence',
    'notes',
  ],
} as const;

export const rememberJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    note: {
      type: 'string',
      description:
        'A concise fact to remember about this chat/group (trip, preferences, corrections).',
    },
    replaces: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional. If this note CORRECTS or CONTRADICTS one or more facts already in the memory sections of the context, put those existing facts here VERBATIM (copy their text as shown). They will be removed so the new note overrides them instead of coexisting. Leave empty/omit when the note is brand-new and conflicts with nothing.',
    },
  },
  required: ['note'],
} as const;

export const editMemoryJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    find: {
      type: 'string',
      description:
        "The existing remembered fact to fix, copied VERBATIM from the memory sections of the context (or enough of it to identify the fact uniquely). e.g. «Итого 5 человек: …».",
    },
    replace: {
      type: 'string',
      description:
        'The corrected full text to store in its place. This overwrites that one fact in place; it does not add a new one.',
    },
  },
  required: ['find', 'replace'],
} as const;

export const recallMemoryJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: {
      type: ['string', 'null'],
      description:
        'What to look for, in the words the fact would most likely be WRITTEN in — the store holds short Russian sentences, so search by their content words («днюха день рождения», «аллергия», «пароль от вайфая»). Give several likely wordings of the same thing rather than one; matching is per-word, so extra synonyms only help. null when you only want everything known about a person (`about`).',
    },
    about: {
      type: ['string', 'null'],
      description:
        'Narrow to facts about ONE person, by the name the chat calls them («Гоша», «Андрей»). Use it alone (with query null) for «что ты помнишь про Гошу», or together with a query to search only that person\'s facts. null to search the whole store.',
    },
  },
  required: ['query', 'about'],
} as const;

export const learnExpenseJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    keywords: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: { type: 'string' },
      description:
        'Short, distinctive trigger words or phrases (lower-case, as used in the chat) that should mark a message as a likely expense. Extract them from the example message the user pointed at — e.g. ["дошик", "на бензин", "продукты"]. Keep them generic enough to match future messages but specific enough not to misfire (avoid stop-words like "за"/"на" alone).',
    },
  },
  required: ['keywords'],
} as const;

export const editLexiconJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    term: {
      type: 'string',
      description:
        "The slang word/phrase whose meaning to change, as it appears in this chat's learned slang (lower-case), e.g. «пихалыч», «тип». Take it from the user's message.",
    },
    gloss: {
      type: 'string',
      description:
        'The new short meaning/definition to store for that word, in Russian, e.g. «рот, пасть», «типа». This replaces whatever meaning was learned before.',
    },
  },
  required: ['term', 'gloss'],
} as const;

export const setRuleJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['add', 'remove'],
      description:
        "'add' — the user states a new standing rule; 'remove' — they cancel one that is already listed under \"Chat rules\" in the context block.",
    },
    text: {
      type: 'string',
      description:
        'For add: the rule as ONE short self-contained imperative sentence in the user\'s language, e.g. «Все голосовые расшифровывай, чисти от слов-паразитов и присылай расшифровку» or «Отвечай без эмодзи». Write it so it makes sense with no conversation around it. For remove: the existing rule, copied from the "Chat rules" section of the context block (near-verbatim is enough).',
    },
  },
  required: ['action', 'text'],
} as const;

export const editPingListJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['add', 'remove', 'mute', 'unmute', 'rename'],
      description:
        'add — добавить участников в пинг-список; remove — убрать их из него; mute — установить участникам персональные окна тишины («не тегай меня …»); unmute — снять окна тишины совсем; rename — исправить сохранённый меншн на правильный ник («исправь меншн X на Y») — правки едут во все списки, правила тишины сохраняются.',
    },
    list: {
      type: ['string', 'null'],
      description:
        'Which ping list to edit, when the user names one («в список стак», «из вечернего пинга» => "стак"/"вечерний"). null for the default/main list («основной пинг», «в пинг» with no name). Ignored for mute/unmute — quiet hours are per person for the whole chat.',
    },
    members: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: { type: 'string' },
      description:
        'The people to add/remove/mute, copied AS WRITTEN from the message, keeping the @ prefix when present (e.g. ["@vasya", "@petya"]). Several at once is fine. «меня»/«me» => the sender\'s @username from the context block.',
    },
    mute: {
      type: ['array', 'null'],
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          days: {
            type: 'array',
            minItems: 1,
            items: { type: 'integer', minimum: 1, maximum: 7 },
            description:
              'ISO weekdays the window applies to: 1=Mon … 7=Sun. «будни» => [1,2,3,4,5]; «выходные» => [6,7]; «каждый день» => all seven.',
          },
          from: {
            type: 'string',
            description:
              'Window start "HH:MM" (inclusive, 24h clock). «до 19:00» => from "00:00".',
          },
          to: {
            type: 'string',
            description:
              'Window end "HH:MM" (exclusive). «до 19:00» => to "19:00"; «после 22:00» => from "22:00" to "24:00". from > to wraps past midnight.',
          },
        },
        required: ['days', 'from', 'to'],
      },
      description:
        'For action=mute: the DO-NOT-PING windows («не тегай до 19:00 по будням и с 18 до 21 в вс» => [{days:[1,2,3,4,5],from:"00:00",to:"19:00"},{days:[7],from:"18:00",to:"21:00"}]). Whether they replace or extend the existing schedule is decided by `replace`. null for other actions.',
    },
    timezone: {
      type: ['string', 'null'],
      description:
        'IANA timezone the windows are written in. «по московскому»/«по мск» => "Europe/Moscow". null => the default (Europe/Moscow).',
    },
    replace: {
      type: ['boolean', 'null'],
      description:
        'For action=mute — decide from the phrasing. true: the user RESTATES their whole schedule or corrects it («не тегай меня только до 18», «теперь так: …», «вместо этого», their FIRST ever rule) => the windows REPLACE everything stored. false: the user ADDS to an existing schedule («ещё не тегай в субботу утром», «а также…», «плюс в среду») => the windows are appended, old ones stay. When genuinely unsure use false — adding preserves their old rules, replacing destroys them. null for other actions.',
    },
    renameTo: {
      type: ['string', 'null'],
      description:
        'For action=rename: the CORRECT handle to store («исправь меншн @ФилиппФилипп на @philipp» => members ["@ФилиппФилипп"], renameTo "@philipp"). Must be a real @username the user actually wrote — never construct one. null for other actions.',
    },
  },
  required: ['action', 'list', 'members', 'mute', 'timezone', 'replace', 'renameTo'],
} as const;

export const restaurantJsonSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['start', 'ranking'] },
    name: {
      type: ['string', 'null'],
      description: 'Exact restaurant name, or null to ask for a missing name / show the whole ranking.',
    },
  },
  required: ['action', 'name'],
  additionalProperties: false,
} as const;

export const addPoiJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: {
      type: 'string',
      description: 'Short name of the place, e.g. "Кафе Tartine", "Belém Tower".',
    },
    category: {
      type: 'string',
      enum: ['cafe', 'sight', 'plan', 'place'],
      description:
        'cafe = cafe/restaurant/bar/food; sight = landmark/museum/attraction already visited; plan = a place they want to go later; place = anything else.',
    },
    description: {
      type: ['string', 'null'],
      description:
        'Why it is worth keeping, in the user\'s words (e.g. "лучший флэт уайт", "красивый вид на закат"). null if none.',
    },
    address: {
      type: ['string', 'null'],
      description:
        'Street address, neighbourhood, or city if mentioned — used to build a Google Maps search when exact coordinates are unknown. null if none.',
    },
    latitude: {
      type: ['number', 'null'],
      description: 'Latitude if precisely known (e.g. from a shared map pin). null otherwise.',
    },
    longitude: {
      type: ['number', 'null'],
      description: 'Longitude if precisely known. null otherwise.',
    },
  },
  required: ['name', 'category', 'description', 'address', 'latitude', 'longitude'],
} as const;

export const scheduleTaskJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: {
      type: 'string',
      description: 'Short human-readable title, e.g. "Прогноз волн", "Купить молоко".',
    },
    prompt: {
      type: 'string',
      description:
        'Self-contained instruction to run when the task fires (you will receive ONLY this text, no chat history). Include any web-search intent. E.g. "Найди прогноз по волнам для Эрисейры на сегодня и кратко напиши". For a plain reminder phrase it as what to DO when it fires — "Напомни, что пора оплатить подписку" — never the bare task name alone.',
    },
    cron: {
      type: ['string', 'null'],
      description:
        'ABSOLUTE timing only: a standard 5-field cron expression (minute hour day-of-month month day-of-week) in the chat\'s LOCAL time, read off "Current time (chat-local)" in the context block — never off the UTC line. "Каждый день в 9:00" => "0 9 * * *"; "завтра в 19:30" => "30 19 <tomorrow\'s day> <month> *". MUST be null when `inMinutes` is set.',
    },
    inMinutes: {
      type: ['integer', 'null'],
      description:
        'RELATIVE timing only: the delay in whole minutes for «через N минут/часов», «через час 50», «на 1.50 от сейчас» (1 ч 50 мин => 110). The bot computes the exact fire time itself — NEVER convert a delay into a clock time and pass it as `cron`. null for an absolute time.',
    },
    timezone: {
      type: 'string',
      description:
        'IANA timezone for the cron schedule (e.g. "Europe/Lisbon"). Use the chat timezone from the context block; if unknown, ask the user once before calling this tool.',
    },
    once: {
      type: 'boolean',
      description: 'true for a one-off reminder (disable after it fires); false for a recurring task. A relative (`inMinutes`) reminder is always one-off.',
    },
    humor: {
      type: 'boolean',
      description:
        "Whether to run this task's reply through the funny tone-only humorizer when it fires. " +
        'Set true when the user wants a light/joking tone ("шути", "с приколами", "рофельный прогноз", "make it funny"); ' +
        'false for a plain, serious reminder/task ("напомни без приколов", a sober reminder). When unsure, default to false. ' +
        'Only affects plain-chat replies — factual tool answers always stay verbatim.',
    },
  },
  required: ['title', 'prompt', 'cron', 'inMinutes', 'timezone', 'once', 'humor'],
} as const;

export const manageTaskJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['reschedule', 'cancel'],
      description:
        "'reschedule' moves an existing reminder/task to a new time (its title and prompt stay); 'cancel' deletes it.",
    },
    id: {
      type: 'integer',
      description: 'The reminder id from "Active reminders" in the context block (the number after #).',
    },
    cron: {
      type: ['string', 'null'],
      description:
        'For reschedule with an ABSOLUTE new time: 5-field cron in the chat\'s LOCAL time (see schedule_task). null for cancel or when `inMinutes` is set.',
    },
    inMinutes: {
      type: ['integer', 'null'],
      description:
        'For reschedule with a RELATIVE new time («на 1.50 от сейчас», «сдвинь на час»): the delay from NOW in whole minutes. The bot computes the moment itself. null otherwise.',
    },
    timezone: {
      type: ['string', 'null'],
      description: 'IANA zone for the new cron; null keeps the task\'s current zone (the chat timezone).',
    },
  },
  required: ['action', 'id', 'cron', 'inMinutes', 'timezone'],
} as const;

export const watchPageJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: {
      type: 'string',
      description:
        'Short human-readable title of what is being awaited, e.g. "Сеансы «Титана» в Киномаксе".',
    },
    url: {
      type: 'string',
      description:
        'The exact http(s) page to poll, as the user gave it (e.g. "https://kinomax.ru/titan/2026-08-06").',
    },
    condition: {
      type: 'string',
      description:
        'The awaited EVENT, precisely, in Russian — including what counts as real evidence, so a checking model can judge strictly. E.g. «в расписании появились сеансы (конкретные времена) фильма „Титан“ — не анонс, не „скоро в кино“, не сеансы других фильмов».',
    },
    keywords: {
      type: 'array',
      minItems: 1,
      maxItems: 10,
      items: { type: 'string' },
      description:
        'Lowercase substrings that will appear on the page when the event is possible — they GATE the check (no keyword on the page => no check), so make them identify the TARGET: the film/product title in the page\'s language plus useful variants/translit (e.g. ["титан", "titan"]). Avoid generic words like «сеанс» alone — they match any page state.',
    },
    intervalMinutes: {
      type: ['number', 'null'],
      description:
        'How often to poll, in minutes, when the user asks for a pace («проверяй каждые 5 минут» => 5). null => the default (~15 min).',
    },
    expiresInDays: {
      type: ['number', 'null'],
      description:
        'Stop watching after this many days if the event never happens, when the user bounds it («следи неделю» => 7). null => the default (~2 weeks).',
    },
  },
  required: ['title', 'url', 'condition', 'keywords', 'intervalMinutes', 'expiresInDays'],
} as const;

export const flightStatusJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    flight: {
      type: 'string',
      description:
        'IATA flight number: airline code + number, as the user gave it — "K6829", "SU 100", "u6-263". Keep the airline code; a bare number is not enough.',
    },
    date: {
      type: ['string', 'null'],
      description:
        'YYYY-MM-DD flight date in question, computed from the context block\'s current time + timezone when the user says «завтра»/«30 августа». null when no date was named (the nearest leg is reported).',
    },
  },
  required: ['flight', 'date'],
} as const;

export const watchFlightJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: {
      type: 'string',
      description:
        'Short human-readable title of what is being watched, e.g. "Рейс K6829 Пномпень → Сиемреап 30.08".',
    },
    flight: {
      type: 'string',
      description: 'IATA flight number: airline code + number, e.g. "K6829".',
    },
    date: {
      type: ['string', 'null'],
      description:
        'YYYY-MM-DD departure date when the user named one (computed from the context block time/timezone for «завтра» etc.). null => the nearest upcoming leg of this flight number.',
    },
  },
  required: ['title', 'flight', 'date'],
} as const;

export const dotaLookupJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: {
      type: 'string',
      enum: ['hero', 'item', 'patch', 'any'],
      description:
        "What is being looked up: 'hero' (герой, его способности/статы/таланты), 'item' (предмет), 'patch' (что изменилось в последнем патче у конкретного героя/предмета), 'any' when unsure.",
    },
    names: {
      type: ['array', 'null'],
      maxItems: 8,
      items: { type: 'string' },
      description:
        'Canonical ENGLISH names of the heroes/items asked about, as Valve spells them — "Anti-Mage", "Blink Dagger", "Black King Bar". Translate the chat\'s Russian/slang naming yourself («ам», «анти-маг» => "Anti-Mage"; «бкб» => "Black King Bar"; «спешка» => "Hand of Midas" only if that is really what they mean). Never pass a Russian name — the base stores English ones. null when you only have a freetext query.',
    },
    query: {
      type: ['string', 'null'],
      description:
        'Freetext search over the base for questions that name no specific entity — "предметы с спелл-вампиризмом", "кто даёт сайленс". Words are matched against names and descriptions. null when `names` already covers the question.',
    },
  },
  required: ['kind', 'names', 'query'],
} as const;

export const surfForecastJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    spots: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      description:
        'Several popular surf spots near the region the user means. YOU choose them from your own knowledge of the area (the user gives a region/point, not a spot list). Pick 3-6 well-known spots.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: 'Spot name, e.g. "Ribeira d\'Ilhas".' },
          latitude: {
            type: 'number',
            description: 'Latitude of a point IN THE WATER at the spot (decimal degrees).',
          },
          longitude: {
            type: 'number',
            description: 'Longitude of a point IN THE WATER at the spot (decimal degrees).',
          },
        },
        required: ['name', 'latitude', 'longitude'],
      },
    },
    day: {
      type: 'string',
      enum: ['today', 'tomorrow'],
      description: 'Which day to forecast.',
    },
    timezone: {
      type: 'string',
      description:
        'IANA timezone for "today"/"tomorrow" and daytime hours. Use the chat timezone from the context block.',
    },
  },
  required: ['spots', 'day', 'timezone'],
} as const;

export const spendingReportJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    fromDate: {
      type: ['string', 'null'],
      description:
        'Start of the period as a chat-LOCAL date YYYY-MM-DD (inclusive). Compute concrete dates from "Current time (UTC)" + "Chat timezone" in the context block. "за вчера" => yesterday for both from and to; "сегодня" => today for both; "за последние 3 дня" => from = 3 days ago, to = today. null for both from/to means yesterday (a daily summary).',
    },
    toDate: {
      type: ['string', 'null'],
      description: 'End of the period as a chat-LOCAL date YYYY-MM-DD (inclusive). For a single day, equal to fromDate.',
    },
    balances: {
      type: 'boolean',
      description:
        'true to include a who-owes-whom settlement summary ("сколько кто кому должен", "who owes what"). Set true (and you may leave fromDate/toDate null) when the user asks ONLY about balances/debts; set true alongside dates to show both spending and balances.',
    },
    filterLabel: {
      type: ['string', 'null'],
      description:
        'Short human label of the category filter for the header, in the user\'s words (e.g. "еду", "такси", "transport"). null when the user wants ALL spending (no category filter).',
    },
    filterKeywords: {
      type: ['array', 'null'],
      items: { type: 'string' },
      description:
        'Lowercase match terms for an APPROXIMATE category filter (substring-matched against each expense\'s title + category). Expand the user\'s category GENEROUSLY in BOTH languages AND include the relevant Splid category type(s): accommodation, entertainment, groceries, restaurants, transport. E.g. "на еду" => ["еда","ресторан","кафе","продукты","food","restaurant","groceries"]; "на такси/транспорт" => ["такси","транспорт","бензин","taxi","transport","uber"]. null/[] = no filter (all spending).',
    },
    timezone: {
      type: 'string',
      description: 'IANA timezone for resolving the local dates. Use the chat timezone from the context block.',
    },
  },
  required: ['fromDate', 'toDate', 'balances', 'filterLabel', 'filterKeywords', 'timezone'],
} as const;

export const setTimezoneJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    timezone: {
      type: 'string',
      description:
        'IANA timezone mapped from what the user said: «я во Вьетнаме»/«в Хошимине» => "Asia/Ho_Chi_Minh"; «на Бали» => "Asia/Makassar"; «в Лиссабоне» => "Europe/Lisbon"; «по Москве» => "Europe/Moscow". A UTC offset («GMT+7») maps to the most likely zone from the conversation, or to "Etc/GMT-7" (note the INVERTED sign in Etc zones) when nothing narrows it down.',
    },
    place: {
      type: ['string', 'null'],
      description:
        "Short label of what the user actually said, for the confirmation («Вьетнам», «Бали», «Москва»). null when they named a bare timezone/offset.",
    },
  },
  required: ['timezone', 'place'],
} as const;

export const calendarEventsJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    fromDate: {
      type: ['string', 'null'],
      description:
        'Start of the period as a chat-LOCAL date YYYY-MM-DD (inclusive), when the user asks about a specific day/period ("что у меня завтра" => tomorrow for both from and to; "на выходных" => Saturday..Sunday). Compute concrete dates from "Current time (UTC)" + "Chat timezone" in the context block. null (with toDate null) => the whole cached window ahead.',
    },
    toDate: {
      type: ['string', 'null'],
      description:
        'End of the period as a chat-LOCAL date YYYY-MM-DD (inclusive). Equal to fromDate for a single day; null when fromDate is null.',
    },
    timezone: {
      type: 'string',
      description:
        'IANA timezone for resolving the local dates and rendering event times. Use the chat timezone from the context block.',
    },
  },
  required: ['fromDate', 'toDate', 'timezone'],
} as const;

export const summarizeChatJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: {
      type: ['integer', 'null'],
      description:
        'How many of the most recent messages to read, when the user names a count ("что было в последних 200 сообщениях" => 200). null => the bot default (a couple of hundred). Values above the configured ceiling are clamped.',
    },
    fromDate: {
      type: ['string', 'null'],
      description:
        'Start of the period as a chat-LOCAL date YYYY-MM-DD (inclusive), when the user asks by TIME rather than by count ("о чём болтали вчера", "перескажи, что было за выходные"). Compute concrete dates from "Current time (UTC)" + "Chat timezone" in the context block. null when the user asked by count or said nothing about a period.',
    },
    toDate: {
      type: ['string', 'null'],
      description: 'End of the period as a chat-LOCAL date YYYY-MM-DD (inclusive). Equal to fromDate for a single day; null when fromDate is null.',
    },
    timezone: {
      type: 'string',
      description: 'IANA timezone for resolving the local dates and rendering times. Use the chat timezone from the context block.',
    },
    thread: {
      type: ['string', 'null'],
      description:
        'Forum chats only: read ONE topic («тред»). Its name as listed under "Forum topics" in the context block (forgiving match), its numeric id, "this" for the topic the user is writing in now, or "general" for the General topic. null => the whole chat, every topic (lines are then tagged with their topic).',
    },
    kinds: {
      type: ['array', 'null'],
      items: { type: 'string', enum: ['text', 'voice', 'photo', 'video', 'file'] },
      description:
        'Read only these channels: ["voice"] for «из голосовых», ["photo","video","file"] for «какие скрины/видео кидали». null => everything.',
    },
    focus: {
      type: ['string', 'null'],
      description:
        'What the user is actually looking for, when it is narrower than a general recap: «кандидаты в баги», «решения по релизу», «что обещали сделать». Long windows are pre-compressed by a cheaper model, and the focus tells it to keep every relevant detail in full. null => a general recap.',
    },
    chat: {
      type: ['string', 'null'],
      description:
        'PRIVATE CHAT ONLY: read ANOTHER chat the user is in — its title (or id) from the "Chats you can ask about" line, or as the user names it («что в рабочем чате», «что было в Dev»). Access is checked (the user must be a member). null => this chat.',
    },
  },
  required: ['limit', 'fromDate', 'toDate', 'timezone', 'thread', 'kinds', 'focus', 'chat'],
} as const;

// Open ONE logged picture / video thumbnail on demand.
export const ViewMediaZ = z.object({
  ref: z.number().int().positive(),
});
export type ViewMediaInput = z.infer<typeof ViewMediaZ>;

export const ViewFoodPhotoZ = z.object({ entryId: z.number().int().positive() });
export type ViewFoodPhotoInput = z.infer<typeof ViewFoodPhotoZ>;
export const viewFoodPhotoJsonSchema = {
  type: 'object', additionalProperties: false,
  properties: { entryId: { type: 'integer', description: 'The sender\'s food entry id from Food diary or food_report.' } },
  required: ['entryId'],
} as const;

export const viewMediaJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ref: {
      type: 'integer',
      description: 'The number from a «[медиа #N]» tag in a summarize_chat transcript.',
    },
  },
  required: ['ref'],
} as const;

const foodItemJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: {
      type: 'string',
      description:
        'Short dish/product name in the user\'s language, with the key detail that drove the estimate («Гречка с маслом», «Капучино 300 мл на овсяном», «Шаурма с курицей»).',
    },
    grams: {
      type: ['number', 'null'],
      description: 'Portion weight (or ml for drinks) you assumed or were told. null only when a weight makes no sense (e.g. «2 яйца» can still be ~110).',
    },
    kcal: {
      type: 'number',
      description: 'Your best ESTIMATE of this portion\'s calories. If a nutrition label is visible, read the selected basis: per portion values are used directly; ONLY per-100g values are multiplied by portion grams / 100.',
    },
    protein: { type: ['number', 'null'], description: 'Protein, grams, estimated. null if you truly cannot estimate.' },
    fat: { type: ['number', 'null'], description: 'Fat, grams, estimated.' },
    carbs: { type: ['number', 'null'], description: 'Carbohydrates, grams, estimated.' },
  },
  required: ['name', 'grams', 'kcal', 'protein', 'fat', 'carbs'],
} as const;

export const logFoodJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['add', 'update', 'remove', 'set_goal', 'note', 'set_day_type'],
      description:
        '"add" — log what the sender ate (items). "remove" — delete logged entries by id (entryIds from "Food diary" in the context block or a food_report index) OR by dish name (match), never ask the user for ids. To CORRECT an entry («картошка была сырая», «курицы было 150 г»), use action update with exactly ONE entryIds id or ONE match name and ONE corrected item. The update preserves the existing id, date, meal and source photo atomically; do not remove and re-add. "set_goal" — set the sender\'s daily targets (goal). "set_day_type" — mark a day as one of the sender\'s DAY TYPES (dayType, date): «сегодня тренировка», «вчера был день отдыха», «сделай обычным днём» (dayType null). "note" — a short comment on the DAY (`note`, `date`): «сегодня была тренировка», «вчера день рождения», «болел»; appended to the day\'s note unless noteReplace.',
    },
    items: {
      type: ['array', 'null'],
      items: foodItemJsonSchema,
      description: 'For add: one item per dish/product. For update: exactly ONE corrected item, all nutrition fields for the whole portion. null otherwise.',
    },
    meal: {
      type: ['string', 'null'],
      enum: ['breakfast', 'lunch', 'dinner', 'snack', null],
      description: 'Which meal — ONLY when the words name it («на завтрак», «на ужин», «перекусил»). Otherwise null: the bot files it by the chat-local clock (завтрак/обед/перекус/ужин).',
    },
    date: {
      type: ['string', 'null'],
      description: 'Chat-LOCAL date YYYY-MM-DD the food belongs to, only when it is NOT today («вчера на ужин»). null => today.',
    },
    match: {
      type: ['array', 'null'],
      items: { type: 'string' },
      description:
        'For remove or update: dish names as the user calls them («шпроты», «картошка») — matched forgivingly against the diary of `date` (or today, then yesterday). Use when you have no id. An ambiguous or missing name removes nothing and returns the candidates with ids. null otherwise.',
    },
    note: {
      type: ['string', 'null'],
      description:
        'For action note: the comment in the user\'s own short words («была тренировка», «ДР, ел торт»), ≤ 200 chars. Empty string or null with action note CLEARS the day\'s note («убери заметку»). null for other actions.',
    },
    dayType: {
      type: ['string', 'null'],
      description:
        'For set_goal: the DAY TYPE this goal belongs to («тренировка», «отдых») — creates/updates that type; null = the default goal. For set_day_type: the type to give the day, as the user calls it; null = back to the default goal. null otherwise.',
    },
    noteReplace: {
      type: ['boolean', 'null'],
      description:
        'For action note: true when the user restates/corrects the note («нет, напиши: …», «замени заметку»); false/null to APPEND to what the day already says («ещё бегал»).',
    },
    entryIds: {
      type: ['array', 'null'],
      items: { type: 'integer' },
      description: 'For remove or update: entry ids (#N) from the context block or an earlier confirmation. null otherwise.',
    },
    goal: {
      type: ['object', 'null'],
      additionalProperties: false,
      properties: {
        kcal: { type: 'number', description: 'Daily calorie target. 0 clears the goal.' },
        protein: { type: ['number', 'null'] },
        fat: { type: ['number', 'null'] },
        carbs: { type: ['number', 'null'] },
      },
      required: ['kcal', 'protein', 'fat', 'carbs'],
      description: 'For set_goal only; null otherwise.',
    },
  },
  required: ['action', 'items', 'meal', 'date', 'entryIds', 'match', 'note', 'noteReplace', 'dayType', 'goal'],
} as const;

export const foodReportJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    fromDate: {
      type: ['string', 'null'],
      description:
        'Start of the period, chat-LOCAL YYYY-MM-DD (inclusive), computed from "Current time (chat-local)". «за неделю» => 6 days before today. null/null => today.',
    },
    toDate: {
      type: ['string', 'null'],
      description: 'End of the period, chat-LOCAL YYYY-MM-DD (inclusive). Equal to fromDate for one day (full diary of that day); a range gives per-day statistics.',
    },
  },
  required: ['fromDate', 'toDate'],
} as const;
