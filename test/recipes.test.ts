import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Transformer } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { buildBot } from '../src/bot/bot.js';
import { closeDb } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { ensureAdmin } from '../src/db/repos/users.repo.js';
import { setChatTrusted, setListenOnly } from '../src/db/repos/chatSettings.repo.js';
import {
  draftForMessage, enableRecipes, enqueueRecipe, pendingRecipes, recipeTopic,
} from '../src/db/repos/recipe.repo.js';
import { recipeSchema, storedRecipeSchema } from '../src/recipes/schema.js';
import { runRecipes } from '../src/recipes/worker.js';

vi.hoisted(() => Object.assign(process.env, {
  BOT_TOKEN: 'test', ANTHROPIC_API_KEY: 'test', ADMIN_TELEGRAM_ID: '99',
  DATABASE_PATH: ':memory:', LOG_LEVEL: 'error', ENABLE_LEXICON: 'false',
  ENABLE_MEMORY: 'false', ENABLE_CHIME: 'false', OPENAI_API_KEY: 'test',
  RECIPE_SITE_URL: 'https://site.test', RECIPE_DRAFT_TOKEN: 'x'.repeat(32),
  RECIPE_MODEL: 'test-chef', RECIPE_EFFORT: 'high',
}));

const chat = { id: -1001, type: 'supergroup', title: 'Группа', is_forum: true };
const recipe = {
  nutrition: { kcal: 560, protein: 12, fat: 2, carbs: 124, assumption: 'Сухой рис' },
  title: 'Ризотто', subtitle: 'С трюфелем', time: '30 минут', baseServings: 2,
  ingredients: [{ key: 'i1', qty: 160, unit: 'г', name: 'риса', note: null, scalable: true }],
  steps: [{ lead: 'Обжарь', body: 'До прозрачности', timer: 60, fact: null, checklist: ['i1'] }],
  notes: [],
};
const proposal = { recipe, message: 'Готово' };
const reviewed = { recipe: { ...recipe, title: 'Ризотто с трюфелем' }, message: 'Готово' };

function setup() {
  const bot = buildBot('test');
  bot.botInfo = { id: 76, is_bot: true, username: 'secretary_bot', first_name: 'Secretary' } as UserFromGetMe;
  let seq = 100;
  const messages: { message_id: number; text: string; message_thread_id: number }[] = [];
  const reactions: string[] = [];
  bot.api.config.use((async (_prev, method, payload) => {
    if (method === 'sendMessage') {
      const result = { ...payload, message_id: ++seq, chat, from: bot.botInfo };
      messages.push(result);
      return { ok: true, result };
    }
    if (method === 'setMessageReaction') reactions.push(payload.reaction[0]?.emoji);
    return { ok: true, result: true };
  }) as Transformer);

  const models: any[] = [];
  const responses: unknown[] = [];
  const writes: any[] = [];
  const drafts = new Map<string, unknown>();
  vi.stubGlobal('fetch', vi.fn(async (url: URL | string, init: RequestInit) => {
    if (String(url).endsWith('/responses')) {
      models.push(JSON.parse(String(init.body)));
      const text = JSON.stringify(responses.shift());
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
    }
    const id = String(url).split('/').pop()!;
    if (new Headers(init.headers).get('authorization') !== 'Bearer ' + 'x'.repeat(32)) {
      return new Response(null, { status: 401 });
    }
    if (init.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      drafts.set(id, body);
      writes.push({ id, ...body });
      return new Response(null, { status: 204 });
    }
    return drafts.has(id) ? Response.json(drafts.get(id)) : new Response(null, { status: 404 });
  }));

  async function send(text: string, reply = 31, thread = 31, user = 1, id = ++seq) {
    await bot.handleUpdate({ update_id: id, message: {
      chat, text, message_id: id, date: 1, from: { id: user, first_name: 'Участник', is_bot: false },
      is_topic_message: true, message_thread_id: thread,
      reply_to_message: { chat, date: 1, message_id: reply },
      entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: 8 }] : [],
    } } as Update);
    return id;
  }
  async function done() {
    await vi.waitFor(() => expect(pendingRecipes()).toHaveLength(0));
    return messages.at(-1)!;
  }
  return { send, done, messages, reactions, models, responses, writes, drafts, bot };
}

