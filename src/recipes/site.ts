import { z } from 'zod';
import { loadConfig } from '../config.js';
import { type Recipe, storedRecipeSchema } from './schema.js';

export function recipesConfigured(): boolean {
  const cfg = loadConfig();
  return !!(cfg.RECIPE_SITE_URL && cfg.RECIPE_DRAFT_TOKEN && cfg.OPENAI_API_KEY);
}

export function draftLink(id: string): string {
  return new URL(`/recipes/draft-${id}`, loadConfig().RECIPE_SITE_URL).href;
}

async function call(id: string, body?: string) {
  const cfg = loadConfig();
  const url = new URL(`/api/recipe-drafts/${id}`, cfg.RECIPE_SITE_URL);
  return fetch(url, {
    method: body ? 'PUT' : 'GET',
    headers: {
      authorization: `Bearer ${cfg.RECIPE_DRAFT_TOKEN}`,
      'content-type': 'application/json',
    },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
}

export async function currentDraft(id: string) {
  const res = await call(id);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Draft read HTTP ${res.status}`);
  return z.strictObject({ revision: z.number().int().positive(), recipe: storedRecipeSchema })
    .parse(await res.json());
}

export async function saveDraft(id: string, revision: number, recipe: Recipe) {
  const res = await call(id, JSON.stringify({ revision, recipe }));
  if (res.status !== 204) throw new Error(`Draft write HTTP ${res.status}`);
}
