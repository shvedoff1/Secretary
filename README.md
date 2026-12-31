# Secretary — Telegram assistant (with optional Splid expenses)

A Telegram bot that works the same in private chats and groups — a general
secretary with memory. It:

- **answers questions and chats** (with web search) and keeps **per-chat memory**
  (preferences, context, free-form notes) — the same in DMs and groups, no setup needed;
- handles **reminders & recurring tasks** in plain language ("напомни встать через
  3 минуты", "каждое утро ищи прогноз волн и кидай сюда") — scheduled with cron + the
  chat's timezone;
- as an **optional add-on**, records **shared expenses** to **[Splid](https://splid.app)**
  from plain language, **voice messages**, or **receipt photos** (preview with ✅/✏️/❌
  before saving). This
  only kicks in once a chat connects a Splid group with `/group`; everything else works
  without it;
- is **admin-gated**: only approved users can use it, so it can't be abused.

Parsing and receipt OCR use **Claude** (`claude-sonnet-5-5`, vision). Splid is integrated
behind a swappable provider interface, so other targets (Splitwise, Sheets, …) can be
added without touching the core.

## How it works

- **Expenses** are auto-detected in a group (no need to address the bot). The bot maps
  Telegram users to Splid members; the sender is the default payer and everyone is the
  default split unless the message says otherwise. Nothing is written until you tap ✅.
- **Chat**: in a group the bot replies to general questions only when you **@mention it
  or reply to its message**; in private chats it always replies. Reply to a preview
  message with a corrected sentence to re-parse the expense.
- **Memory**: `/remember`, `/memory`, `/forget`, and the bot can also save facts itself.
- **Expense dictionary (no redeploy)**: on top of the built-in spend keywords, you can
  teach the bot your chat's own expense vocabulary at runtime. Reply to a message it
  missed with «запомни, это трата» and it extracts the distinctive word(s) into the
  chat's dictionary, so future messages with that word auto-route as expenses.
  View/add/reset with `/trata` (`/trata дошик, на бензин`, `/trata clear`).
- **Calorie diary (no food-database search)**: just tell the bot what you ate — in
  words, by voice, or with a photo of the plate / package / nutrition label. It
  estimates calories and macros per item (asking at most one short question when a
  hidden detail — portion, oil, sauce — would swing the number), logs it and replies
  with the day's total vs your goal. «сколько я сегодня съел», «статистика за
  неделю», «моя норма 1800» work in words too; `/food` (`вчера`, `week`, `month`,
  `goal 2000`) is the zero-token view: a table of meals with kcal + БЖУ, goal and
  what is left. Meals are filed by the clock unless named; fix/delete in words.
  Diaries are personal per chat.
- **Voice transcript to admin**: every transcribed voice note is also DM'd to the admin
  (with the chat + sender), so flaky transcriptions can be spotted at a glance.
- **Expense quip**: after you **confirm** an expense, a cheap OpenAI model appends a short
  joke to the bottom of the "✅ Записано" message (on by default). It's added after the
  expense is already written, so it's display-only and can never corrupt amounts/names.
  It follows the chat preset, custom persona, curated style notes and enabled
  slang. Changing the voice while a preview is open drops the old line.
  Toggle with `ENABLE_EXPENSE_QUIP` or disable jokes for the chat with `/humor`.
- **Lexicon learning**: the bot quietly reads every message and, in batches, learns the
  slang and distorted word-forms the chat uses (e.g. «тип» for «типа», «братик») via a
  cheap model. In ordinary conversation the main model receives the chat's vocabulary
  and humour settings in the first request. No second request rewrites that reply.
  Tool results and money answers still use a separate vocabulary pass that discards
  rewrites if any number, link or @username changes. View/reset per chat with `/slang` (`/slang clear`); switch the voice on or
  off with `/slang on|off` (admin), independently of `/humor`.
  In a DM, an admin of both chats can seed a new chat with
  `/slang <destinationId> copy <sourceId> <N>`. For example, `/slang -222 copy -111 10`
  copies the ten highest-ranked terms and meanings from -111 into -222 once.
  Find IDs with `/chats` and preview the ranking with `/slang -111`. Existing terms
  count toward N and stay unchanged. New words start at frequency 1. Messages,
  settings and counts stay local. The two dictionaries evolve independently.
- **Inline mode**: type `@бот вопрос` in **any** chat (even one the bot isn't in), pick
  the «Спросить секретаря» card, and the bot answers right there — the same way it would
  answer you in your DM (your memory, mode, rules; read-only, so an inline ask can't
  write memory or create reminders). The card posts a «⏳ думаю» placeholder and the
  answer is edited in a few seconds later. Whitelisted users only — strangers get a
  «доступ закрыт» stub and never reach the model. Needs one-time BotFather setup (see
  below); toggle with `ENABLE_INLINE`.
- **Chat modes**: every chat has a mode that decides the persona and how playful the bot
  is — `secretary` (the chill surfer default), `assistant` (calm helper: same skills, no
  jokes, no chime-ins, no random reactions — it still adapts via memory and the chat's
  slang), `tutor` (accuracy-first exam prep) and `dota` (schoolkid-sensei + the current-patch
  Dota base). When the bot is added to a chat, the admin gets a DM with the mode picker;
  the «Что за режимы?» button describes them all before choosing. Later: `/modes` to read
  them, `/mode <chatId>` for the same buttons, `/mode <chatId> <режим>` to set one directly.
- **Forwarded vs. written here**: the bot can tell a forwarded message from one written
  in the chat, and says so to the model («[пересланное сообщение] (источник: канал «X»)»),
  so a rule like «ничего не запоминай из пересланных» actually works — and a forwarded
  «потратил 500 на такси» is no longer read as the sender's own spend. Passive learning
  (slang + memory) skips forwards outright, since a rule can't reach those batched passes;
  set `LEARN_FROM_FORWARDS=true` to restore the old behaviour.
- **Forward batch + summary**: forward a pile of messages (text, voice, photos) and the
  bot won't answer each one — it collects them into a pack, marking every message with a
  🫡 reaction. Then either just ask («сделай саммари», «что тут важного» — in a group,
  mentioning the bot) or **tap the 🫡 reaction** on any of them to process the pack right
  away with no typing (that's also how a single forwarded voice note gets answered).
  Voice notes are transcribed as they arrive, so the summary is instant. An unclaimed
  pack quietly expires after `FORWARD_BUFFER_TTL_MINUTES` (default 10). NOTE: in groups
  Telegram only delivers reaction taps to bots that are **admins**; asking in words works
  regardless.
- **Chat recap («что тут было?»)**: the bot keeps a rolling log of what is actually said
  in a chat — every message, not just the ones addressed to it — and can summarise it on
  request: «перескажи, что было в последних 200 сообщениях», «что я пропустил», «о чём
  болтали вчера». Ask by a number of messages or by a period; the bot reads that window
  of the log and writes the recap in its usual voice, and says so when the window reaches
  further back than the log keeps. A big window (500+ messages) is handled in two tiers:
  a cheap model first compresses the older part into dense notes and only the newest
  slice stays word-for-word, so the recap really covers the whole period instead of its
  tail (`ENABLE_SUMMARY_CONDENSE=false` turns that off and falls back to truncation). The log is bounded per chat (`CHAT_LOG_KEEP_PER_CHAT`
  messages, `CHAT_LOG_RETENTION_DAYS` days), can be inspected/wiped by the admin with
  `/chatlog <chatId>` (`/chatlog <chatId> clear`), and switched off entirely with
  `ENABLE_CHAT_LOG=false`.
- **Work chats with threads («кандидаты в баги из голосовых»)**: in a forum supergroup
  the log remembers which topic every message was posted in (topic names are learned
  as messages go by), so a recap can be scoped to one thread («что было в треде QA»,
  «в этом треде») or to one channel («из голосовых»), and a FOCUSED ask («надёргай
  кандидатов в баги из голосовых за неделю») gets a list of candidates — what breaks,
  where, who said it, with a `t.me/c/…` link to each source message — instead of a
  general recap. Replies go into the thread the question came from. Photos, videos and
  «кружочки» are NOT processed when they arrive (too expensive in a busy chat): they're
  logged as references (caption, link, a cheap-to-open file id) and the bot opens one
  specific picture — or a video's preview frame — only when asked («что на том
  скрине?», `view_media`). For a chat where people talk to EACH OTHER, turn on listen-only
  with `/listen <chatId> on`: everything is logged (voice notes transcribed) silently,
  and the bot speaks ONLY on an explicit @mention or a reply to its own message — its
  name said in a voice note or typed in text, forwards and expense-looking lines are
  ignored, and it never chimes in or reacts. Needs
  privacy mode OFF (see Setup) so the bot sees every message. The log keeps up to a
  year / 50k messages per chat by default (`CHAT_LOG_RETENTION_DAYS`,
  `CHAT_LOG_KEEP_PER_CHAT`).
  You can also ask about a work chat **from your DM with the bot** («что сегодня было
  в Dev?», «какие баги накидали в рабочем чате за неделю?», or a daily DM task «каждое
  утро присылай саммари рабочего чата»). The bot answers only about chats you are a
  member of right now (checked with Telegram), and never answers about another chat
  inside a group.
- **Chat rules**: standing behaviour instructions in your own words — «все голосовые
  очищай от слов-паразитов и скидывай мне расшифровку», «отвечай короче», «без эмодзи».
  Just tell the bot («с этого момента …») and it records the rule itself, or use
  `/rules add <текст>`; they are injected into every turn as orders and apply in every
  mode. List with `/rules`, drop with `/rules del <N>` / `/rules clear`.
- **Reminders**: ask in natural language and the bot creates a scheduled task (the first
  time it asks the chat for its timezone, then reuses it). «Через час 50» is computed by
  the bot itself in the chat's timezone; «перенеси на 19:30» / «отмени напоминание про
  сушилку» move or cancel the existing task instead of adding a second one. Manage with
  `/tasks` and `/canceltask <id>`. A background scheduler fires due tasks every minute
  and posts the result back to the chat.
- **Google Calendar («что у меня завтра?») + smart reminders**: connect a calendar by its
  **secret iCal link** — Google Calendar → настройки календаря → «Интеграция календаря» →
  «Секретный адрес в формате iCal» — with `/calendar add <ссылка> [имя]` (no OAuth; the
  link is read-only by construction). The bot re-fetches the feed every
  `CALENDAR_FETCH_MINUTES`, caches the next `CALENDAR_HORIZON_DAYS` of events (recurring
  events expanded), and reminds on its own: an **evening digest** about tomorrow (with
  extra prep emphasis when something starts early — «самолёт в 7:40 → собери вещи и закажи
  такси с вечера»), a **morning digest** about today, and a ping `CALENDAR_SOON_MINUTES`
  before each event. The event list in a reminder is rendered deterministically (titles
  and times exactly as the calendar says); a cheap model adds one advice/quip line under
  it — jokey where the chat's humour is on, sober otherwise. Ask in words any time:
  «что у меня завтра?», «когда у меня самолёт?» (the `calendar_events` tool). Strictly
  per chat: a calendar's events only ever appear in the chat it was connected to (and
  never in inline answers, which land in other chats); the secret link is stored once,
  shown only masked, and a link posted in a group is deleted by the bot best-effort.
  Manage with `/calendar` / `/calendar del <id>` / `/calendar check`; admins can manage
  another chat's calendars from the DM (`/calendar <chatId> …`). Toggle with
  `ENABLE_CALENDAR`.

## Setup

1. **Create a bot** with [@BotFather](https://t.me/BotFather) → get the token.
   - To let the bot auto-detect expense messages in groups, disable privacy mode:
     BotFather → `/setprivacy` → your bot → **Disable**. (Otherwise it only sees
     commands, @mentions, and replies.) The same is needed for chat recaps — a bot
     that can't see the messages can't log them.
   - **Inline mode is OFF by default** — leave it disabled in BotFather (`/setinline`
     → Disable): while it is on, every message that starts with `@бот` turns into an
     inline popup, which gets in the way of pinging the bot in a group.
   - Only if you want **inline mode** (`@бот вопрос` from any chat; also set
     `ENABLE_INLINE=true`): BotFather → `/setinline`
     (set a placeholder, e.g. «спроси секретаря…») **and** `/setinlinefeedback` →
     **Enabled (100%)**. The feedback part is not optional: the bot answers by
     editing a placeholder message after you pick the card, and without feedback
     Telegram never tells it the card was picked — the «⏳ думаю» would hang
     forever.
2. **Find your Telegram numeric id** (e.g. via [@userinfobot](https://t.me/userinfobot)
   or the bot's `/whoami`). This is the admin.
3. **Get an Anthropic API key** at https://console.anthropic.com.
4. Copy `.env.example` → `.env` and fill it in.

### Run locally

```bash
npm install
npm run dev      # watch mode
# or
npm run build && npm start
```

### Run with Docker

```bash
docker build -t secretary-bot .
docker run --env-file .env -v "$(pwd)/data:/app/data" secretary-bot
```

The SQLite database lives in `./data` (mounted as a volume).

### Configuration (`.env`)

| Variable | Required | Default | Notes |
|---|---|---|---|
| `BOT_TOKEN` | yes | — | From @BotFather |
| `ANTHROPIC_API_KEY` | yes (unless `LLM_PROVIDER=openai`/`deepseek`) | — | Claude API key (on `deepseek` it is the default fallback for photos/PDFs and outages) |
| `ADMIN_TELEGRAM_ID` | yes | — | Admin's numeric Telegram id |
| `ANTHROPIC_MODEL` | no | `claude-sonnet-5-5` | Model id. Adaptive thinking is on for every turn; per-call token usage is logged as `assistant usage` |
| `ANTHROPIC_EFFORT` | no | model default (`high` on Sonnet 5.5) | How hard the main model thinks: `low`/`medium`/`high`/`xhigh`/`max`. Set it as a GitHub Variable; the deploy passes it through |
| `LLM_PROVIDER` | no | `anthropic` | `openai` runs EVERY model call (dialogue, scheduled tasks, chime, inline, calendar advice and all hidden passes) on the OpenAI Responses API with the same prompts, context and tools. Needs `OPENAI_API_KEY`; `ANTHROPIC_API_KEY` is then optional. Set as a GitHub Variable. `deepseek` does the same on DeepSeek's Anthropic-compatible endpoint (needs `DEEPSEEK_API_KEY`, see below) |
| `OPENAI_ASSISTANT_MODEL` | no | `gpt-6.2-sol` | Dialogue model on `openai` (stands in for `ANTHROPIC_MODEL`) |
| `OPENAI_PRECISE_MODEL` | no | `gpt-6.3-astra` | Precise tier on `openai` — the calendar digest advice (stands in for `ANTHROPIC_PRECISE_MODEL`/`ANTHROPIC_CALENDAR_MODEL`) |
| `OPENAI_CHEAP_MODEL` | no | `gpt-6-luna` | Every hidden pass on `openai` (memory, lexicon, episodes, profiles, condense, classifier, watch verdicts, reconcile) |
| `OPENAI_ASSISTANT_EFFORT` / `OPENAI_PRECISE_EFFORT` / `OPENAI_CHEAP_EFFORT` | no | `medium` / `medium` / `low` | Reasoning effort per tier: `none\|minimal\|low\|medium\|high\|xhigh` (`none` omits the field) |
| `DEEPSEEK_API_KEY` | on `deepseek` | — | DeepSeek key (GitHub Secret). Also pays for web search there |
| `DEEPSEEK_ASSISTANT_MODEL` / `DEEPSEEK_PRECISE_MODEL` / `DEEPSEEK_CHEAP_MODEL` | no | `deepseek-v4-pro` / `deepseek-v4-pro` / `deepseek-flash` | Tier models on `deepseek`: dialogue / calendar advice / every hidden pass |
| `DEEPSEEK_VISION_MODEL` | no | `deepseek-flash` | Model for turns with a picture (V4.1 Flash is multimodal, Pro is text-only). `off` → photo turns go to the fallback (a PDF always does) |
| `DEEPSEEK_THINKING` | no | `true` | Thinking on the dialogue/precise tiers (hidden passes never think) |
| `DEEPSEEK_FALLBACK` | no | `auto` | Who takes photo/PDF turns and DeepSeek outages: `auto` (Claude if `ANTHROPIC_API_KEY`, else OpenAI if `OPENAI_API_KEY`) \| `anthropic` \| `openai` \| `none` (media becomes a note, an outage an error) |
| `DEEPSEEK_SEARCH` | no | `true` | On `deepseek`, `web_search` runs on DeepSeek Search + Fetch (billed per successful request) instead of Claude's server search |
| `OPENAI_API_KEY` | no | — | Enables voice-message transcription (OpenAI audio API); unset → voice notes ignored unless the backup below is set |
| `TRANSCRIBE_FALLBACK_BASE_URL` | no | — | Backup speech-to-text: any OpenAI-compatible `/audio/transcriptions` server, tried when OpenAI fails. The deploy sets it to the local whisper container when `ENABLE_LOCAL_WHISPER=true` |
| `TRANSCRIBE_FALLBACK_MODEL` / `TRANSCRIBE_FALLBACK_API_KEY` | no | `Systran/faster-whisper-small` / — | Model and (optional) key for the backup server |
| `TRANSCRIBE_TIMEOUT_MS` / `TRANSCRIBE_FALLBACK_TIMEOUT_MS` | no | `60000` / `180000` | Per-attempt caps, so a hung OpenAI reaches the backup |
| `ENABLE_LOCAL_WHISPER` | no (deploy) | — | GitHub Variable: `true` starts the `whisper` compose service (faster-whisper on CPU, ~1–1.5 GB RAM for `small`) and points the backup at it |
| `OPENAI_TRANSCRIBE_MODEL` | no | `gpt-transcribe` | Transcription model |
| `OPENAI_BASE_URL` | no | `https://api.openai.com/v1` | Override for an OpenAI-compatible endpoint |
| `ENABLE_HUMOR` | no | `false` | Add humour directly in ordinary dialogue. Also enables optional rewrites for scheduled tasks and spending digests. Needs `OPENAI_API_KEY` |
| `OPENAI_HUMOR_MODEL` | no | `gpt-6.2-sol` | Model used for the humorizer pass (and the expense quip). Set to a cheaper model (e.g. `gpt-5-mini`) to cut cost |
| `OPENAI_REASONING_EFFORT` | no | `low` | Reasoning effort sent to the humorizer/quip model. gpt-5-family models reason before answering by default (the reason the pass felt far slower than Claude); `low` keeps it quick while still doing a real rewrite (`minimal` came out lazy — near-verbatim). Use `none` to omit the field for non-reasoning models (e.g. gpt-4o-mini). One of `none\|minimal\|low\|medium\|high` |
| `OPENAI_HUMOR_TIMEOUT_MS` | no | `20000` | Hard cap (ms) on a single humorizer/quip OpenAI call; on timeout the humorizer falls back to the original text and the quip is skipped |
| `ENABLE_EXPENSE_QUIP` | no | `true` | Append a short OpenAI joke to the "✅ Записано" confirmation after an expense is confirmed (display-only, added post-write, so it can't corrupt amounts/names). Needs `OPENAI_API_KEY`; reuses `OPENAI_HUMOR_MODEL` |
| `DEFAULT_CURRENCY` | no | `EUR` | ISO 4217, used when unstated |
| `DATABASE_PATH` | no | `./data/bot.sqlite` | SQLite file |
| `LOG_LEVEL` | no | `info` | pino level |
| `PENDING_TTL_MINUTES` | no | `30` | Preview expiry |
| `CONVERSATION_HISTORY_LIMIT` | no | `20` | Turns kept as context |
| `CONVERSATION_HISTORY_MAX_AGE_HOURS` | no | `12` | Drop dialogue history older than this so old tangents expire |
| `ENABLE_WEB_SEARCH` | no | `true` | Needs outbound internet |
| `ENABLE_INLINE` | no | `false` | Inline mode: `@бот вопрос` in any chat answers as it would in the asker's DM. OFF by default — with inline enabled in BotFather, any message that starts with `@бот` turns into an inline popup, which gets in the way of pinging the bot in a group. To use it: `ENABLE_INLINE=true` + BotFather `/setinline` + `/setinlinefeedback` at 100%; whitelisted users only |
| `DEFAULT_TIMEZONE` | no | `UTC` | IANA fallback for reminders until a chat sets its own (just tell the bot «я во Вьетнаме» / «мой часовой пояс — Бали» and it switches the chat's clock itself) |
| `ENABLE_LEXICON` | no | `true` | Learn the chat's slang from messages and reuse it |
| `ANTHROPIC_LEXICON_MODEL` | no | `claude-haiku-5-5` | Cheap model for the extraction batches |
| `LEXICON_BATCH_SIZE` | no | `30` | Extract after this many buffered messages… |
| `LEXICON_MAX_AGE_HOURS` | no | `24` | …or once the oldest is this old, whichever first |
| `LEXICON_MAX_TERMS` | no | `40` | Learned terms fed back into context |
| `ENABLE_FORWARD_BUFFER` | no | `true` | Collect forwarded messages into a per-chat pack (🫡-marked) instead of reacting to each; `false` = old per-message behaviour |
| `FORWARD_BUFFER_TTL_MINUTES` | no | `10` | How long an unclaimed pack waits (sliding from the last forward) before quietly expiring |
| `FORWARD_BUFFER_MAX` | no | `50` | Max messages kept per pack (the pack lands in one LLM turn) |
| `LEARN_FROM_FORWARDS` | no | `false` | Let passive learning (slang + memory) read **forwarded** messages too. Off by default: a forward is someone else's words about someone else's life |
| `ENABLE_CHAT_LOG` | no | `true` | Keep a rolling per-chat log of every message (incl. the ones the bot never answers) so it can recap what was said. `false` = nothing is recorded and the `summarize_chat` tool disappears |
| `CHAT_LOG_KEEP_PER_CHAT` | no | `50000` | Max messages kept per chat (~15 MB of SQLite at the cap; costs no tokens) |
| `CHAT_LOG_RETENTION_DAYS` | no | `365` | Drop logged messages older than this |
| `SUMMARY_DEFAULT_MESSAGES` | no | `200` | How many messages a recap reads when no count/period is named |
| `SUMMARY_MAX_MESSAGES` | no | `1000` | Ceiling on one recap |
| `SUMMARY_CHAR_BUDGET` | no | `14000` | How much transcript may reach the main model **verbatim**; a bigger window goes through the compression pass below |
| `ENABLE_SUMMARY_CONDENSE` | no | `true` | For a window that doesn't fit verbatim, compress the older part with a cheap model and keep only the newest slice word-for-word. `false` = plain oldest-first truncation |
| `ANTHROPIC_SUMMARY_MODEL` | no | `claude-haiku-5-5` | Cheap model used only for that compression (never for the recap itself) |
| `SUMMARY_TAIL_CHAR_BUDGET` | no | `6000` | Newest slice kept verbatim inside a compressed recap |
| `SUMMARY_CONDENSE_CHUNK_CHARS` | no | `20000` | Transcript per compression call |
| `SUMMARY_CONDENSE_MAX_CHUNKS` | no | `8` | Max compression calls per recap (they run in parallel); chunk × max is how far back one recap can reach |
| `CHAT_RULES_MAX` | no | `30` | Max standing chat rules per chat (they go into every turn's context) |
| `ENABLE_CALENDAR` | no | `true` | Google-Calendar connection by secret iCal link: cached events, the `calendar_events` tool and the automatic smart reminders |
| `CALENDAR_FETCH_MINUTES` | no | `30` | How often each connected feed is re-fetched |
| `CALENDAR_FETCH_TIMEOUT_MS` | no | `20000` | Hard cap (ms) on one feed fetch |
| `CALENDAR_HORIZON_DAYS` | no | `14` | How far ahead events are cached (and how far «что у меня …» can see) |
| `CALENDAR_CONTEXT_EVENTS` | no | `5` | Upcoming events shown in the assistant context per turn (the tool reads the full window) |
| `CALENDAR_EVENING_HOUR` | no | `21` | Chat-local hour of the «завтра у тебя …» digest |
| `CALENDAR_MORNING_HOUR` | no | `8` | Chat-local hour of the «сегодня у тебя …» digest |
| `CALENDAR_EARLY_HOUR` | no | `10` | An event starting before this hour counts as **early** — the evening digest leans into prep advice |
| `CALENDAR_SOON_MINUTES` | no | `60` | Minutes before a timed event to send the «скоро …» ping |
| `CALENDAR_SOON_TRAVEL_MINUTES` | no | `180` | The same ping for **travel** events (flight/train/airport-shaped titles, detected deterministically): they need a runway — a flight pinged 60 min before departure is a missed flight |
| `CALENDAR_MAX_PER_CHAT` | no | `4` | Connected calendars per chat |
| `ANTHROPIC_PRECISE_MODEL` | no | `claude-opus-5-5` | The «precise» tier for user-facing text where a wrong detail costs more than the tokens (calendar digest advice). Tiny volume, strongest model |
| `ANTHROPIC_CALENDAR_MODEL` | no | = `ANTHROPIC_PRECISE_MODEL` | Model that writes the advice/quip block under a reminder (the event list itself is deterministic). Set only to override the precise tier for this one use |
| `ENABLE_FLIGHTS` | no | `true` | Flight tools: `flight_status` («проверь статус рейса K6829») and `watch_flight` («следи за рейсом, напиши если отменят/перенесут» — the bot polls the flight and posts on cancel/reschedule/gate/boarding/takeoff/landing; list with `/flight`). Both appear only when a feed key is set (`AERODATABOX_API_KEY`, `AEROAPI_KEY` or `AVIATIONSTACK_API_KEY`) |
| `AERODATABOX_API_KEY` | no | — | **Preferred provider**: AeroDataBox — the only feed with real *Boarding/GateClosed* statuses (where the airport publishes them); free tier 600 units/mo, Pro ~$5/mo. Wins over the other two when set; if it fails (lapsed subscription, timeout) the request falls through to the next configured feed |
| `AERODATABOX_BASE_URL` | no | `https://prod.api.market/api/v1/aedbx/aerodatabox` | Marketplace gateway; a RapidAPI subscription would use `https://aerodatabox.p.rapidapi.com` |
| `AERODATABOX_KEY_HEADER` | no | `x-api-market-key` | Auth header of the marketplace (`X-RapidAPI-Key` on RapidAPI) |
| `AEROAPI_KEY` | no | — | Second priority: FlightAware AeroAPI, pay-per-query with no monthly minimum and a $5/mo free usage allowance on the Personal tier |
| `AEROAPI_BASE_URL` | no | `https://aeroapi.flightaware.com/aeroapi` | AeroAPI endpoint override |
| `AVIATIONSTACK_API_KEY` | no | — | Fallback provider: free key from aviationstack.com. Mind the quota: every watch poll is one request (hourly ≈ 24/day; the free tier is ~100/month) |
| `AVIATIONSTACK_BASE_URL` | no | `http://api.aviationstack.com/v1` | The free plan is HTTP-only; switch to `https://` on a paid plan |
| `FLIGHT_WATCH_INTERVAL_MINUTES` | no | `60` | **Fallback** flight-watch poll pace, used only while no departure time is known. Otherwise pacing is adaptive: 6h/3h/1h/30m/15m as departure nears (a reschedule moves the window along); in the air the watch sleeps until expected arrival −10% (flights often land early), then a 10-min landing watch |
| `FLIGHT_WATCH_MAX_PER_CHAT` | no | `4` | Active flight watches per chat |
| `FLIGHT_WATCH_EXPIRES_HOURS` | no | `48` | Lifetime of an undated flight watch (a dated one lives until its date + 2 days) |
| `FLIGHT_DELAY_NOTIFY_MINUTES` | no | `10` | Departure/arrival moves smaller than this are jitter, not a notification (small moves accumulate until they cross it) |
| `ENABLE_FOOD` | no | `true` | Calorie diary: the `log_food` / `food_report` tools (meals by voice/photo/words, estimated kcal + БЖУ, daily goal, stats) and `/food` |
| `ENABLE_SLANG` | no | `true` | Use chat vocabulary in live dialogue and a guarded vocabulary pass for tool and money answers. Independent of `ENABLE_HUMOR`. Needs `OPENAI_API_KEY`. Per chat: `/slang on\|off` |

## In-chat setup

1. `/request` (each non-admin user) → admin approves via the inline buttons.
2. `/group <invite-code>` — connect the chat to a Splid group (the invite code from the
   Splid app). The group id is cached.
3. `/members` — see the Splid roster.
4. `/link <name|initials>` — link your Telegram account to a Splid member (admins can
   link others by replying to their message). The sender must be linked to be the
   default payer.

Then just talk:

- `я потратил 500 за такси за меня и Колю` → preview → ✅ → written to Splid.
- send a **photo of a receipt** (optionally with a caption) → preview → ✅.
- send a **voice message** (“потратил 500 за такси”) → transcribed → preview → ✅
  (needs `OPENAI_API_KEY`).
- `/remember у нас поездка в Бали` then `@bot где корт поближе?`

### Record a group expense from the owner's DM

The configured owner (`ADMIN_TELEGRAM_ID`) can describe a shared purchase
in a private message or voice note. No command is required. For example,
“В общак ещё поездка на метро, с меня 500” or “90 EUR 1/3 я 2/3 Лис”.
Pick a linked group, check the amount, payer and split, then tap **✅ Записать**.
Reply to the preview to correct it. The selected group's currency, roster,
aliases and `/link` mapping apply. If the message omits the payer, the
linked sender pays. A missing title defaults to “Трата”. Only the confirmed
expense goes to Splid.
The bot keeps the conversation in the DM. Forwarded messages and ordinary
diary entries do not trigger this shortcut.

Explicit commands and structured amounts with named fractions can open the
picker directly. For free-form requests the assistant can ask Telegram to
open the same picker. The tool takes no arguments. After selection, the bot
uses the original message or transcript and the selected group's roster.

For several purchases, start with “Запиши”, list one amount and description
per line, then give the common payer and split. For example, “Платил я, делим
1/3 я 2/3 на Сашу”. Pick the group once and confirm or edit each draft separately.
If only one currency is specified, it applies to the whole list.

## People and Splid nicknames

Each Telegram group has its own directory. In a connected group, write
`@bot запомни, Рыжий это Степан`, `/remember Рыжий это Степан` or
`/alias Рыжий = Степан Иванов`. Use a unique name from `/members`.
`/link Рыжий` links your Telegram account to the same person. A nickname
works in conversation, for payer and participant hints, and in uneven splits.
Common Russian case forms such as «за Рыжего» are matched conservatively.

- `/aliases` lists bindings and suggestions. To confirm a suggestion, use
  `/alias Рыжий = Степан Иванов`. If two people have the very same name,
  use unique initials or distinguish the names in Splid.
- `/unalias Рыжий`, «забудь кличку Рыжий» or `/forget N` for the corresponding
  memory item removes the binding. Remove an existing alias before reassigning it.
  A full `/forget` also clears nickname bindings. It doesn't edit recorded expenses.
- Correcting a preview with one unknown name teaches the bot when exactly one
  member joins the corresponding role and the other role stays unchanged.

Migration 041 attaches pre-existing aliases to memory items. At startup and
when the roster is fetched, the bot checks new and edited facts. Only direct,
standalone explicit statements with an unambiguous roster match are imported
automatically. Passive extractions and conflicting candidates need confirmation.
This doesn't mine raw chat logs, journal entries or profile prose. An offline
provider leaves the queue for the next successful fetch.

Cards are composed at read time from the current roster, confirmed aliases,
Telegram links, per-user facts and profile summaries. Expense turns only receive
roster names, initials and confirmed aliases. A rename follows the Splid ID.
Switching Splid groups expires old previews and clears old Telegram bindings.
Facts stay in the chat. Confirm nicknames again and run `/link` in the new group.

## Restaurant ratings in groups

Each group has its own restaurant history in the existing SQLite database.
Migration 039 runs at startup. Any group member can start a poll, fill in
their own ballot and manage polls they created, even without Splid, group
trust or personal approval. Looking up the rankings with `/restaurants`
and using the general assistant still require normal bot access.

1. Send `@bot сходили в ресторан «Маяк», давай его запишем` or `/restaurant Маяк`.
   With no name, the bot asks for one. Reply directly with the name.
   For participants without general access, explicit pings like this one
   and `@bot запиши ресторан Маяк` are handled locally without a model call.
2. Each diner taps **Оценить**. The bot posts an individual form in the group,
   editable only by that person's Telegram account. Rate overall impression,
   service, uniqueness, taste and interior from 1 to 5. Reply to your form with
   a public comment of up to 1,000 characters or tap **Без комментария**.
   **Мои оценки** shows your scores. You can revise them before the poll closes.
3. After the first submission, the organizer or a bot administrator for this
   group can tap **Завершить** or wait for more diners. If someone is still
   filling out a form, the bot asks before closing with just the submitted forms.
   Cancelled and open visits never count.
4. `/restaurants` lists the standings and open polls. `/restaurants Маяк` shows
   category averages and signed comments. Repeating `/restaurant Маяк` resumes
   the open visit, including after a restart. If a guest requests another
   member's open poll, the bot points back to the original message and keeps
   its controls in place. Once it closes, the same command
   starts the next visit. Names ignore case and extra spaces. Include a branch
   or address to distinguish locations.

Every submitted form has equal weight across visits. The score is the mean of
the five category averages. Sorting uses the unrounded score, then the number
of forms (higher first), then the normalized name. Only display values are rounded.
For example, one diner giving all 5s and another giving all 4s yield 4.50 out of 5.

## Commands

`/start` `/help` `/request` · admin: `/approve <id>` `/deny <id>` · `/group <code>`
`/members` `/link …` `/whoami` · memory: `/memory` `/remember <text>` `/forget`
· reminders: `/tasks` `/canceltask <id>` · calendar: `/calendar` (`/calendar add <ics-url> [имя]`, `/calendar del <id>`, `/calendar check`)
· restaurants — `/restaurant <name>` · `/restaurants [name]`
· calorie diary: `/food` (`/food вчера|week|month`, `/food 28.09`, `/food 01.09-15.09`, `/food goal 2000`, `/food note была тренировка`)
· lexicon: `/slang` (`/slang clear`, `/slang on|off`)
· expense dictionary: `/trata` (`/trata <word>`, `/trata clear`)
· chat log: admin `/chatlog <chatId>` (`/chatlog <chatId> clear`)

## Architecture

```
bot/        grammY handlers, triggers, auth gate, preview/confirm flow
llm/        Claude assistant (tool-use router): record_expense | remember | schedule_task | manage_task | web_search
scheduler.ts  background runner: fires due reminders/tasks every minute
core/       provider-agnostic types + ExpenseProvider interface + registry + resolver
providers/  splid/  (the ONLY place splid-js is imported)
db/         better-sqlite3 + migrations + repos
```

The expense write path is a side-effecting tool gated behind a human confirmation:
the model only *proposes* an expense; the user confirms before it is saved. Splid lives
behind `ExpenseProvider` — add a file under `providers/` and register it in
`core/registry.ts` to support another target.

> **Note:** Splid has no official API; this uses the unofficial
> [`splid-js`](https://github.com/LinusBolls/splid-js) client (group invite code →
> group id, no account). It may change — which is exactly why it's isolated behind the
> provider interface.

## Tests

```bash
npm test
```

Covers money conversion, the Splid mapping, hint resolution, the parse schema, and the
group trigger rules.

## Deployment notes

Runs as a single long-polling process (no public HTTPS/webhook needed). grammY supports
webhooks with the same handlers if you later want to scale.

## Recipe wishlist in Telegram forum topics

1. Deploy the site endpoint first. Set the same random `RECIPE_DRAFT_TOKEN` in both repositories' Actions secrets (generate once with `openssl rand -hex 32`). Set the bot's `RECIPE_SITE_URL` Actions variable to the HTTPS origin. It also needs the existing `OPENAI_API_KEY` secret regardless of the main assistant provider. For local setup use the equivalent environment variables.
2. Allow the bot to see ordinary Telegram messages. Make it a group admin or disable privacy mode in BotFather and re-add the bot. Existing access rules still apply. Use a trusted group for all members to participate. Listen-only mode disables the wishlist.
3. A bot manager runs `/recipes on` inside a dedicated topic. Use `/recipes` for status, `/recipes style …` for up to 3000 characters of shared preferences, `/recipes reset` for the default restaurant style, and `/recipes off` to stop. See the [Russian prompt for creating a preset](RECIPE-PRESET.md).
4. Write “Ризотто с трюфелем”. Reply to the idea, draft link or clarification to continue. “Чем заменить вино?” asks a question. “Замени на бульон” revises the same URL. Everyone with bot access in the original topic can collaborate. **All drafts are public.** The site lists them as candidates for the main catalogue at `/recipes/drafts`, linked from `/recipes` in Telegram. Disabling the topic leaves existing drafts visible.

The cheap OpenAI tier filters candidate text messages in enabled topics. If the filter fails, the bot explains how to retry. Any participant with bot access can also send `/recipes new Ризотто с трюфелем` to start a separate draft directly. This uses only the text after `new`, even when sent as a reply.

Each accepted request goes to `RECIPE_MODEL` (defaults to `OPENAI_PRECISE_MODEL`) with `RECIPE_EFFORT` (default `high`). Both are optional Actions variables. If OpenAI reports `insufficient_quota`, the current step and subsequent recipe requests use the bot's configured DeepSeek or Anthropic provider for 15 minutes. The next request then tries OpenAI again. With `LLM_PROVIDER=openai`, there is no second provider. Ordinary rate limits don't trigger a provider change.

The bot stores requests, replies and draft IDs in SQLite. The provider receives the original brief, up to eight recent turns on that dish, the topic preset and current recipe. All proposed writes require an independent review pass and local schema validation. Draft writes send the structured recipe and revision to the site. Model checks cannot guarantee food safety or a tested result.

### Voting and publication

Deploy the matching site API before updating Secretary. Both use the existing site URL and draft token. Migration 042 runs automatically. The new actions run in an enabled recipe topic under the usual bot access rules, without a model call.

- Tap **Оценить** on a draft or reply with `/recipes rate`. This also works for older messages without buttons. To vote on any draft from the site, send `/recipes rate` followed by its site URL or `draft-<uuid>` slug. A link grants no permission to edit or promote a draft in another topic. For a published recipe, use `/recipes rate` to choose from the catalogue, or add its name, URL or slug, e.g. `/recipes rate tiramisu`.
- Each participant opens a personal form in the topic. All four scores range from 1 to 5. Higher difficulty means harder to cook or harder to source ingredients. Higher taste vs. effort means the work paid off. The last score is the overall rating. Submitting the fourth score completes the ballot. Participants can change their answers until the poll closes.
- Repeating the command resumes the open poll in the topic. The organizer or a bot manager can cancel it or close it after one completed ballot. Only completed ballots in closed polls count. Starting again after closing creates a separate poll.
- `/recipes rating` links to `/recipes/rating`. The site combines all topics and ranks recipes by mean overall score, weighting each ballot equally. As soon as a closed poll syncs, the ranking links to the full draft and shows its **Черновик** label and scores.
- A supreme bot admin can tap **Опубликовать** or reply to a draft with `/recipes publish`. Confirm the reviewed version to add the recipe to the public catalogue and keep its scores. A stale confirmation requires another review. The old link redirects to the public recipe and Telegram can no longer edit it.

The site receives a random poll UUID, recipe slug, ballot count and four sums. User IDs, chat IDs and individual forms stay in the bot database. The bot retries unsent results every minute, including after restarts. The same poll ID prevents duplicate counting.
