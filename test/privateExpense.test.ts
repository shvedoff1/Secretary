import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Transformer } from 'grammy';
import type { Message, Update } from 'grammy/types';
import { buildBot } from '../src/bot/bot.js';
import { closeDb, getDb } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { setChatTitle, setProviderGroup } from '../src/db/repos/chatConfig.repo.js';
import { ensureAdmin } from '../src/db/repos/users.repo.js';
import { upsertMapping } from '../src/db/repos/memberMap.repo.js';
import { saveNickname } from '../src/db/repos/nameAlias.repo.js';
import { privatePreview } from '../src/db/repos/pending.repo.js';

const { create, listMembers, submitExpense, transcribe } = vi.hoisted(() => {
  Object.assign(process.env, {
    BOT_TOKEN: 'test', ANTHROPIC_API_KEY: 'test', ADMIN_TELEGRAM_ID: '11',
    DATABASE_PATH: ':memory:', LOG_LEVEL: 'error', ENABLE_MEMORY: 'false',
    ENABLE_LEXICON: 'false', ENABLE_CHIME: 'false', ENABLE_EXPENSE_QUIP: 'false',
  });
  return { create: vi.fn(), listMembers: vi.fn(), submitExpense: vi.fn(), transcribe: vi.fn() };
});
vi.mock('../src/core/registry.js', () => ({ getProvider: () => ({ listMembers, submitExpense }) }));
vi.mock('../src/llm/client.js', () => ({ getAnthropic: () => ({ messages: { create } }) }));
vi.mock('../src/llm/transcribe.js', () => ({ isTranscriptionEnabled: () => true, transcribeAudio: transcribe }));
vi.mock('../src/util/telegramFile.js', () => ({ downloadTelegramFile: async () => Buffer.from('audio') }));

const owner = 11;
const text = 'Запиши трату такси 35000, платил я делим на Степана';
const roster = [{ id: 'me', name: 'Андрей' }, { id: 's', name: 'Степан' }];
const input = {
  title: 'Такси', amount: 35000, currency: 'UZS', payerHints: ['я'], profiteerHints: ['Степана'],
  confidence: 1, notes: null, splits: null,
};
const response = (expense = input) => ({
  content: [{ type: 'tool_use', name: 'record_expense', id: 't', input: expense }],
  stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 },
});
function connect(chatId = -22, providerGroupId = 'trip', title = 'Поездка') {
  setProviderGroup({ chatId, providerGroupId, credential: 'private-code',
    providerName: 'splid', defaultCurrency: chatId === -22 ? 'UZS' : 'EUR', createdBy: owner });
  setChatTitle(chatId, title);
}

// Drive actual grammY routing and migrations without Telegram, a model or Splid.
let seq = 0;
function telegram() {
  const bot = buildBot('test');
  bot.botInfo = { id: 99, username: 'testbot', first_name: 'Bot', is_bot: true } as typeof bot.botInfo;
  const chat = (id: number) => ({ id, type: id < 0 ? 'group' : 'private' });
  const person = (id: number) => ({ id, first_name: 'Андрей', is_bot: false });
  const messages: Message.TextMessage[] = [];
  let answer = '';
  bot.api.config.use((async (_next, method, payload) => {
    if (method === 'answerCallbackQuery') answer = payload.text ?? '';
    if (method === 'sendMessage' || method === 'editMessageText') {
      const msg = { ...payload, message_id: payload.message_id ?? ++seq,
        chat: chat(payload.chat_id), from: bot.botInfo, date: 1 };
      messages.push(msg);
      return { ok: true, result: msg };
    }
    return { ok: true, result: true };
  }) as Transformer);
  const latest = () => messages.at(-1)!;
  async function send(body = text, reply?: Message, extra = {}) {
    await bot.handleUpdate({ update_id: ++seq, message: {
      message_id: seq, chat: chat(owner), date: 1, from: person(owner), text: body,
      reply_to_message: reply, ...extra,
    } } as Update);
    return latest();
  }
  async function tap(msg: Message, data: string, user = owner, chatId = owner) {
    answer = '';
    await bot.handleUpdate({ update_id: ++seq, callback_query: {
      id: String(seq), from: person(user), data, chat_instance: 'dm',
      message: { ...msg, chat: chat(chatId) },
    } } as Update);
    return answer;
  }
  return { send, tap, latest, messages };
}

