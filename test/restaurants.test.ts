import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message, Update, UserFromGetMe } from 'grammy/types';
import type { Transformer } from 'grammy';
import { buildBot } from '../src/bot/bot.js';
import { isChatTrusted, setChatTrusted } from '../src/db/repos/chatSettings.repo.js';
import { addChatAdmin } from '../src/db/repos/chatAdmin.repo.js';
import { ensureAdmin, getUser } from '../src/db/repos/users.repo.js';
import { closeDb } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import {
  openVisit, restaurantRatings, reviewForUser, visitProgress,
} from '../src/db/repos/restaurant.repo.js';
import { runAssistant } from '../src/llm/assistant.js';
import { logger } from '../src/logger.js';

const create = vi.hoisted(() => {
  Object.assign(process.env, {
    BOT_TOKEN: 'test', ANTHROPIC_API_KEY: 'test', ADMIN_TELEGRAM_ID: '99',
    DATABASE_PATH: ':memory:', LOG_LEVEL: 'error', ENABLE_LEXICON: 'false',
    ENABLE_MEMORY: 'false', ENABLE_CHIME: 'false',
  });
  return vi.fn();
});
vi.mock('../src/llm/client.js', () => ({ getAnthropic: () => ({ messages: { create } }) }));

const group = -100123;
const me = { id: 987, is_bot: true, username: 'secretary_bot', first_name: 'Secretary' } as UserFromGetMe;
const from = (id: number) => ({ id, is_bot: false, first_name: id === 1 ? 'Аня' : 'Борис' });

// Drive the real grammY middleware, auth, router and SQLite. Only the two
// network boundaries are fake. Snapshot messages like Telegram does, so we
// can replay an old button even after an edit.
function telegram(groupType: 'group' | 'supergroup' = 'supergroup', lastId = 0) {
  const chat = (id: number) => ({ id, type: id < 0 ? groupType : 'private', title: 'Группа' });
  const bot = buildBot('test');
  bot.botInfo = me;
  const messages = new Map<number, Message.TextMessage>();
  let seq = lastId;
  let callbackText = '';
  let failEdit = false;
  type Payload = Partial<Message.TextMessage> & { chat_id?: number };
  bot.api.config.use((async (_prev: unknown, method: string, payload: Payload) => {
    if (method === 'answerCallbackQuery') callbackText = payload.text ?? '';
    if (method === 'sendMessage' || method === 'editMessageText' || method === 'editMessageReplyMarkup') {
      if (failEdit && method === 'editMessageText') {
        failEdit = false;
        throw new Error('message deleted');
      }
      const id = method === 'sendMessage' ? ++seq : payload.message_id!;
      const msg = {
        ...(messages.get(id) ?? { date: 1, chat: chat(Number(payload.chat_id)), from: me,
          is_topic_message: true, message_thread_id: payload.message_thread_id }),
        ...payload, message_id: id, reply_markup: payload.reply_markup,
      } as Message.TextMessage;
      expect(msg.text.length).toBeLessThanOrEqual(4096);
      messages.set(id, msg);
      return { ok: true, result: msg };
    }
    return { ok: true, result: true };
  }) as Transformer);
  function latest() {
    return [...messages.values()].at(-1)!;
  }
  async function send(user: number, text: string, replyTo?: Message, chatId = group, extra: Partial<Message> = {}) {
    const first = text.split(' ')[0]!.replace(/[,!:]$/, '');
    const type = first.startsWith('/') ? 'bot_command' : first.startsWith('@') ? 'mention' : null;
    await bot.handleUpdate({ update_id: ++seq, message: {
      message_id: seq, date: 1, chat: chat(chatId), from: from(user), text,
      is_topic_message: true, message_thread_id: 31, reply_to_message: replyTo,
      entities: type ? [{ type, offset: 0, length: first.length }] : [], ...extra,
    } } as Update);
    return latest();
  }
  async function tap(user: number, target: Message | number, data: string) {
    callbackText = '';
    await bot.handleUpdate({ update_id: ++seq, callback_query: {
      id: String(seq), chat_instance: 'group', from: from(user), data,
      message: typeof target === 'number' ? messages.get(target)! : target,
    } } as Update);
    return callbackText;
  }
  async function join(user: number, survey: number) {
    await tap(user, survey, 'rest:join');
    return latest().message_id;
  }
  async function scores(user: number, ballot: number, value: number) {
    for (let i = 0; i < 5; i++) await tap(user, ballot, `rest:score:${i}:${value}`);
  }
  return { bot, messages, send, tap, join, scores, latest, failEdit: () => { failEdit = true; } };
}