beforeEach(() => {
  migrate();
  ensureAdmin(99);
  setChatTrusted(chat.id, true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  closeDb();
});

it('limits activation to admins, filters by topic and ignores unrelated replies and chatter', async () => {
  const t = setup();
  await t.send('/recipes on');
  expect(recipeTopic(chat.id, 31)).toBeUndefined();
  await t.send('/recipes on', 31, 31, 99);
  expect(recipeTopic(chat.id, 31)).toBeDefined();
  await t.send('Ризотто', 32, 32);
  await t.send('Ризотто', 77);
  setListenOnly(chat.id, true);
  await t.send('Ризотто');
  setListenOnly(chat.id, false);
  expect(t.models).toHaveLength(0);
  t.responses.push({ relevant: false });
  await t.send('Вчера ели ризотто');
  expect(t.models).toHaveLength(1);
  expect(t.writes).toHaveLength(0);
});

it('reviews before writing, answers without mutation and edits by reply on the same link', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  await t.send('/recipes style Без духовки', 31, 31, 99);
  t.responses.push({ relevant: true }, proposal, reviewed);
  const original = await t.send('Ризотто с трюфелем');
  const first = await t.done();
  expect(t.reactions).toContain('👀');
  expect(first.message_thread_id).toBe(31);
  expect(t.models.map(m => m.text.format.name)).toEqual(['wishlist', 'recipe', 'review']);
  expect(t.models[1]).toMatchObject({ model: 'test-chef', reasoning: { effort: 'high' }, store: false });
  expect(JSON.stringify(t.models[1])).toContain('Без духовки');
  expect(t.writes[0].recipe).toEqual(reviewed.recipe);
  const id = draftForMessage(chat.id, 31, original)!;
  expect(draftForMessage(chat.id, 32, first.message_id)).toBeUndefined();
  expect(first.text).toContain('https://site.test/recipes/draft-' + id);
  await t.send('Ризотто с трюфелем', 31, 31, 1, original);
  expect(t.models).toHaveLength(3);

  t.responses.push({ relevant: true }, { message: 'Можно бульоном.', recipe: null });
  await t.send('Чем заменить вино?', first.message_id);
  const question = await t.done();
  expect(question.text).toBe('Можно бульоном.');
  expect(t.writes).toHaveLength(1);

  const changed = { ...recipe, title: 'Ризотто без вина' };
  t.responses.push({ relevant: true }, proposal, { recipe: changed, message: 'Заменил.' });
  await t.send('Да, замени', question.message_id);
  const last = await t.done();
  const context = JSON.parse(t.models[6].input[0].content[0].text);
  expect(context.current).toEqual(reviewed.recipe);
  expect(context.history.at(-1).answer).toBe('Можно бульоном.');
  expect(last.text).toContain('/recipes/draft-' + id);
  expect(t.writes[1]).toMatchObject({ id, recipe: changed });
});

it('resumes saved jobs without writing twice and rejects a malformed edit', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  enqueueRecipe(chat.id, 31, 100, 'Ризотто');
  const id = draftForMessage(chat.id, 31, 100)!;
  t.drafts.set(id, { revision: 100, recipe });
  runRecipes(t.bot.api);
  expect((await t.done()).text).toContain(id);
  expect(t.models).toHaveLength(0);
  t.responses.push({ relevant: true }, proposal, { ...proposal, recipe: { ...recipe, steps: [] } });
  await t.send('Убери вино', 100);
  expect((await t.done()).text).toContain('повтори');
  expect(t.writes).toHaveLength(0);
});

it('rejects invalid quantities, timers, missing or double-counted ingredients', () => {
  for (const ingredients of [
    [{ ...recipe.ingredients[0], qty: -1 }],
    [{ ...recipe.ingredients[0], qty: null }],
    [...recipe.ingredients, ...recipe.ingredients],
  ]) expect(recipeSchema.safeParse({ ...recipe, ingredients }).success).toBe(false);
  for (const step of [{ timer: -1 }, { checklist: [] }, { checklist: ['i1', 'i1'] }]) {
    expect(recipeSchema.safeParse({ ...recipe, steps: [{ ...recipe.steps[0], ...step }] }).success).toBe(false);
  }
});

it('keeps questions before the first draft and serializes edits to a single dish', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  t.responses.push({ relevant: true }, { message: 'Какой трюфель?', recipe: null });
  await t.send('Ризотто');
  const prompt = await t.done();
  expect(t.writes).toHaveLength(0);
  const id = draftForMessage(chat.id, 31, prompt.message_id)!;
  enqueueRecipe(chat.id, 31, 110, 'Свежий', id);
  enqueueRecipe(chat.id, 31, 111, 'Без вина', id);
  t.responses.push(proposal, reviewed, proposal, reviewed);
  runRecipes(t.bot.api);
  await t.done();
  expect(t.writes.map(w => w.revision)).toEqual([110, 111]);
  expect(JSON.parse(t.models[2].input[0].content[0].text).history[0].answer).toBe('Какой трюфель?');
  expect(JSON.parse(t.models[4].input[0].content[0].text).current).toEqual(reviewed.recipe);
});

it('allows legacy drafts on read and requires complete nutrition on writes', () => {
  const { nutrition, ...legacy } = recipe;
  expect(storedRecipeSchema.safeParse(legacy).success).toBe(true);
  expect(recipeSchema.safeParse(legacy).success).toBe(false);
  expect(recipeSchema.safeParse({ ...recipe, nutrition: { ...nutrition, fat: -1 } }).success).toBe(false);
  expect(recipeSchema.safeParse(recipe).success).toBe(true);
});