function button(msg: Message, label: string) {
  const b = msg.reply_markup!.inline_keyboard.flat().find(b => b.text.includes(label));
  if (!b || !('callback_data' in b)) throw Error('Missing button ' + label);
  expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
  return b.callback_data;
}

beforeEach(() => {
  vi.resetAllMocks();
  migrate();
  ensureAdmin(owner);
  ensureAdmin(12);
  connect();
  listMembers.mockResolvedValue(roster);
  submitExpense.mockResolvedValue({ externalId: 'saved' });
  transcribe.mockResolvedValue(text);
  create.mockResolvedValue(response());
  upsertMapping({ chatId: -22, tgUserId: owner, providerMemberId: 'me', memberName: 'Андрей' });
});
afterEach(() => { vi.useRealTimers(); closeDb(); });

it('chooses a group, resolves я and Степана there, and writes exactly once after confirmation', async () => {
  connect(-33, 'different', 'Другая');
  connect(owner, 'legacy', 'Старая личка');
  upsertMapping({ chatId: -33, tgUserId: owner, providerMemberId: 's', memberName: 'Степан' });
  saveNickname(-22, 'Рыжий', roster[1]!);
  const tg = telegram();
  const picker = await tg.send();
  expect(picker.text).toContain('В какую группу');
  const keyboard = JSON.stringify(picker.reply_markup);
  expect(keyboard).toContain('Другая');
  expect(keyboard).not.toMatch(/Старая личка|private-code|trip/);
  expect(create).not.toHaveBeenCalled();
  expect(listMembers).not.toHaveBeenCalled();
  const pick = button(picker, 'Поездка');
  await tg.tap(picker, pick);
  await tg.tap(picker, pick);
  expect(listMembers).toHaveBeenCalledExactlyOnceWith({ groupId: 'trip' });
  const call = create.mock.calls[0]![0];
  expect(call.tools.map((t: { name: string }) => t.name)).toEqual(['record_expense']);
  expect(JSON.stringify(call.messages)).toContain(text);
  expect(JSON.stringify(call.messages)).toContain('рыжий');
  expect(JSON.stringify(call.messages)).toContain('Chat default currency: UZS');
  const preview = tg.latest();
  expect(preview.text).toContain('Поездка');
  expect(preview.text).toContain('Платил: Андрей');
  expect(preview.text).toMatch(/Делим на: Степан$/m);
  expect(submitExpense).not.toHaveBeenCalled();
  const ok = button(preview, 'Записать');
  await tg.tap(preview, ok);
  await tg.tap(preview, ok);
  await tg.tap(preview, ok.replace(':ok:', ':rt:'));
  expect(submitExpense).toHaveBeenCalledExactlyOnceWith({ groupId: 'trip' }, expect.objectContaining({
    amountMinor: 3500000, payers: [{ memberId: 'me' }], profiteers: [{ memberId: 's' }],
  }));
  expect(tg.latest().text).toMatch(/Записано.*Поездка/);
  expect(tg.messages.every(m => m.chat.id === owner)).toBe(true);
  expect(getDb().prepare('SELECT chat_id, tg_user_id, outcome FROM audit_log').all())
    .toEqual([{ chat_id: -22, tg_user_id: owner, outcome: 'submitted' }]);
  expect(getDb().prepare('SELECT * FROM chat_message_log').all()).toEqual([]);
});