beforeEach(() => {
  create.mockReset();
  migrate();
  setChatTrusted(group, true);
});
afterEach(closeDb);
afterEach(() => vi.restoreAllMocks());

describe('restaurant join diagnostics', () => {
  it('distinguishes a blocked tap, missing keyboard, stale card and successful delivery without identifiers', async () => {
    const tg = telegram();
    const survey = await tg.send(1, '/restaurant Test');
    const info = vi.spyOn(logger, 'info');
    const stages = () => info.mock.calls.filter(([, msg]) => msg === 'restaurant join').map(([data]) => data);
    const expected = (...names: string[]) => names.map(stage => ({ stage }));
    setChatTrusted(group, false);
    expect(await tg.tap(2, { ...survey, from: from(1) }, 'rest:join')).toBe('Нет доступа.');
    expect(stages()).toEqual(expected('received', 'auth_check', 'denied'));
    info.mockClear();
    expect(await tg.tap(2, { ...survey, reply_markup: undefined }, 'rest:join')).toContain('устарела');
    expect(stages()).toEqual(expected('received', 'auth_check', 'routed', 'missing_keyboard', 'acknowledged'));
    ensureAdmin(99);
    const current = await tg.send(99, '/restaurant Test');
    info.mockClear();
    await tg.tap(2, survey, 'rest:join');
    expect(stages()).toContainEqual({ stage: 'missing_survey' });
    info.mockClear();
    const ballot = await tg.join(2, current.message_id);
    expect(stages()).toEqual(expected('received', 'auth_check', 'routed', 'active_survey',
      'acknowledged', 'sending', 'sent', 'saved'));
    info.mockClear();
    await tg.tap(2, ballot, 'rest:score:0:5');
    expect(stages()).toEqual([]);
  });

  it('logs the failure category without the Telegram error description or request payload', async () => {
    const tg = telegram();
    const survey = await tg.send(1, '/restaurant Test');
    const warn = vi.spyOn(logger, 'warn');
    const error = vi.spyOn(logger, 'error');
    tg.bot.api.config.use(async (prev, method, payload, signal) =>
      method === 'sendMessage'
        ? { ok: false, error_code: 403, description: 'Forbidden: confidential text' }
        : prev(method, payload, signal));
    await tg.tap(2, survey, 'rest:join').catch(err => tg.bot.errorHandler(err));
    expect(warn.mock.calls).toEqual([[{ stage: 'failed', reason: 'forbidden' }, 'restaurant join']]);
    expect(error).not.toHaveBeenCalled();
    expect(visitProgress(openVisit(group, 'Test')!).total).toBe(0);
  });
});

