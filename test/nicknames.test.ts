import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Context } from 'grammy';
import { migrate } from '../src/db/migrate.js';
import { closeDb } from '../src/db/client.js';
import { setProviderGroup } from '../src/db/repos/chatConfig.repo.js';
import { getAliasMap } from '../src/db/repos/nameAlias.repo.js';
import { getAllItems } from '../src/db/repos/memoryItem.repo.js';
import { buildDraft } from '../src/core/expenseService.js';
import { correctedAlias } from '../src/bot/flows/nicknames.js';
import { cmdAlias, cmdUnalias, handleAliasText } from '../src/bot/commands/aliases.js';

const members = [
  { id: 'a', name: 'Александр Иванов' },
  { id: 'b', name: 'Александр Петров' },
  { id: 'c', name: 'Швед' },
];
vi.mock('../src/core/registry.js', () => ({
  getProvider: () => ({ listMembers: async () => members }),
}));

beforeEach(() => {
  Object.assign(process.env, {
    BOT_TOKEN: 'x', ANTHROPIC_API_KEY: 'x', ADMIN_TELEGRAM_ID: '1', DATABASE_PATH: ':memory:',
  });
  migrate();
  setProviderGroup({ chatId: -1, providerName: 'splid', providerGroupId: 'g',
    credential: 'x', defaultCurrency: 'EUR', createdBy: 1 });
});
afterEach(() => closeDb());

const ctx = (match = '') => ({ chat: { id: -1 }, match, reply: vi.fn() }) as unknown as Context;
function draft(payer: string, split: string[] = []) {
  return buildDraft({ members, senderMemberId: 'b', defaultCurrency: 'EUR', aliases: getAliasMap(-1),
    parsed: { payerHints: [payer], profiteerHints: split, amountMinor: 500, currency: 'EUR',
      title: 'Такси', confidence: 1, splits: null } });
}

it('learns a corrected payer already in the everyone split, but skips ambiguous edits', () => {
  const before = draft('Кабан');
  expect(correctedAlias(before, draft('Швед'), members)).toEqual({ alias: 'Кабан', member: members[2] });
  expect(correctedAlias(before, draft('Швед', ['Швед']), members)).toBeUndefined();
  expect(correctedAlias(before, draft('Кот'), members)).toBeUndefined();
  expect(correctedAlias(draft('Кабан', ['Кот']), draft('Швед'), members)).toBeUndefined();
  expect(correctedAlias(draft('Швед', ['Кабан']), draft('Швед', ['Швед']), members)?.member.id).toBe('c');
});

it('supports all four chat phrases, including a declined name', async () => {
  const c = ctx();
  await handleAliasText(c, '@mybot запомни, Кабан — это Александр Иванов');
  await handleAliasText(c, '@mybot Шведа ещё называем Шведос');
  expect(draft('КАБАН', ['Шведос'])).toMatchObject({
    payers: [{memberId:'a'}], profiteers: [{memberId:'c'}], unresolved: [],
  });
  await handleAliasText(c, '@mybot какие клички ты знаешь?');
  expect(vi.mocked(c.reply).mock.calls.at(-1)?.[0]).toContain('шведос → Швед');
  await handleAliasText(c, '@mybot забудь кличку Кабан');
  expect(draft('Кабан').unresolved).toEqual(['Кабан']);
  expect(getAllItems(-1).map(i => i.content)).toEqual(['«Шведос» — это Швед']);
  expect(await handleAliasText(c, 'Запомни, отпуск — это отдых')).toBe(false);
});

it('rejects ambiguous targets, reserved words and accidental reassignment', async () => {
  for (const arg of ['Кот = Александр', 'все = Швед', 'я = Швед', 'Швед = Александр Иванов']) {
    await cmdAlias(ctx(arg));
  }
  expect(getAliasMap(-1).size).toBe(0);
  await cmdAlias(ctx('Кот = Швед'));
  await cmdAlias(ctx('Кот = Александр Иванов'));
  expect(getAliasMap(-1).get('кот')).toBe('c');
  expect(getAliasMap(-2).size).toBe(0);
  await cmdUnalias(ctx('КОТ'));
  expect(getAliasMap(-1).size).toBe(0);
});

it('routes Telegram commands and mentions through the authenticated group bot', { timeout: 20000 }, async () => {
  const { buildBot } = await import('../src/bot/bot.js');
  const { ensureAdmin } = await import('../src/db/repos/users.repo.js');
  ensureAdmin(1);
  const bot = buildBot('test');
  bot.botInfo = { id: 99, is_bot: true, username: 'mybot', first_name: 'Secretary' } as typeof bot.botInfo;
  const replies: string[] = [];
  bot.api.config.use(async (_prev, method, data) => {
    if (method === 'sendMessage' && 'text' in data) replies.push(data.text);
    return { ok: true, result: true };
  });
  let seq = 0;
  async function send(text: string) {
    await bot.handleUpdate({ update_id: ++seq, message: {
      message_id: seq, date: 1, chat: { id: -1, type: 'group', title: 'Group' },
      from: { id: 1, is_bot: false, first_name: 'Admin' }, text,
      entities: [{ type: text.startsWith('/') ? 'bot_command' : 'mention',
        offset: 0, length: text.split(' ')[0]!.length }],
    } });
  }
  await send('/alias Кабан = Александр Иванов');
  await send('@mybot Кабана ещё называем Клык');
  await send('/aliases');
  expect(replies.at(-1)).toContain('клык → Александр Иванов');
  await send('/unalias Клык');
  expect(getAliasMap(-1).has('клык')).toBe(false);
});
