import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Transformer } from 'grammy';
import type { Message, Update, UserFromGetMe } from 'grammy/types';
import { buildBot } from '../src/bot/bot.js';
import { closeDb } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import { ensureAdmin } from '../src/db/repos/users.repo.js';
import { setChatTrusted, setListenOnly } from '../src/db/repos/chatSettings.repo.js';
import { readLog } from '../src/db/repos/chatLog.repo.js';
import {
  draftForMessage, enableRecipes, enqueueRecipe, pendingRecipes, recipeTopic,
} from '../src/db/repos/recipe.repo.js';
import { recipeSchema, storedRecipeSchema } from '../src/recipes/schema.js';
import * as chef from '../src/recipes/chef.js';
import * as site from '../src/recipes/site.js';
import { runRecipes } from '../src/recipes/worker.js';
import { retryRatings } from '../src/recipes/ratings.js';
import { openPoll, pendingPolls, reviewForUser } from '../src/db/repos/recipeRating.repo.js';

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
  const messages: Message.TextMessage[] = [];
  const reactions: string[] = [];
  let answer = '';
  bot.api.config.use((async (_prev, method, payload) => {
    if (method === 'sendMessage') {
      const result = { ...payload, message_id: ++seq, chat, from: bot.botInfo, date: 1, is_topic_message: true };
      messages.push(result);
      return { ok: true, result };
    }
    if (method === 'answerCallbackQuery') answer = payload.text ?? '';
    if (method === 'editMessageText' || method === 'editMessageReplyMarkup') {
      const index = messages.findIndex(m => m.message_id === payload.message_id);
      const result = { ...messages[index], ...payload, reply_markup: payload.reply_markup };
      messages[index] = result;
      return { ok: true, result };
    }
    if (method === 'setMessageReaction') reactions.push(payload.reaction[0]?.emoji);
    return { ok: true, result: true };
  }) as Transformer);

  const models: any[] = [];
  const responses: unknown[] = [];
  const writes: any[] = [];
  const drafts = new Map<string, unknown>();
  const catalog = [{ slug: 'tiramisu', title: 'Тирамису' }];
  const ratings: { id: string; body: unknown }[] = [];
  let unavailable = false;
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
    if (String(url) === 'https://site.test/api/recipes') return Response.json(catalog);
    if (String(url).startsWith('https://site.test/api/recipe-ratings/') && init.method === 'PUT') {
      ratings.push({ id, body: JSON.parse(String(init.body)) });
      return new Response(null, { status: unavailable ? 503 : 204 });
    }
    if (id === 'publish' && init.method === 'POST') {
      const key = String(url).split('/').at(-2)!;
      const draft = drafts.get(key) as typeof reviewed & { revision: number; publishedSlug?: string };
      if (draft.revision !== JSON.parse(String(init.body)).revision) return new Response(null, { status: 409 });
      const entry = { slug: 'risotto', title: draft.recipe.title };
      if (!draft.publishedSlug) catalog.push(entry);
      draft.publishedSlug = entry.slug;
      return Response.json(entry);
    }
    if (init.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      drafts.set(id, body);
      writes.push({ id, ...body });
      return new Response(null, { status: 204 });
    }
    return drafts.has(id) ? Response.json(drafts.get(id)) : new Response(null, { status: 404 });
  }));

  async function send(text: string, reply = 31, thread = 31, user = 1, id = ++seq, extra = {}) {
    await bot.handleUpdate({ update_id: id, message: {
      chat, text, message_id: id, date: 1, from: { id: user, first_name: 'Участник', is_bot: false },
      is_topic_message: true, message_thread_id: thread,
      reply_to_message: { chat, date: 1, message_id: reply },
      entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: 8 }] : [],
      ...extra,
    } } as Update);
    return id;
  }
  async function done() {
    await vi.waitFor(() => expect(pendingRecipes()).toHaveLength(0));
    return messages.at(-1)!;
  }
  const latest = () => messages.at(-1)!;
  const current = (id: number) => messages.find(m => m.message_id === id)!;
  async function tap(user: number, target: Message.TextMessage | number, data: string) {
    answer = '';
    await bot.handleUpdate({ update_id: ++seq, callback_query: {
      id: String(seq), chat_instance: 'group', from: { id: user, first_name: 'Участник', is_bot: false },
      data, message: typeof target === 'number' ? current(target) : target,
    } } as Update);
    return answer;
  }
  async function rate(user: number, survey: number, scores: number[]) {
    await tap(user, survey, 'rc:join');
    const ballot = latest().message_id;
    for (const [step, score] of scores.entries()) await tap(user, ballot, `rc:score:${step}:${score}`);
    return ballot;
  }
  return {
    send, done, messages, reactions, models, responses, writes, drafts, bot, tap, rate,
    latest, current, catalog, ratings, setUnavailable: (value: boolean) => { unavailable = value; },
  };
}