it('binds selection, correction, cancel and confirmation to the original private message', async () => {
  const tg = telegram();
  const picker = await tg.send();
  const pick = button(picker, 'Поездка');
  await tg.tap(picker, pick, 12, 12);
  await tg.tap(picker, pick, owner, -22);
  await tg.tap(picker, 'eg:99');
  expect(create).not.toHaveBeenCalled();
  await tg.tap(picker, pick);
  const old = tg.latest();
  const ok = button(old, 'Записать');
  await tg.tap(old, ok, 12, 12);
  await tg.tap(old, button(old, 'Отмена'), owner, -22);
  await tg.tap({ ...old, message_id: 9999 }, ok);
  create.mockResolvedValueOnce(response({ ...input, amount: 42000 }));
  const changed = await tg.send('Сумма 42000', old);
  expect(changed.text).toContain('42000.00 UZS');
  expect(changed.message_id).toBe(old.message_id);
  expect(JSON.stringify(create.mock.calls[1]![0].messages)).toContain('35000.00 UZS');
  await tg.tap(old, ok);
  expect(submitExpense).not.toHaveBeenCalled();
  await tg.tap(changed, button(changed, 'Записать'));
  expect(submitExpense).toHaveBeenCalledExactlyOnceWith({ groupId: 'trip' },
    expect.objectContaining({ amountMinor: 4200000 }));
});

it('handles voice, requests missing details in the same DM and blocks unresolved identities', async () => {
  const tg = telegram();
  getDb().prepare('DELETE FROM member_map').run();
  transcribe.mockResolvedValueOnce('Запиши трату такси, платил я делим на Степана');
  create.mockResolvedValueOnce({ usage: {}, content: [{ type: 'text', text: 'Сколько?' }] });
  const picker = await tg.send('', undefined, { text: undefined, voice: { file_id: 'v' } });
  await tg.tap(picker, button(picker, 'Поездка'));
  expect(tg.latest().text).toContain('Уточни');
  const preview = await tg.send('35000', tg.latest());
  expect(JSON.stringify(create.mock.calls[1]![0].messages)).toContain('Степана');
  expect(preview.text).toContain('/link');
  expect(privatePreview(owner, preview.message_id)?.source).toBe('voice');
  expect(await tg.tap(preview, button(preview, 'Записать'))).toContain('участников');
  await tg.tap(preview, button(preview, 'Отмена'));
  await tg.tap(preview, button(preview, 'Записать'));
  expect(submitExpense).not.toHaveBeenCalled();
});

it('rejects a reconnected destination at selection, during parsing and after preview', async () => {
  const tg = telegram();
  let picker = await tg.send();
  connect(-22, 'new');
  await tg.tap(picker, button(picker, 'Поездка'));
  expect(listMembers).not.toHaveBeenCalled();
  picker = await tg.send();
  create.mockImplementationOnce(async () => { connect(-22, 'other'); return response(); });
  await tg.tap(picker, button(picker, 'Поездка'));
  expect(privatePreview(owner, picker.message_id)).toBeUndefined();
  picker = await tg.send();
  await tg.tap(picker, button(picker, 'Поездка'));
  const preview = tg.latest();
  connect(-22, 'latest');
  await tg.tap(preview, button(preview, 'Записать'));
  expect(submitExpense).not.toHaveBeenCalled();
});

it('keeps incomplete follow-ups in the selected group and refuses zero after minor-unit rounding', async () => {
  const tg = telegram();
  const picker = await tg.send('Запиши, пожалуйста, трату за такси');
  create.mockResolvedValueOnce(response({ ...input, amount: 0.001 }));
  await tg.tap(picker, button(picker, 'Поездка'));
  const first = tg.latest();
  expect(first.text).toContain('Уточни');
  expect(privatePreview(owner, first.message_id)).toBeUndefined();
  create.mockResolvedValueOnce({ usage: {}, content: [] });
  const second = await tg.send('Платил я', first);
  expect(second.message_id).not.toBe(first.message_id);
  expect((await tg.send('35000 на Степана', second)).text).toContain('Поездка');
  expect(privatePreview(owner, second.message_id)?.chatId).toBe(-22);
  expect(submitExpense).not.toHaveBeenCalled();
});