describe('restaurant participation without general bot access', () => {
  beforeEach(() => {
    ensureAdmin(99);
    setChatTrusted(group, false);
  });

  it('accepts a single guest on an existing basic-group poll after a bot restart', async () => {
    const survey = await telegram('group').send(99, '/restaurant Соло');
    const tg = telegram('group', survey.message_id);
    tg.messages.set(survey.message_id, survey);
    const id = await tg.join(1, survey.message_id);
    expect(tg.messages.get(id)?.text).toContain('Общее впечатление');
    await tg.scores(1, id, 5);
    await tg.tap(1, id, 'rest:skip');
    await tg.tap(99, survey, 'rest:finish');
    expect(restaurantRatings(group)).toMatchObject([{ reviews: 1, score: 5 }]);
  });

  it('lets two guests resume, score, comment, revise and skip on an existing poll without granting access', async () => {
    const tg = telegram();
    const id = (await tg.send(99, '/restaurant Маяк')).message_id;
    const visit = openVisit(group, 'Маяк')!;
    const draft = await tg.join(1, id);
    await tg.tap(1, draft, 'rest:score:0:1');
    const a = await tg.join(1, id);
    expect(tg.messages.get(a)?.text).toContain('Обслуживание');
    const b = await tg.join(2, id);
    await tg.tap(1, a, 'rest:back:1');
    await tg.scores(1, a, 5);
    await tg.scores(2, b, 3);
    expect(await tg.tap(1, a, 'rest:mine')).toContain('Вкус — 5');
    await tg.send(1, 'Отлично', tg.messages.get(a));
    await tg.tap(1, a, 'rest:back:6');
    await tg.tap(1, a, 'rest:keep');
    await tg.tap(2, b, 'rest:skip');
    expect(visitProgress(visit)).toEqual({ total: 2, ready: 2 });
    expect(reviewForUser(visit, 1)?.comment).toBe('Отлично');
    expect(reviewForUser(visit, 2)?.comment).toBeNull();
    await tg.tap(99, id, 'rest:finish');
    expect(restaurantRatings(group)).toMatchObject([{ reviews: 2, score: 4 }]);
    expect(await tg.tap(1, a, 'rest:back:6')).toContain('закрыт');
    expect(await tg.tap(1, a, 'rest:mine')).toContain('закрыт');
    expect(isChatTrusted(group)).toBe(false);
    expect(getUser(1)).toBeUndefined();
    expect(getUser(2)).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });

  it('lets a guest create, rate and close a basic-group poll without granting bot access', async () => {
    const tg = telegram('group');
    const id = (await tg.send(1, '/restaurant@secretary_bot Маяк')).message_id;
    expect(openVisit(group, 'Маяк')).toMatchObject({ author_id: 1, message_id: id });
    expect(await tg.tap(1, id, 'rest:finish')).toContain('хотя бы одна');
    const ballot = await tg.join(1, id);
    await tg.scores(1, ballot, 5);
    await tg.send(1, 'Отлично', tg.messages.get(ballot));
    await tg.join(2, id);
    await tg.tap(1, id, 'rest:finish');
    expect(tg.messages.get(id)?.text).toContain('Ещё заполняют');
    expect(await tg.tap(2, id, 'rest:confirm-finish')).toContain('автор');
    await tg.tap(1, id, 'rest:resume');
    await tg.tap(1, id, 'rest:finish');
    await tg.tap(1, id, 'rest:confirm-finish');
    expect(tg.latest().text).toContain('Отлично');
    expect(restaurantRatings(group)).toMatchObject([{ reviews: 1, score: 5 }]);
    expect(isChatTrusted(group)).toBe(false);
    expect(getUser(1)).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });

  it('accepts a name reply and keeps another participant from moving or cancelling the poll', async () => {
    const tg = telegram();
    const prompt = await tg.send(1, '/restaurant');
    expect(prompt.text).toContain('Как называется ресторан');
    const first = await tg.send(1, '«Маяк»', prompt);
    const existing = await tg.send(2, '/restaurant МАЯК');
    expect(existing.text).toContain('уже идёт');
    expect(existing).toMatchObject({ reply_parameters: { message_id: first.message_id } });
    expect(openVisit(group, 'Маяк')).toMatchObject({ author_id: 1, message_id: first.message_id });
    const ballot = await tg.join(2, first.message_id);
    await tg.tap(2, ballot, 'rest:score:0:3');
    const current = await tg.send(1, '/restaurant Маяк');
    expect(await tg.tap(1, first, 'rest:cancel')).toContain('устарела');
    expect(await tg.tap(2, current, 'rest:cancel')).toContain('автор');
    expect(reviewForUser(openVisit(group, 'Маяк')!, 2)?.impression).toBe(3);
    await tg.tap(1, current.message_id, 'rest:cancel');
    expect(await tg.tap(2, current.message_id, 'rest:confirm-cancel')).toContain('автор');
    expect(await tg.tap(1, current.message_id, 'rest:confirm-cancel')).toContain('отменён');
    expect(openVisit(group, 'Маяк')).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });

  it('handles explicit restaurant pings and missing names without invoking the assistant', async () => {
    const tg = telegram();
    const prompt = await tg.send(1, '@secretary_bot сходили в ресторан давай его запишем');
    expect(prompt.text).toContain('Как называется ресторан');
    await tg.send(1, 'Берег', prompt);
    await tg.send(2, '@secretary_bot, сходили в ресторан «Маяк», давай его запишем!');
    await tg.send(3, '@secretary_bot запиши кафе Два окна');
    expect(openVisit(group, 'Берег')?.author_id).toBe(1);
    expect(openVisit(group, 'Маяк')?.author_id).toBe(2);
    expect(openVisit(group, 'Два окна')?.author_id).toBe(3);
    expect(create).not.toHaveBeenCalled();
  });

  it('ignores anonymous, forwarded, misaddressed and unrelated requests', async () => {
    const tg = telegram();
    const forward_origin = { type: 'user' as const, date: 1, sender_user: from(2) };
    const sender_chat = { id: group, type: 'supergroup' as const, title: 'Группа' };
    await tg.send(1, '/restaurant Забег', undefined, group, { forward_origin });
    await tg.send(1, '/restaurant Забег', undefined, group, { sender_chat });
    await tg.send(1, '/restaurant@some_other_bot Забег');
    await tg.send(1, '@some_other_bot запиши ресторан Забег');
    await tg.send(1, 'Запиши ресторан Забег');
    await tg.send(1, '@secretary_bot запиши ресторан Забег', undefined, group, { forward_origin });
    await tg.send(1, '@secretary_bot покажи рейтинг ресторанов');
    await tg.send(1, '@secretary_bot сходили в ресторан Забег');
    expect(tg.messages.size).toBe(0);
    const prompt = await tg.send(1, '/restaurant');
    await tg.send(1, 'Забег', { ...prompt, from: from(2) });
    await tg.send(1, 'Забег', prompt, group, { forward_origin });
    await tg.send(1, 'Забег', prompt, group, { sender_chat });
    await tg.send(1, 'Забег', prompt, -555);
    expect(tg.messages.size).toBe(1);
    expect(openVisit(group, 'Забег')).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps history, other commands and unrelated callbacks behind auth', async () => {
    const tg = telegram();
    const survey = await tg.send(99, '/restaurant Кафе');
    const a = await tg.join(1, survey.message_id);
    const before = tg.messages.size;
    await tg.send(1, '/restaurants', tg.messages.get(a));
    await tg.send(1, '/restaurants@secretary_bot Кафе');
    await tg.send(1, '/whoami');
    await tg.send(1, '@secretary_bot привет');
    await tg.send(1, 'Сколько стоит обед?', survey);
    expect(tg.messages.size).toBe(before);
    expect(create).not.toHaveBeenCalled();
    for (const data of ['rest:finish', 'rest:cancel']) {
      expect(await tg.tap(1, survey, data)).toContain('автор');
    }
    for (const data of ['rest:future', 'rest:score:0:9', 'm:x:1', 'e:confirm']) {
      expect(await tg.tap(1, survey, data)).toBe('Нет доступа.');
    }
    expect(openVisit(group, 'Кафе')).toBeDefined();
  });

  it('requires an original group keyboard and an owned, current ballot for edits and comments', async () => {
    const tg = telegram();
    const survey = await tg.send(99, '/restaurant Тест');
    const visit = openVisit(group, 'Тест')!;
    const forward_origin = { type: 'user' as const, date: 1, sender_user: from(2) };
    expect(await tg.tap(1, { ...survey, forward_origin }, 'rest:join')).toBe('Нет доступа.');
    await tg.tap(1, { ...survey, chat: { id: 1, type: 'private', first_name: 'Аня' } }, 'rest:join');
    expect(tg.latest().text).toContain('Доступ закрыт');
    expect(await tg.tap(1, { ...survey, chat: { id: -555, type: 'group', title: 'Другая' } }, 'rest:join')).toContain('устарела');
    expect(visitProgress(visit).total).toBe(0);
    const a = await tg.join(1, survey.message_id);
    expect(await tg.tap(2, a, 'rest:score:0:1')).toContain('чужая');
    await tg.scores(1, a, 4);
    expect(await tg.tap(2, a, 'rest:mine')).toContain('чужая');
    const form = tg.messages.get(a)!;
    await tg.send(2, 'Чужой ответ', form);
    await tg.send(1, 'Пересылка', form, group, { forward_origin });
    await tg.send(1, 'Анонимно', form, group, { sender_chat: form.chat });
    await tg.send(1, '/restaurant Новый', form);
    await tg.send(1, 'Другой чат', form, -555);
    await tg.send(1, 'Подмена', { ...form, from: from(2) });
    expect(reviewForUser(visit, 1)).toMatchObject({ impression: 4, step: 5, comment: null });
    await tg.tap(99, survey.message_id, 'rest:cancel');
    await tg.tap(99, survey.message_id, 'rest:confirm-cancel');
    await tg.send(1, 'Поздно', form);
    expect(await tg.tap(1, a, 'rest:skip')).toContain('закрыт');
    expect(await tg.tap(2, survey, 'rest:join')).toContain('устарела');
    expect(visitProgress(visit)).toEqual({ total: 1, ready: 0 });
    expect(create).not.toHaveBeenCalled();
  });
});