beforeEach(() => {
  migrate();
  ensureAdmin(99);
  setChatTrusted(chat.id, true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  closeDb();
});

it('limits activation to admins, filters by topic and ignores unrelated replies and chatter', async () => {
  const t = setup();
  await t.send('/recipes on');
  expect(recipeTopic(chat.id, 31)).toBeUndefined();
  await t.send('/recipes on', 31, 31, 99);
  expect(recipeTopic(chat.id, 31)).toBeDefined();
  expect(t.latest().text).toContain('Черновики открыты всем на сайте');
  expect(t.latest().text).toContain('https://site.test/recipes/drafts');
  await t.send('/recipes');
  expect(t.latest().text).toContain('https://site.test/recipes/drafts');
  expect(t.latest().text).toContain('кандидаты в основной раздел');
  expect(t.latest().text).toContain('/recipes new');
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

it('reports classifier failures without passing requests to ordinary chat or losing the edit context', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  const classifier = vi.spyOn(chef, 'wantsRecipe').mockRejectedValue(new Error('unavailable'));
  await t.send('Ризотто');
  expect(t.latest().text).toContain('Сбой');
  expect(t.latest().text).toContain('/recipes new');
  expect(readLog(chat.id, { limit: 1 })).toEqual([]);
  expect(t.writes).toEqual([]);

  t.responses.push(proposal, reviewed);
  await t.send('/recipes new Ризотто');
  const draft = await t.done();
  expect(draft.text).toContain('/recipes/draft-');
  await t.send('Замени вино', draft.message_id);
  expect(t.latest().text).toContain('Попробуй ещё раз под рецептом');
  expect(t.latest().text).not.toContain('/recipes new');
  expect(classifier).toHaveBeenCalledTimes(2);
  expect(t.writes).toHaveLength(1);
});

it('queues a fresh reviewed recipe once for any member, using only the explicit new command argument', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  await t.send('/recipes new');
  expect(t.latest().text).toContain('Укажи блюдо');
  expect(t.models).toEqual([]);
  t.responses.push(proposal, reviewed);
  const original = await t.send('/recipes new Ризотто');
  const previous = await t.done();
  t.responses.push(proposal, reviewed);
  const command = '/recipes new   Ризотто с трюфелем\nНа две порции';
  const second = await t.send(command, previous.message_id, 31, 2);
  await t.done();
  await t.send(command, previous.message_id, 31, 2, second);
  expect(t.models.map(m => m.text.format.name)).toEqual(['recipe', 'review', 'recipe', 'review']);
  expect(JSON.parse(t.models[2].input[0].content[0].text)).toMatchObject({
    request: 'Ризотто с трюфелем\nНа две порции', current: null, history: [],
  });
  expect(t.writes).toHaveLength(2);
  expect(t.writes[1]).toMatchObject({ recipe: reviewed.recipe, revision: second });
  expect(draftForMessage(chat.id, 31, second)).not.toBe(draftForMessage(chat.id, 31, original));
});

it('guards explicit drafts and reports disabled creation in topic status', async () => {
  const t = setup();
  const command = '/recipes new Ризотто';
  await t.send(command);
  expect(t.latest().text).toContain('/recipes on');
  enableRecipes(chat.id, 31);
  await t.send(command, 31, 31, 1, undefined, { forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'Гость' } });
  await t.send(command, 31, 31, 1, undefined, { sender_chat: chat });
  expect(t.messages).toHaveLength(1);
  setListenOnly(chat.id, true);
  for (const text of ['/recipes', command]) {
    await t.send(text);
    expect(t.latest().text).toContain('/listen');
  }
  setListenOnly(chat.id, false);
  vi.spyOn(site, 'recipesConfigured').mockReturnValue(false);
  for (const text of ['/recipes', command]) {
    await t.send(text);
    expect(t.latest().text).toContain('ключ OpenAI');
  }
  vi.spyOn(site, 'recipeSiteConfigured').mockReturnValue(false);
  await t.send('/recipes');
  expect(t.latest().text).toContain('подключение к сайту');
  expect(pendingRecipes()).toEqual([]);
  expect(t.models).toEqual([]);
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
  expect(first.text).toContain('Черновик открыт всем на сайте');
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

it('rates an existing site recipe by picker, link or name, and retries the same anonymous totals', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  await t.send('/recipes rate');
  expect(t.latest().text).toContain('Выбери рецепт');
  await t.tap(1, t.latest(), 'rc:pick:tiramisu');
  const first = t.latest();
  expect(first.text).toContain('https://site.test/recipes/tiramisu');
  expect(first.text).not.toContain('«Черновик»');
  expect(first.message_thread_id).toBe(31);
  expect(await t.tap(1, first, 'rc:finish')).toContain('хотя бы одна');
  const poll = openPoll(chat.id, 31, 'tiramisu')!;
  const ballot = await t.rate(2, first.message_id, []);
  const initial = t.current(ballot);
  expect(initial.text).toContain('Сложность приготовления');
  expect(await t.tap(1, ballot, 'rc:score:0:1')).toContain('чужая');
  await t.tap(2, ballot, 'rc:score:0:2');
  await t.tap(2, initial, 'rc:score:0:5');
  expect(t.current(ballot).text).toContain('Сложность ингредиентов');
  expect(reviewForUser(poll, 2)).toMatchObject({ step: 1, cooking: 2 });
  await t.tap(2, ballot, 'rc:score:1:3');
  expect(t.current(ballot).text).toContain('Вкус ↔ сложность');
  await t.tap(2, ballot, 'rc:score:2:5');
  expect(t.current(ballot).text).toContain('Общая оценка');
  await t.tap(2, ballot, 'rc:score:3:3');
  await t.tap(2, ballot, 'rc:back:4');
  await t.tap(2, ballot, 'rc:score:3:5');
  expect(await t.tap(2, ballot, 'rc:mine')).toContain('Общая оценка — 5');

  await t.send('/recipes rate https://site.test/recipes/tiramisu/?lang=ru', 31, 31, 2);
  await t.send('/recipes rate ТИРАМИСУ', 31, 31, 2);
  const survey = t.latest().message_id;
  expect(openPoll(chat.id, 31, 'tiramisu')).toMatchObject({ id: poll.id, message_id: survey, author_id: 1 });
  expect(await t.tap(1, first, 'rc:finish')).toContain('устарела');
  await t.rate(1, survey, [1, 2, 3, 4]);
  await t.rate(3, survey, [5]);
  expect(await t.tap(2, survey, 'rc:finish')).toContain('автор');
  await t.tap(1, survey, 'rc:finish');
  expect(t.current(survey).text).toContain('только готовые');
  expect(t.ratings).toEqual([]);
  t.setUnavailable(true);
  await t.tap(1, survey, 'rc:confirm-finish');
  expect(t.current(survey).text).toContain('Общая оценка — 4,50');
  expect(t.current(survey).text).toContain('Повторю');
  expect(t.ratings).toEqual([{ id: poll.id, body: {
    slug: 'tiramisu', count: 2, cooking: 3, ingredients: 5, value: 8, overall: 9,
  } }]);
  expect(pendingPolls()).toHaveLength(1);
  t.setUnavailable(false);
  await retryRatings();
  await retryRatings();
  expect(t.ratings).toEqual([t.ratings[0], t.ratings[0]]);
  expect(pendingPolls()).toEqual([]);
  await t.send('/recipes rating');
  expect(t.latest().text).toContain('https://site.test/recipes/rating');
  expect(t.models).toEqual([]);
});

it('binds draft actions to their topic, checks admin and revision, and keeps votes through publication', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  enableRecipes(chat.id, 32);
  t.responses.push({ relevant: true }, proposal, reviewed);
  const original = await t.send('Ризотто');
  const first = await t.done();
  const id = draftForMessage(chat.id, 31, original)!;
  await t.send('/recipes publish', first.message_id, 32, 99);
  expect(t.latest().text).toContain('в этой теме');
  expect(await t.tap(1, first, 'rc:publish')).toContain('администратор');
  await t.tap(99, first, 'rc:publish');
  const confirmation = t.latest();
  const confirm = `rc:confirm:${first.message_id}:${original}`;
  expect(confirmation.text).toContain('основном разделе');
  expect(confirmation.text).toContain('Оценки сохранятся');
  expect(await t.tap(1, confirmation, confirm)).toContain('администратор');
  t.drafts.set(id, { revision: 120, recipe });
  await t.tap(99, confirmation, confirm);
  expect(t.current(confirmation.message_id).text).toContain('изменился');
  expect(t.catalog).toHaveLength(1);

  await t.send('/recipes rate', first.message_id);
  const old = t.latest().message_id;
  expect(t.current(old).text).toContain('Черновик уже открыт всем на сайте');
  expect(t.current(old).text).toContain('ссылка на рецепт, пометка «Черновик» и оценки без имён');
  await t.rate(1, old, [1, 2, 3, 4]);
  await t.tap(1, old, 'rc:finish');
  expect(t.current(old).text).toContain('https://site.test/recipes/rating');
  expect(t.current(old).text).not.toMatch(/после публикации|Повторю|draft-/);
  expect(t.ratings[0]!.body).toMatchObject({ slug: 'draft-' + id });
  expect(t.catalog).toHaveLength(1);
  await t.tap(1, first, 'rc:rate');
  const survey = t.latest().message_id;
  const poll = openPoll(chat.id, 31, 'draft-' + id)!;
  await t.rate(2, survey, [2, 3, 5, 5]);
  await t.send('/recipes publish', original, 31, 99);
  const second = t.latest().message_id;
  await t.tap(99, second, `rc:confirm:${original}:120`);
  expect(t.current(second).text).toContain('https://site.test/recipes/risotto');
  expect(openPoll(chat.id, 31, 'risotto')?.id).toBe(poll.id);
  await t.tap(1, survey, 'rc:finish');
  expect(t.ratings[1]!.body).toMatchObject({ slug: 'risotto', overall: 5 });
  await t.tap(1, first, 'rc:rate');
  expect(t.latest().text).toContain('https://site.test/recipes/risotto');
  expect(t.latest().text).not.toContain('«Черновик»');
  expect(t.models).toHaveLength(3);
  t.responses.push({ relevant: true }, proposal, reviewed);
  await t.send('Убери трюфель', first.message_id, 31, 1, 150);
  expect((await t.done()).text).toContain('уже опубликован');
  expect(t.writes).toHaveLength(1);
});

