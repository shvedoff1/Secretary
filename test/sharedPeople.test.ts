import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDb, closeDb } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { migrateThrough } from './migrateThrough.js';
import { setProviderGroup } from '../src/db/repos/chatConfig.repo.js';
import { upsertMapping } from '../src/db/repos/memberMap.repo.js';
import {
  clearMemoryItems,
  editMemoryItemContent,
  getAllItems,
  insertPinned,
  recordMemoryItems,
  removeMemoryItem,
  searchMemory,
  setItemScope,
} from '../src/db/repos/memoryItem.repo.js';
import {
  expenseRoster,
  forgetNickname,
  getAliasMap,
  listAliases,
  reviews,
  saveNickname,
  syncPeople,
} from '../src/db/repos/nameAlias.repo.js';
import { parseIdentity } from '../src/core/people.js';
import { resolveHint, buildDraft } from '../src/core/expenseService.js';
import { cmdRemember } from '../src/bot/commands/memory.js';
import { cmdAliases, cmdAlias, handleAliasText } from '../src/bot/commands/aliases.js';
import { importPeople } from '../src/bot/flows/people.js';
import type { Context } from 'grammy';

const roster = [
  { id: 's', name: 'Степан Иванов', initials: 'СИ' },
  { id: 'p', name: 'Павел Петров', initials: 'ПП' },
];
const listMembers = vi.fn(async () => roster);
vi.mock('../src/core/registry.js', () => ({ getProvider: () => ({ listMembers }) }));
const ctx = (match = '') => ({ chat: { id: -1 }, match, reply: vi.fn() }) as unknown as Context;
function connect(chatId = -1, providerGroupId = 'g') {
  setProviderGroup({
    chatId,
    providerGroupId,
    providerName: 'splid',
    credential: 'code',
    createdBy: 1,
    defaultCurrency: 'EUR',
  });
}
const sync = () => syncPeople(-1, 'g', roster);
const resolve = (hint: string) => resolveHint(hint, roster, 'p', getAliasMap(-1));
beforeEach(() => {
  Object.assign(process.env, {
    BOT_TOKEN: 'x',
    ANTHROPIC_API_KEY: 'x',
    ADMIN_TELEGRAM_ID: '1',
    DATABASE_PATH: ':memory:',
  });
  migrate();
  connect();
});
afterEach(() => closeDb());

it.each([39, 40])('upgrades a real v%i DB with legacy aliases and missing notes', (version) => {
  closeDb();
  const db = getDb();
  migrateThrough(db, version);
  connect();
  const id = insertPinned(-1, '«Рыжий» — это Степан Иванов');
  db.prepare('INSERT INTO name_alias(chat_id,alias,member_id,member_name) VALUES (?,?,?,?)').run(
    -1,
    'рыжий',
    's',
    roster[0]!.name,
  );
  db.prepare('INSERT INTO name_alias(chat_id,alias,member_id,member_name) VALUES (?,?,?,?)').run(
    -1,
    'кот',
    'p',
    roster[1]!.name,
  );
  insertPinned(-1, 'Шеф — это Степан');
  migrate();
  sync();
  migrate();
  sync();
  expect(getAllItems(-1)).toHaveLength(3);
  expect(resolve('шеф')).toBe('s');
  expect(resolve('кот')).toBe('p');
  removeMemoryItem(-1, id);
  expect(resolve('рыжий')).toBeNull();
  expect(db.pragma('foreign_key_check')).toEqual([]);
});

it('imports clear explicit facts at startup, retries provider failures and leaves DMs alone', async () => {
  connect(3);
  insertPinned(3, 'Рыжий это Павел');
  insertPinned(-1, 'Рыжий это Степан');
  listMembers.mockRejectedValueOnce(new Error('offline'));
  await importPeople();
  expect(resolve('Рыжий')).toBeNull();
  await importPeople();
  expect(resolve(' РЫЖИЙ ')).toBe('s');
  expect(getAliasMap(3).size).toBe(0);
  expect(getAliasMap(-2).size).toBe(0);
});