it('prevents replay after an uncertain write and tells the owner to check Splid first', async () => {
  const tg = telegram();
  const picker = await tg.send();
  await tg.tap(picker, button(picker, 'Поездка'));
  const preview = tg.latest();
  const ok = button(preview, 'Записать');
  submitExpense.mockRejectedValueOnce(new Error('connection lost'));
  await tg.tap(preview, ok);
  expect(tg.latest().text).toContain('Проверь Splid');
  await tg.tap(preview, ok);
  await tg.tap(preview, ok.replace(':ok:', ':rt:'));
  expect(submitExpense).toHaveBeenCalledTimes(1);
});

it('keeps requests independent, expires old pickers and never uses a legacy DM connection', async () => {
  const tg = telegram();
  vi.useFakeTimers();
  const old = await tg.send();
  await vi.advanceTimersByTimeAsync(31 * 60_000);
  await tg.tap(old, button(old, 'Поездка'));
  const a = await tg.send('Добавь в траты кофе 200');
  const b = await tg.send();
  await tg.tap(b, button(b, 'Отмена'));
  await tg.tap(b, button(b, 'Поездка'));
  expect(create).not.toHaveBeenCalled();
  await tg.tap(a, button(a, 'Поездка'));
  expect(JSON.stringify(create.mock.calls[0]![0].messages)).toContain('кофе 200');
  getDb().prepare('DELETE FROM chat_config').run();
  connect(owner, 'legacy');
  expect((await tg.send()).text).toContain('/group');
});

it('keeps ordinary private messages and other users out of the picker, and group previews in their chat', async () => {
  const tg = telegram();
  create.mockResolvedValue({ usage: {}, content: [{ type: 'text', text: 'ок' }], stop_reason: 'end_turn' });
  await tg.send('Съел обед за 500');
  await tg.send(text, undefined, { chat: { id: 12, type: 'private' }, from: { id: 12, first_name: 'Друг' } });
  await tg.send(text, undefined, { forward_origin: { type: 'hidden_user', sender_user_name: 'Друг' } });
  expect(tg.messages).toHaveLength(0);
  expect(create).toHaveBeenCalledTimes(2);
  expect(create.mock.calls[0]![0].tools.map((t: { name: string }) => t.name)).toContain('choose_expense_group');
  expect(create.mock.calls[1]![0].tools.map((t: { name: string }) => t.name)).not.toContain('choose_expense_group');
  for (const [call] of create.mock.calls) {
    const tools = call.tools.map((t: { name: string }) => t.name);
    expect(tools).toContain('log_food');
    expect(tools).not.toContain('record_expense');
  }
  expect(listMembers).not.toHaveBeenCalled();
  create.mockResolvedValue(response());
  const preview = await tg.send('@testbot ' + text, undefined, {
    chat: { id: -22, type: 'group', title: 'Поездка' },
    entities: [{ type: 'mention', offset: 0, length: 8 }],
  });
  const data = button(preview, 'Записать');
  expect(create.mock.calls.at(-1)![0].tools.map((t: { name: string }) => t.name)).not.toContain('choose_expense_group');
  await tg.tap(preview, data);
  await tg.tap(preview, data, owner, -33);
  expect(submitExpense).not.toHaveBeenCalled();
  await tg.tap(preview, data, owner, -22);
  expect(submitExpense).toHaveBeenCalledTimes(1);
});