describe('restaurant surveys in the Telegram group', () => {
  it('lets a solo diner finish manually after one complete form and ranks the visit', async () => {
    const tg = telegram();
    const id = (await tg.send(1, '/restaurant Соло')).message_id;
    const ballot = await tg.join(1, id);
    for (const [i, score] of [5, 4, 3, 5, 4].entries()) {
      await tg.tap(1, ballot, `rest:score:${i}:${score}`);
    }
    expect(await tg.tap(1, id, 'rest:finish')).toContain('хотя бы одна готовая анкета');
    await tg.tap(1, ballot, 'rest:skip');
    expect(restaurantRatings(group)).toEqual([]);
    await tg.tap(1, id, 'rest:finish');
    expect(tg.latest().text).toContain('4,20 / 5');
    expect(restaurantRatings(group)).toMatchObject([{ name: 'Соло', reviews: 1, visits: 1, score: 4.2 }]);
  });

  it('handles a ping with no name, independent ballots, a text reply, an explicit skip and final results', async () => {
    const tg = telegram();
    create.mockResolvedValueOnce({
      stop_reason: 'tool_use', usage: {}, content: [
        { type: 'tool_use', id: '1', name: 'restaurant', input: { action: 'start', name: null } },
      ],
    });
    const prompt = await tg.send(1, '@secretary_bot сходили в ресторан, давай его запишем');
    expect(prompt.text).toContain('Как называется ресторан');
    expect(create.mock.calls[0]![0].tools).toContainEqual(expect.objectContaining({ name: 'restaurant' }));
    const survey = await tg.send(1, '«Маяк»', prompt);
    expect(survey.text).toContain('Оцениваем «Маяк»');
    const id = survey.message_id;
    const a = await tg.join(1, id);
    const b = await tg.join(2, id);
    expect(tg.messages.get(a)?.message_thread_id).toBe(31);
    const questions = ['Общее впечатление', 'Обслуживание', 'Уникальность', 'Вкус', 'Интерьер'];
    for (const [i, label] of questions.entries()) {
      expect(tg.messages.get(a)?.text).toContain(label);
      expect(tg.messages.get(b)?.text).toContain(label);
      await tg.tap(1, a, `rest:score:${i}:${i + 1}`);
      await tg.tap(2, b, `rest:score:${i}:5`);
    }
    expect(tg.messages.get(a)?.text).toContain('Общий комментарий');
    expect(await tg.tap(1, a, 'rest:mine')).toContain('Уникальность — 3');
    expect(await tg.tap(2, a, 'rest:mine')).toContain('чужая');
    await tg.send(1, 'Ужин за 500, вкусно <3', tg.messages.get(a));
    expect(tg.messages.get(a)?.text).toContain('принята');
    await tg.tap(1, id, 'rest:finish');
    expect(tg.messages.get(id)?.text).toContain('Ещё заполняют');
    await tg.tap(1, id, 'rest:resume');
    await tg.tap(2, b, 'rest:skip');
    expect(restaurantRatings(group)).toEqual([]);
    expect(await tg.tap(2, id, 'rest:finish')).toContain('автор');
    await tg.tap(1, id, 'rest:finish');
    const result = tg.latest().text;
    expect(result).toContain('4,00 / 5');
    expect(result).toContain('Общее впечатление — 3,00');
    expect(result).toContain('Обслуживание — 3,50');
    expect(result).toContain('Интерьер — 5,00');
    expect(result).toContain('Аня\nУжин за 500, вкусно <3');
    expect((await tg.send(2, '/restaurants')).text).toContain('1. Маяк — 4,00');
    expect((await tg.send(2, '/restaurants маяк')).text).toContain('вкусно');
    expect(await tg.tap(1, survey, 'rest:finish')).toContain('устарела');
    expect(await tg.tap(2, b, 'rest:back:6')).toContain('закрыт');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('checks message ownership, stale steps and forged buttons, and resumes the same survey and draft', async () => {
    const tg = telegram();
    const first = await tg.send(1, '/restaurant@secretary_bot Белый   Кролик');
    const a = await tg.join(1, first.message_id);
    const old = tg.messages.get(a)!;
    expect(await tg.tap(2, a, 'rest:score:0:1')).toContain('чужая');
    expect(await tg.tap(1, a, 'rest:score:0:9')).toContain('устарела');
    await tg.tap(1, a, 'rest:score:0:1');
    expect(await tg.tap(1, old, 'rest:score:0:1')).toContain('устарела');
    const resumed = await tg.send(2, '/restaurant БЕЛЫЙ КРОЛИК');
    expect(await tg.tap(1, first, 'rest:join')).toContain('устарела');
    const ballot = await tg.join(1, resumed.message_id);
    expect(tg.messages.get(ballot)?.text).toContain('Обслуживание');
    const visit = openVisit(group, 'Белый кролик')!;
    expect(visit.author_id).toBe(1);
    expect(visitProgress(visit)).toEqual({ total: 1, ready: 0 });
    await tg.tap(1, ballot, 'rest:back:1');
    await tg.scores(1, ballot, 4);
    await tg.send(2, 'чужой отзыв', tg.messages.get(ballot));
    await tg.send(1, 'а'.repeat(1001), tg.messages.get(ballot));
    expect(reviewForUser(visit, 1)).toMatchObject({ impression: 4, step: 5, comment: null });
    await tg.send(1, 'Класс', tg.messages.get(ballot));
    await tg.tap(1, ballot, 'rest:back:6');
    await tg.tap(1, ballot, 'rest:back:5');
    await tg.tap(1, ballot, 'rest:score:4:2');
    await tg.tap(1, ballot, 'rest:keep');
    expect(reviewForUser(visit, 1)).toMatchObject({ interior: 2, step: 6, comment: 'Класс' });
    expect(create).not.toHaveBeenCalled();
  });

  it('accepts a manager, warns about a third unfinished form, and excludes it from the ranking', async () => {
    const tg = telegram();
    addChatAdmin(group, 9, 99);
    const id = (await tg.send(1, '/restaurant А')).message_id;
    for (const user of [1, 2]) {
      const ballot = await tg.join(user, id);
      await tg.scores(user, ballot, 5);
      await tg.tap(user, ballot, 'rest:skip');
    }
    const last = await tg.join(3, id);
    tg.failEdit();
    await tg.tap(3, last, 'rest:score:0:1');
    expect(tg.latest().text).toContain('Обслуживание');
    await tg.tap(9, id, 'rest:finish');
    expect(tg.messages.get(id)?.text).toContain('Ещё заполняют');
    await tg.tap(9, id, 'rest:confirm-finish');
    expect(restaurantRatings(group)[0]).toMatchObject({ reviews: 2, score: 5 });
  });

  it('respects the existing auth gate, group scope, cancellation and chat isolation', async () => {
    const tg = telegram();
    ensureAdmin(99);
    await tg.send(1, '/restaurants', undefined, -888);
    expect(tg.messages.size).toBe(0);
    expect((await tg.send(99, '/restaurant Кафе', undefined, 99)).text).toContain('в группе');
    const survey = await tg.send(1, '/restaurant Кафе');
    const id = survey.message_id;
    setChatTrusted(-888, true);
    expect((await tg.send(1, '/restaurants', undefined, -888)).text).not.toContain('Кафе');
    expect(await tg.tap(1, survey, 'rest:confirm-cancel')).toContain('устарела');
    await tg.tap(1, id, 'rest:cancel');
    await tg.tap(1, id, 'rest:resume');
    expect(openVisit(group, 'Кафе')).toBeDefined();
    await tg.tap(1, id, 'rest:cancel');
    await tg.tap(1, id, 'rest:confirm-cancel');
    expect(openVisit(group, 'Кафе')).toBeUndefined();
    expect(restaurantRatings(group)).toEqual([]);
  });

  it('keeps the command guide and a long list within Telegram limits, including for admins', async () => {
    const tg = telegram();
    ensureAdmin(99);
    await tg.send(99, '/help');
    const help = [...tg.messages.values()].map(m => m.text).join('\n');
    expect(help).toContain('/restaurant Название');
    expect(help).toContain('/restaurants');
    expect(help).toContain('/superadmin');
    for (let n = 0; n < 45; n++) await tg.send(1, `/restaurant ${'а'.repeat(90)} ${n}`);
    const before = tg.messages.size;
    await tg.send(1, '/restaurants');
    const parts = [...tg.messages.values()].slice(before);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]?.text).toContain('Ещё голосуем');
    expect(parts.at(-1)?.text).toContain('оценки и комментарии');
    expect(create).not.toHaveBeenCalled();
  });
});

it.each([
  { privateChat: true, allowRestaurants: true },
  { privateChat: false, allowRestaurants: true, mode: 'tutor' as const },
  { privateChat: false, allowRestaurants: true, splidConnected: true, expenseOnly: true },
  { privateChat: false },
])('does not expose restaurant actions outside live group requests (%j)', async overrides => {
  create.mockResolvedValueOnce({ stop_reason: 'end_turn', usage: {}, content: [{ type: 'text', text: 'ok' }] });
  await runAssistant({
    defaultCurrency: 'EUR', members: [], history: [], timezone: 'UTC', senderName: 'Test',
    splidConnected: false, userContent: 'Привет', ...overrides,
  }, {} as never);
  expect(create.mock.calls[0]![0].tools).not.toContainEqual(expect.objectContaining({ name: 'restaurant' }));
});