it('rates a public draft by slug or site link without granting another topic edit or publish access', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  enableRecipes(chat.id, 32);
  t.responses.push({ relevant: true }, proposal, reviewed);
  const original = await t.send('Ризотто');
  const first = await t.done();
  const id = draftForMessage(chat.id, 31, original)!;
  const slug = `draft-${id}`;
  const url = `https://site.test/recipes/${slug}`;
  const request = await t.send(`/recipes rate ${slug}`, 32, 32);
  const poll = openPoll(chat.id, 32, slug)!;
  expect(poll.title).toBe(reviewed.recipe.title);
  expect(t.latest().text).toContain(url);
  expect(draftForMessage(chat.id, 32, request)).toBeUndefined();
  expect(draftForMessage(chat.id, 32, poll.message_id)).toBeUndefined();
  await t.rate(1, poll.message_id, [3, 4, 5, 5]);

  await t.send(`/recipes rate ${url}/?lang=ru#steps`, 32, 32);
  expect(openPoll(chat.id, 32, slug)).toMatchObject({ id: poll.id, message_id: t.latest().message_id });
  await t.send('/recipes publish', t.latest().message_id, 32, 99);
  expect(t.latest().text).toContain('в этой теме');
  await t.send(`/recipes publish ${url}`, 32, 32, 99);
  expect(t.latest().text).toContain('в этой теме');
  expect(t.catalog).toHaveLength(1);

  await t.tap(99, first, 'rc:publish');
  await t.tap(99, t.latest(), `rc:confirm:${first.message_id}:${original}`);
  await t.send(`/recipes rate ${url}`, 32, 32);
  expect(t.latest().text).toContain('https://site.test/recipes/risotto');
  expect(openPoll(chat.id, 32, 'risotto')?.id).toBe(poll.id);
  await t.tap(1, t.latest(), 'rc:finish');
  expect(t.ratings[0]).toMatchObject({ id: poll.id, body: { slug: 'risotto', overall: 5 } });
  expect(t.writes).toHaveLength(1);
  expect(t.models).toHaveLength(3);
});