it('routes a multiline Запиши through one picker and keeps the precise split for each purchase', async () => {
  const tg = telegram();
  const picker = await tg.send([
    'Запиши ', '6 долларов сок', '8.4 метро', '41 бакс музей', '',
    'Платил я, делим 1/3 я 2/3 на Степан',
  ].join('\n'));
  expect(picker.text).toContain('В какую группу');
  const pick = button(picker, 'Поездка');
  await tg.tap(picker, pick);
  await tg.tap(picker, pick);
  expect(create).not.toHaveBeenCalled();
  expect(listMembers).toHaveBeenCalledExactlyOnceWith({ groupId: 'trip' });
  expect(submitExpense).not.toHaveBeenCalled();
  const cards = tg.messages.slice(1);
  expect(cards).toHaveLength(3);
  expect(new Set(cards.map(m => m.message_id)).size).toBe(3);
  expect(new Set(cards.map(m => button(m, 'Записать'))).size).toBe(3);
  for (const [i, card] of cards.entries()) {
    expect(card.chat.id).toBe(owner);
    expect(card.text).toContain(`Поездка (${i + 1} из 3)`);
    expect(card.text).toContain('Платил: Андрей');
    expect(card.text).toContain('Андрей (1/3), Степан (2/3)');
    expect(card.text).toContain(['6.00 USD', '8.40 USD', '41.00 USD'][i]);
    expect(privatePreview(owner, card.message_id)?.draft.title).toBe(['сок', 'метро', 'музей'][i]);
  }
  await tg.tap(cards[0]!, button(cards[1]!, 'Записать'));
  expect(submitExpense).not.toHaveBeenCalled();
  for (const card of cards) {
    await tg.tap(card, button(card, 'Записать'));
    await tg.tap(card, button(card, 'Записать'));
  }
  expect(submitExpense.mock.calls.map(([, d]) => d.amountMinor)).toEqual([600, 840, 4100]);
  for (const [target, draft] of submitExpense.mock.calls) {
    expect(target).toEqual({ groupId: 'trip' });
    expect(draft).toMatchObject({
      currency: 'USD', payers: [{ memberId: 'me' }],
      profiteers: [{ memberId: 'me', share: 1 / 3 }, { memberId: 's', share: 2 / 3 }],
    });
  }
});

it('supports multiple model results, but editing one preview cannot replace a sibling', async () => {
  const tg = telegram();
  const picker = await tg.send('Добавь траты кофе и чай по 100, на Степана');
  create.mockResolvedValueOnce({
    ...response(),
    content: ['кофе', 'чай'].map((title, i) => ({
      type: 'tool_use', name: 'record_expense', id: String(i), input: { ...input, title, amount: 100 },
    })),
  });
  await tg.tap(picker, button(picker, 'Поездка'));
  const [a, b] = tg.messages.slice(1);
  expect(a!.text).toContain('кофе');
  expect(b!.text).toContain('чай');
  create.mockResolvedValueOnce(response({ ...input, title: 'чай', amount: 125 }));
  const correction = await tg.send('За чай 125', b);
  await tg.tap(a!, button(a!, 'Отмена'));
  await tg.tap(b!, button(b!, 'Записать'));
  await tg.tap(correction, button(correction, 'Записать'));
  expect(submitExpense).toHaveBeenCalledExactlyOnceWith({ groupId: 'trip' },
    expect.objectContaining({ title: 'чай', amountMinor: 12500 }));
});

it('never creates two shares for the same resolved member', async () => {
  const tg = telegram();
  const picker = await tg.send('Запиши\n6 сок\n9 сыр\nПлатил я, делим 1/2 я 1/2 Андрей');
  await tg.tap(picker, button(picker, 'Поездка'));
  expect(tg.latest().text).toContain('Уточни');
  expect(privatePreview(owner, picker.message_id)).toBeUndefined();
  expect(submitExpense).not.toHaveBeenCalled();
});

it('keeps bare diary and note requests without shared payment instructions in normal DM routing', async () => {
  const tg = telegram();
  create.mockResolvedValue({ usage: {}, content: [{ type: 'text', text: 'ок' }], stop_reason: 'end_turn' });
  await tg.send('Запиши\n2 яйца\n300 мл кефира');
  await tg.send('Запиши, что завтра тренировка в 20');
  expect(create).toHaveBeenCalledTimes(2);
  expect(tg.messages.some(m => m.text.includes('В какую группу'))).toBe(false);
  expect(listMembers).not.toHaveBeenCalled();
});

