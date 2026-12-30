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
  await tg.tap(preview, data);
  await tg.tap(preview, data, owner, -33);
  expect(submitExpense).not.toHaveBeenCalled();
  await tg.tap(preview, data, owner, -22);
  expect(submitExpense).toHaveBeenCalledTimes(1);
});
