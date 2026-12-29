import { afterEach, expect, it, vi } from 'vitest';

const request = { style: 'Без лука', history: [], current: null, request: 'Рис' };
const recipe = {
  title: 'Рис', subtitle: 'На пару', time: '30 минут', baseServings: 2,
  nutrition: { kcal: 350, protein: 7, fat: 1, carbs: 78, assumption: 'Сухой рис' },
  ingredients: [{ key: 'i1', qty: 100, unit: 'г', name: 'риса', note: null, scalable: true }],
  steps: [{ lead: 'Вари', body: 'До готовности', timer: 600, fact: null, checklist: ['i1'] }],
  notes: [],
};
const proposal = { message: 'Готово', recipe };
const quota = () => Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 });
const openai = (result: unknown) => Response.json({
  output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }],
});
const tool = (name: string, input: unknown) => Response.json({
  stop_reason: 'tool_use', content: [{ type: 'tool_use', name, input, id: 'answer' }], usage: {},
});

async function setup(provider = 'deepseek') {
  vi.resetModules();
  for (const [name, value] of Object.entries({
    LLM_PROVIDER: provider, BOT_TOKEN: 'test', ADMIN_TELEGRAM_ID: '99', LOG_LEVEL: 'error',
    OPENAI_API_KEY: 'primary', DEEPSEEK_API_KEY: 'backup', DEEPSEEK_CHEAP_MODEL: 'filter',
    DEEPSEEK_PRECISE_MODEL: 'chef', DEEPSEEK_FALLBACK: 'none',
  })) vi.stubEnv(name, value);
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', send);
  const { cook, wantsRecipe } = await import('../src/recipes/chef.js');
  return { send, cook, wantsRecipe };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('continues the same request after quota exhaustion, checks the draft, then probes OpenAI after cooldown', async () => {
  const { send, wantsRecipe, cook } = await setup();
  send.mockResolvedValueOnce(quota())
    .mockResolvedValueOnce(tool('wishlist', { relevant: true }))
    .mockResolvedValueOnce(tool('recipe', proposal))
    .mockResolvedValueOnce(tool('review', { ...proposal, message: 'Проверено' }))
    .mockResolvedValueOnce(openai({ relevant: false }));

  expect(await wantsRecipe(request.request, false)).toBe(true);
  expect(await cook(request)).toEqual({ ...proposal, message: 'Проверено' });
  expect(send).toHaveBeenCalledTimes(4);
  const secondary = send.mock.calls.slice(1).map(([url, init]) => {
    expect(String(url)).toContain('api.deepseek.com/anthropic/v1/messages');
    expect(new Headers(init?.headers).get('x-api-key')).toBe('backup');
    return JSON.parse(String(init?.body));
  });
  expect(secondary.map(r => r.model)).toEqual(['filter', 'chef', 'chef']);
  expect(secondary.map(r => r.tools[0].name)).toEqual(['wishlist', 'recipe', 'review']);
  expect(secondary[1].tools[0].input_schema.required).toEqual(['message', 'recipe']);
  expect(JSON.parse(secondary[2].messages[0].content)).toEqual({ ...request, proposal });

  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
  expect(await wantsRecipe('Уже поели', false)).toBe(false);
  expect(String(send.mock.calls[4]![0])).toContain('api.openai.com/v1/responses');
});

it('handles exhaustion during review without regenerating, and rejects invalid backup output', async () => {
  const { send, cook } = await setup();
  send.mockResolvedValueOnce(openai(proposal)).mockResolvedValueOnce(quota())
    .mockResolvedValueOnce(tool('review', { ...proposal, recipe: { ...recipe, steps: [] } }));
  await expect(cook(request)).rejects.toMatchObject({ name: 'ZodError' });
  expect(send).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String(send.mock.calls[2]![1]?.body)).tools[0].name).toBe('review');
});

it('never treats an incomplete response or a different tool as a positive verdict', async () => {
  const { send, wantsRecipe } = await setup();
  send.mockResolvedValueOnce(quota())
    .mockResolvedValueOnce(tool('recipe', { relevant: true }))
    .mockResolvedValueOnce(Response.json({ stop_reason: 'max_tokens', content: [], usage: {} }));
  await expect(wantsRecipe('Рис', false)).rejects.toThrow('Incomplete');
  await expect(wantsRecipe('Рис', false)).rejects.toThrow('Incomplete');
});

it('does not treat a transient rate limit as exhausted quota or retry OpenAI through itself', async () => {
  const { send, wantsRecipe } = await setup('openai');
  send.mockResolvedValueOnce(Response.json({ error: { code: 'rate_limit_exceeded' } }, { status: 429 }))
    .mockResolvedValueOnce(quota());
  await expect(wantsRecipe('Рис', false)).rejects.toThrow('rate_limit_exceeded');
  await expect(wantsRecipe('Рис', false)).rejects.toMatchObject({ name: 'OpenAIQuotaError' });
  expect(send).toHaveBeenCalledTimes(2);
});