it('only reads a draft for an exact UUID v4 slug or a link under the configured site', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  const id = '01122334-4556-4778-899a-abbccddeeff0';
  const slug = `draft-${id}`;
  for (const query of [
    'draft-not-a-uuid', slug.replace('-4778-', '-1778-'), slug.replace('-899a-', '-099a-'),
    `${slug}/publish`, `https://other.test/recipes/${slug}`, `https://site.test:8443/recipes/${slug}`,
    `https://site.test@other.test/recipes/${slug}`, `https://site.test/other/${slug}`,
    `https://site.test/recipes/${slug}/publish`, `https://site.test/recipes/draft-../${id}`,
  ]) {
    await t.send(`/recipes rate ${query}`);
    expect(t.latest().text).toContain('Выбери рецепт');
  }
  const calls = vi.mocked(fetch).mock.calls;
  expect(calls.every(([url]) => String(url) === 'https://site.test/api/recipes')).toBe(true);
  await t.send(`/recipes rate ${slug}`);
  expect(t.latest().text).toContain('не найден');
  expect(String(calls.at(-1)?.[0])).toBe(`https://site.test/api/recipe-drafts/${id}`);
  expect(openPoll(chat.id, 31, slug)).toBeUndefined();
});

it('retries a draft rating after an outage without asking for publication', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  t.responses.push({ relevant: true }, proposal, reviewed);
  const original = await t.send('Ризотто');
  await t.done();
  await t.send('/recipes rate', original);
  const survey = t.latest().message_id;
  await t.rate(1, survey, [1, 2, 3, 4]);
  t.setUnavailable(true);
  await t.tap(1, survey, 'rc:finish');
  expect(t.current(survey).text).toContain('Повторю отправку автоматически');
  expect(t.current(survey).text).not.toContain('после публикации');
  expect(pendingPolls()).toHaveLength(1);
  t.setUnavailable(false);
  await retryRatings();
  expect(pendingPolls()).toEqual([]);
  expect(t.ratings).toEqual([t.ratings[0], t.ratings[0]]);
});