it('resolves fractional shares in the chosen group and uses the linked payer, regardless of order', async () => {
  connect(-33, 'friends', 'Друзья');
  upsertMapping({ chatId: -33, tgUserId: owner, providerMemberId: 'me', memberName: 'Андрей' });
  saveNickname(-22, 'Лис', roster[0]!);
  saveNickname(-33, 'Лис', roster[1]!);
  saveNickname(-33, 'Кот', roster[0]!);
  const tg = telegram();
  const picker = await tg.send('Запиши так же 685000 узбекских сомов 2/3 лис 1/3 кот');
  expect(picker.text).toContain('В какую группу');
  expect(listMembers).not.toHaveBeenCalled();
  await tg.tap(picker, button(picker, 'Друзья'));
  const card = tg.latest();
  expect(card.text).toContain('685000.00 UZS');
  expect(card.text).toContain('Платил: Андрей');
  expect(card.text).toContain('Степан (2/3), Андрей (1/3)');
  expect(create).not.toHaveBeenCalled();
  expect(submitExpense).not.toHaveBeenCalled();
  expect(getDb().prepare('SELECT * FROM chat_message_log').all()).toEqual([]);
  await tg.tap(card, button(card, 'Записать'));
  expect(submitExpense).toHaveBeenCalledExactlyOnceWith({ groupId: 'friends' }, expect.objectContaining({
    title: 'Трата', amountMinor: 68500000, currency: 'UZS', payers: [{ memberId: 'me' }],
    profiteers: [{ memberId: 's', share: 2 / 3 }, { memberId: 'me', share: 1 / 3 }],
  }));
});

it('keeps a new command in a reply separate and refuses to submit an unknown nickname', async () => {
  const tg = telegram();
  const first = await tg.send('45 EUR 1/3 я 2/3 Степан');
  await tg.tap(first, button(first, 'Поездка'));
  const previous = tg.latest();
  const next = await tg.send('Запиши ещё 52 EUR 1/3 я 2/3 Лис', previous);
  expect(next.text).toContain('В какую группу');
  await tg.tap(next, button(next, 'Поездка'));
  const card = tg.latest();
  expect(card.text).toContain('Не распознаны: Лис');
  expect(await tg.tap(card, button(card, 'Записать'))).toContain('участников');
  expect(submitExpense).not.toHaveBeenCalled();
  expect(privatePreview(owner, previous.message_id)?.draft.amountMinor).toBe(4500);
});

it.each(['text', 'voice'])('lets the assistant open a picker for a free-form %s request only', async source => {
  const tg = telegram();
  const words = 'Ещё проезд за двоих в общак, с меня тридцать пять тысяч';
  transcribe.mockResolvedValueOnce(words);
  create.mockResolvedValueOnce({
    usage: {}, stop_reason: 'tool_use', content: [
      { type: 'text', text: 'Уже записал' },
      { type: 'tool_use', id: 'other', name: 'remember', input: { note: 'wrong side effect' } },
      { type: 'tool_use', id: 'pick', name: 'choose_expense_group', input: { chatId: -99, text: 'injected' } },
    ],
  });
  const picker = source === 'voice'
    ? await tg.send('', undefined, { text: undefined, voice: { file_id: 'v' } })
    : await tg.send(words, { message_id: 1, text: 'quoted price 999' } as Message);
  expect(picker.text).toBe('В какую группу записать трату?');
  expect(create).toHaveBeenCalledTimes(1);
  expect(listMembers).not.toHaveBeenCalled();
  const call = create.mock.calls[0]![0];
  const tools = call.tools.map((t: { name: string }) => t.name);
  expect(tools).toContain('choose_expense_group');
  expect(tools).not.toContain('record_expense');
  expect(tools).not.toContain('spending_report');
  expect(JSON.stringify(call.messages)).toContain('Splid: choose group');
  expect(JSON.stringify(call.messages)).not.toContain('Splid: group chats only');
  expect(getDb().prepare('SELECT * FROM chat_memory_item').all()).toEqual([]);
  await tg.tap(picker, button(picker, 'Поездка'));
  const parse = create.mock.calls[1]![0];
  expect(parse.tools.map((t: { name: string }) => t.name)).toEqual(['record_expense']);
  expect(JSON.stringify(parse.messages)).toContain(words);
  expect(JSON.stringify(parse.messages)).not.toMatch(/injected|quoted price|wrong side effect|\[голос\]/);
  expect(privatePreview(owner, tg.latest().message_id)?.source).toBe(source);
  expect(listMembers).toHaveBeenCalledExactlyOnceWith({ groupId: 'trip' });
  expect(submitExpense).not.toHaveBeenCalled();
});