it('connects /remember, Telegram-linked facts and expense hints without leaking other memory', async () => {
  await cmdRemember(ctx('рыжий это степан'));
  upsertMapping({ chatId: -1, tgUserId: 42, providerMemberId: 's', memberName: 'Степан Иванов' });
  insertPinned(-1, 'Любит сёрфинг', { scope: 'user', tgUserId: 42, subject: 'Steve' });
  const hits = searchMemory(-1, 'сёрфинг', { about: 'Рыжий', limit: 5, halfLifeDays: 30 });
  expect(hits[0]?.item.content).toBe('Любит сёрфинг');
  expect(expenseRoster(-1, roster)).toEqual([
    { name: 'Степан Иванов', initials: 'СИ', aliases: ['рыжий'] },
    { name: 'Павел Петров', initials: 'ПП' },
  ]);
  const draft = buildDraft({
    members: roster,
    senderMemberId: 'p',
    aliases: getAliasMap(-1),
    defaultCurrency: 'EUR',
    parsed: {
      payerHints: ['я'],
      profiteerHints: [],
      amountMinor: 400,
      currency: 'EUR',
      title: 'Такси',
      confidence: 1,
      splits: [{ memberHint: 'рыжий', amountMinor: 400, share: null }],
    },
  });
  expect(draft.payers[0]?.memberId).toBe('p');
  expect(draft.profiteers[0]?.memberId).toBe('s');
  expect(resolve('все')).toBeNull();
});

it('queues homonyms and conflicting definitions, requiring deliberate confirmation', async () => {
  insertPinned(-1, 'Кот это Павел');
  insertPinned(-1, 'Кот это Степан');
  insertPinned(-1, 'Рыжий это Степан');
  syncPeople(-1, 'g', [...roster, { id: 's2', name: 'Степан К.' }]);
  sync();
  expect(getAliasMap(-1).size).toBe(0);
  expect(reviews(-1)).toHaveLength(3);
  const c = ctx();
  await cmdAliases(c);
  expect(vi.mocked(c.reply).mock.calls.at(-1)?.[0]).toContain('/alias');
  await cmdAlias(ctx('Кот = Павел Петров'));
  expect(resolve('кот')).toBe('p');
  expect(reviews(-1)).toHaveLength(1);
});

it('does not silently trust passive guesses or instructions, statuses and questions', () => {
  recordMemoryItems(-1, [
    { scope: 'chat', tgUserId: null, subject: '', content: 'Кот это Павел', importance: 4 },
    {
      scope: 'chat',
      tgUserId: null,
      subject: '',
      content: 'Босс это Павел',
      importance: 4,
      kind: 'status',
    },
  ]);
  insertPinned(-1, 'Ник это Павел', { scope: 'persona' });
  for (const note of [
    'я это Степан',
    'все это Степан',
    'Рыжий это не Степан',
    'кот это Павел?',
    'если Кот это Павел',
    'сказал: Кот это Павел',
    'Кот это Павел или Степан',
  ])
    insertPinned(-1, note);
  sync();
  expect(getAliasMap(-1).size).toBe(0);
  expect(reviews(-1)).toEqual([{ alias: 'кот', target: 'Павел' }]);
});

it('deletes both ways and never revives a binding from a stale queue', async () => {
  const id = insertPinned(-1, 'Рыжий это Степан');
  sync();
  editMemoryItemContent(-1, id, 'Рыжий это Павел');
  expect(resolve('рыжий')).toBeNull();
  sync();
  expect(resolve('рыжий')).toBe('p');
  setItemScope(-1, id, 'persona');
  expect(resolve('рыжий')).toBeNull();
  await handleAliasText(ctx(), '@bot запомни, Шеф — это Степан');
  expect(forgetNickname(-1, 'ШЕФ')).toBe(true);
  expect(getAllItems(-1).map((i) => i.id)).toEqual([id]);
  saveNickname(-1, 'Рыжий', roster[0]!);
  clearMemoryItems(-1);
  sync();
  expect(listAliases(-1)).toEqual([]);
  expect(reviews(-1)).toEqual([]);
});