it('blocks off-topic taps and unlisted links and never submits cancelled polls', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  await t.send('/recipes rate https://other.example/recipes/tiramisu');
  expect(openPoll(chat.id, 31, 'tiramisu')).toBeUndefined();
  await t.send('/recipes rate tiramisu');
  const survey = t.latest();
  setListenOnly(chat.id, true);
  expect(await t.tap(1, survey, 'rc:join')).toContain('активная тема');
  setListenOnly(chat.id, false);
  await t.send('/recipes off', 31, 31, 99);
  expect(await t.tap(1, survey, 'rc:join')).toContain('активная тема');
  enableRecipes(chat.id, 31);
  expect(await t.tap(1, survey, 'rc:confirm-cancel')).toContain('недоступна');
  await t.rate(1, survey.message_id, [1, 1, 1, 1]);
  await t.tap(99, survey, 'rc:cancel');
  await t.tap(99, survey.message_id, 'rc:confirm-cancel');
  expect(t.current(survey.message_id).text).toContain('отменён');
  expect(openPoll(chat.id, 31, 'tiramisu')).toBeUndefined();
  await retryRatings();
  expect(t.ratings).toEqual([]);
  expect(t.models).toEqual([]);
});

it('pages through a changing catalogue and selects by slug even when titles match', async () => {
  const t = setup();
  enableRecipes(chat.id, 31);
  for (let i = 1; i <= 10; i++) t.catalog.push({ slug: `cake-${i}`, title: 'Пирог' });
  await t.send('/recipes rate Пирог');
  const menu = t.latest().message_id;
  expect(t.current(menu).text).toContain('Выбери рецепт');
  await t.tap(1, menu, 'rc:page:1');
  t.catalog.reverse();
  await t.tap(1, menu, 'rc:pick:cake-10');
  expect(t.latest().text).toContain('https://site.test/recipes/cake-10');
  expect(openPoll(chat.id, 31, 'cake-10')).toBeDefined();
});
