import { z } from 'zod';
import { loadConfig } from '../config.js';
import type { PollResult } from '../db/repos/recipeRating.repo.js';
import { type Recipe, storedRecipeSchema } from './schema.js';

export function recipeSiteConfigured(): boolean {
  const cfg = loadConfig();
  return !!(cfg.RECIPE_SITE_URL && cfg.RECIPE_DRAFT_TOKEN);
}

export function recipesConfigured(): boolean {
  return recipeSiteConfigured() && !!loadConfig().OPENAI_API_KEY;
}

export function recipeLink(slug: string): string {
  return new URL(`/recipes/${slug}`, loadConfig().RECIPE_SITE_URL).href;
}

export function draftLink(id: string): string {
  return recipeLink(`draft-${id}`);
}

// Extract just the UUID from a slug or the site's own canonical link.
// Authenticated requests are always built from the configured origin.
const draftUuid = z.uuidv4();
export function draftIdForRating(query: string): string | undefined {
  const prefix = draftLink('');
  const id = query.startsWith('draft-') ? query.slice('draft-'.length)
    : query.startsWith(prefix) ? query.slice(prefix.length).split(/[?#]/)[0]!.replace(/\/$/, '')
    : undefined;
  return draftUuid.safeParse(id).data?.toLowerCase();
}

async function call(path: string, method = 'GET', body?: unknown) {
  const cfg = loadConfig();
  const url = new URL(`/api/${path}`, cfg.RECIPE_SITE_URL);
  return fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${cfg.RECIPE_DRAFT_TOKEN}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
}

const publicSlug = z.string().regex(/^(?!draft-)[a-z0-9][a-z0-9-]*$/);
const entry = z.strictObject({ slug: publicSlug, title: z.string().trim().min(1).max(200) });
export type CatalogEntry = z.infer<typeof entry>;

export async function currentDraft(id: string) {
  const res = await call(`recipe-drafts/${id}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Draft read HTTP ${res.status}`);
  return z.strictObject({
    revision: z.number().int().positive(), recipe: storedRecipeSchema, publishedSlug: publicSlug.optional(),
  }).parse(await res.json());
}

export async function saveDraft(id: string, revision: number, recipe: Recipe) {
  const res = await call(`recipe-drafts/${id}`, 'PUT', { revision, recipe });
  if (res.status !== 204) throw new Error(`Draft write HTTP ${res.status}`);
}

export async function publicRecipes(): Promise<CatalogEntry[]> {
  const res = await call('recipes');
  if (!res.ok) throw new Error(`Recipe list HTTP ${res.status}`);
  return entry.array().parse(await res.json());
}

export async function publishDraft(id: string, revision: number) {
  const res = await call(`recipe-drafts/${id}/publish`, 'POST', { revision });
  if (res.status === 409) return null;
  if (!res.ok) throw new Error(`Recipe publication HTTP ${res.status}`);
  return entry.parse(await res.json());
}

export async function sendRating(id: string, totals: PollResult) {
  const res = await call(`recipe-ratings/${id}`, 'PUT', totals);
  if (res.status !== 204) throw new Error(`Rating write HTTP ${res.status}`);
}