it('preserves member IDs on rename, rejects stale lookups and never rebinds across groups', () => {
  saveNickname(-1, 'Рыжий', roster[0]!);
  syncPeople(-1, 'g', [{ id: 's', name: 'Стёпа' }]);
  expect(listAliases(-1)[0]?.member_name).toBe('Стёпа');
  expect(resolveHint('Рыжий', [{ id: 'other', name: 'Рыжий' }], null, getAliasMap(-1))).toBeNull();
  connect(-1, 'new');
  syncPeople(-1, 'g', roster);
  syncPeople(-1, 'new', roster);
  expect(listAliases(-1)).toEqual([]);
  expect(reviews(-1)).toHaveLength(1);
});

it('preserves names starting with Ник and parses unambiguous reversed forms', () => {
  expect(parseIdentity('Никита — это Степан')?.alias).toBe('Никита');
  expect(parseIdentity('Степан по прозвищу «Рыжий»')).toEqual({ alias: 'Рыжий', target: 'Степан' });
});

it('resolves declined nicknames conservatively, respecting another member’s exact name', () => {
  saveNickname(-1, 'Рыжий', roster[0]!);
  saveNickname(-1, 'Кот', roster[1]!);
  expect(resolve('Рыжего')).toBe('s');
  expect(resolve('Рыжему')).toBe('s');
  expect(resolve('Кота')).toBe('p');
  const namesakes = [...roster, { id: 'x', name: 'Кота Смирнов' }];
  expect(resolveHint('Кота', namesakes, null, getAliasMap(-1))).toBeNull();
  expect(resolveHint('СИ', [roster[0]!, { id: 'x', name: 'Семён', initials: 'СИ' }], null)).toBeNull();
});

it('links a profile by unique first name and invalidates only affected cards on forget', async () => {
  const { upsertProfile, profilesForContext, listProfiles } = await import(
    '../src/db/repos/profile.repo.js'
  );
  sync();
  saveNickname(-1, 'Рыжий', roster[0]!);
  upsertProfile(-1, 'Степан', 'Рыжий любит плавать');
  upsertProfile(-1, 'Павел', 'Знает английский');
  expect(profilesForContext(-1).find((p) => p.subject.startsWith('Степан'))?.subject).toContain('рыжий');
  removeMemoryItem(-1, listAliases(-1)[0]!.memory_id);
  expect(listProfiles(-1).map((p) => p.subject)).toEqual(['Павел']);
});

it('does not treat a question or a negation as confirmation', async () => {
  for (const text of ['запомни, Кот это Павел?', 'запомни, Кот это не Павел']) {
    expect(await handleAliasText(ctx(), text)).toBe(false);
  }
  expect(listAliases(-1)).toEqual([]);
});

it('stops using an alias when it becomes another participant’s real name', () => {
  saveNickname(-1, 'Рыжий', roster[0]!);
  const expanded = [...roster, { id: 'x', name: 'Рыжий' }];
  expect(resolveHint('Рыжий', expanded, null, getAliasMap(-1))).toBeNull();
  expect(expenseRoster(-1, expanded)[0]?.aliases).toBeUndefined();
  expect(resolveHint('я', roster, 'departed', getAliasMap(-1))).toBeNull();
});

it('does not link two Telegram portraits to each other through a shared payer', () => {
  saveNickname(-1, 'Рыжий', roster[0]!);
  for (const id of [10, 11]) {
    upsertMapping({ chatId: -1, tgUserId: id, providerMemberId: 's', memberName: 'Степан Иванов' });
    insertPinned(-1, 'Любит сёрфинг', { scope: 'user', tgUserId: id, subject: String(id) });
  }
  expect(searchMemory(-1, 'сёрфинг', { about: 'Рыжий', limit: 3, halfLifeDays: 30 })).toEqual([]);
});

it('reconciles repeated statements without resurrecting a forgotten nickname', () => {
  insertPinned(-1, 'Рыжий это Степан');
  insertPinned(-1, '«Рыжий» — это Степан Иванов');
  sync();
  expect(listAliases(-1)).toHaveLength(1);
  expect(getAllItems(-1)).toHaveLength(1);
  forgetNickname(-1, 'Рыжий');
  sync();
  expect(getAllItems(-1)).toEqual([]);
  expect(resolve('рыжий')).toBeNull();
});
