import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { closeDb } from '../src/db/client.js';
import {
  setChatMode,
  setPersonaPrompt,
  setChatHumorEnabled,
  setChatSlangEnabled,
} from '../src/db/repos/chatSettings.repo.js';
import { insertPinned } from '../src/db/repos/memoryItem.repo.js';
import { recordTerms } from '../src/db/repos/lexicon.repo.js';
import { prepareQuip, renderConfirmed, takeCurrentQuip } from '../src/bot/flows/preview.js';

const title = 'Пышка и 3 глинтвейна';
const aside = 'У пышки сегодня тёплая компания.';
const requests: { system: string; input: string }[] = [];

beforeEach(() => {
  Object.assign(process.env, {
    BOT_TOKEN: 'test',
    ANTHROPIC_API_KEY: 'test',
    ADMIN_TELEGRAM_ID: '1',
    DATABASE_PATH: ':memory:',
    OPENAI_API_KEY: 'test',
    ENABLE_EXPENSE_QUIP: 'true',
    ENABLE_SLANG: 'true',
    ENABLE_MEMORY: 'true',
  });
  migrate();
  requests.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      const { messages } = JSON.parse(init.body);
      requests.push({ system: messages[0].content, input: messages[1].content });
      return Response.json({ choices: [{ message: { content: aside } }] });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  closeDb();
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

it('uses only this chat’s custom voice, style directives and enabled vocabulary', async () => {
  setChatMode(-1, 'custom');
  setPersonaPrompt(-1, 'Ты ироничный дворецкий.');
  setChatHumorEnabled(-1, true);
  insertPinned(-1, 'Не ставь эмодзи.', { scope: 'persona' });
  insertPinned(-1, 'Секретный факт про плательщика.');
  insertPinned(-2, 'Чужой стиль', { scope: 'persona' });
  recordTerms(-1, [{ term: 'пышечка', gloss: 'пышка' }]);
  recordTerms(-2, [{ term: 'чужое', gloss: 'другой чат' }]);
  prepareQuip('p', title, -1);
  await flush();
  const { system, input } = requests[0]!;
  expect(input).toContain(title);
  expect(system).toContain('ироничный дворецкий');
  expect(system).toContain('Не ставь эмодзи');
  expect(system).toContain('«пышечка» — пышка');
  expect(system).not.toMatch(/surfer|🤙|🌊|чужо|Секретный|2010|Швед/i);

  const draft = {
    title,
    amountMinor: 201000,
    currency: 'RUB',
    confidence: 1,
    unresolved: [],
    payers: [{ memberId: 'Швед' }],
    profiteers: ['Антон', 'Швед', 'Степан'].map((memberId) => ({ memberId })),
  };
  const rendered = renderConfirmed(draft, (id) => id, 'splid', takeCurrentQuip('p', -1));
  expect(rendered).toBe(renderConfirmed(draft, (id) => id, 'splid') + '\n\n' + aside);
  expect(rendered).toContain('2010.00 RUB');
  expect(rendered).toContain('Платил: Швед');
  expect(requests).toHaveLength(1);
});

it.each([
  ['secretary', 'surfer bro'],
  ['funny', 'JOKESTER'],
  ['dota', 'Dota 2'],
  ['assistant', 'calm'],
  ['custom', 'calm'],
] as const)('uses the %s voice when humor is enabled', async (mode, expected) => {
  setChatMode(-1, mode);
  setChatHumorEnabled(-1, true);
  prepareQuip('p', title, -1);
  await flush();
  expect(requests[0]!.system).toContain(expected);
  if (mode !== 'secretary') expect(requests[0]!.system).not.toMatch(/surfer|🤙|🌊/i);
  expect(takeCurrentQuip('p', -1)).toBe(aside);
});

it('honours the tutor lock and chat humor switch', () => {
  setChatMode(-1, 'tutor');
  setChatHumorEnabled(-1, true);
  prepareQuip('p', title, -1);
  setChatMode(-1, 'funny');
  setChatHumorEnabled(-1, false);
  prepareQuip('p', title, -1);
  expect(requests).toHaveLength(0);
});

it('discards stale tone after changes, including slang and humor switches', async () => {
  setChatMode(-1, 'custom');
  setPersonaPrompt(-1, 'Пират');
  recordTerms(-1, [{ term: 'пиастры', gloss: 'деньги' }]);
  prepareQuip('p', title, -1);
  await flush();
  setPersonaPrompt(-1, 'Поэт');
  expect(takeCurrentQuip('p', -1)).toBeUndefined();
  prepareQuip('p', title, -1);
  await flush();
  setChatSlangEnabled(-1, false);
  expect(takeCurrentQuip('p', -1)).toBeUndefined();
  prepareQuip('p', title, -1);
  await flush();
  expect(requests.at(-1)!.system).not.toContain('пиастры');
  setChatHumorEnabled(-1, false);
  expect(takeCurrentQuip('p', -1)).toBeUndefined();
});
