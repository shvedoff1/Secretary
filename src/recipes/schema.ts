import { z } from 'zod';

// Wire contract shared with the draft endpoint. Keep all fields required
// (nullable where necessary) for strict OpenAI Structured Outputs.
const line = z.string().trim().min(1).max(200);
const paragraph = z.string().trim().min(1).max(1500);
const key = z.string().regex(/^i[1-9][0-9]?$/);

export const recipeSchema = z.strictObject({
  title: line,
  subtitle: paragraph,
  time: line,
  baseServings: z.number().int().min(1).max(12),
  ingredients: z.array(z.strictObject({
    key,
    name: line,
    qty: z.number().positive().max(100000).nullable(),
    unit: line.nullable(),
    note: line.nullable(),
    scalable: z.boolean(),
  })).min(1).max(60),
  steps: z.array(z.strictObject({
    lead: line,
    body: paragraph,
    fact: paragraph.nullable(),
    timer: z.number().int().min(1).max(86400).nullable(),
    checklist: z.array(key).max(60),
  })).min(1).max(40),
  notes: z.array(z.strictObject({ title: line, body: paragraph })).max(12),
}).refine((recipe) => {
  const keys = new Set(recipe.ingredients.map((i) => i.key));
  if (keys.size !== recipe.ingredients.length) return false;
  if (recipe.ingredients.some((i) => i.qty === null && (!i.note || i.scalable || i.unit))) {
    return false;
  }
  // Each checklist shows the full amount. Count each ingredient exactly once.
  for (const step of recipe.steps) {
    for (const id of step.checklist) if (!keys.delete(id)) return false;
  }
  return keys.size === 0;
}, 'Check amounts and assign each ingredient exactly once');

export type Recipe = z.infer<typeof recipeSchema>;
