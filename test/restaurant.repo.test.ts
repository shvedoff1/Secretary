import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import {
  advanceReview, endVisit, openVisit, publishReview, publishVisit, restaurantComments,
  restaurantRatings, reviewForUser, visitForMessage, visitProgress, type Visit,
} from '../src/db/repos/restaurant.repo.js';

vi.mock('../src/logger.js', () => ({ logger: { info: vi.fn() } }));

const dir = mkdtempSync(join(process.cwd(), '.restaurant-test-'));
let messageId = 0;
beforeEach(() => {
  vi.stubEnv('DATABASE_PATH', join(dir, 'test.sqlite'));
  vi.stubEnv('BOT_TOKEN', 'test');
  vi.stubEnv('ADMIN_TELEGRAM_ID', '1');
  vi.stubEnv('ANTHROPIC_API_KEY', 'test');
  migrate();
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function rate(visit: Visit, user: number, score: number) {
  publishReview(visit, user, 'Guest', ++messageId);
  let review = reviewForUser(visit, user)!;
  for (let i = review.step; i < 5; i++) review = advanceReview(review, { kind: 'score', score })!;
  return advanceReview(review, { kind: 'submit', comment: `Guest ${user}` })!;
}

function closed(chat: number, name: string, scores: number[]) {
  const visit = publishVisit(chat, name, 1, ++messageId);
  scores.forEach((value, i) => rate(visit, i + 1, value));
  expect(endVisit(visit, 'closed')).toBe(true);
  return visit;
}

it('weights every completed review equally across visits, preserves individual visits and breaks ties by review count', () => {
  const first = closed(-1, 'Зелёный сад', [3, 5]);
  closed(-1, ' «ЗЕЛЁНЫЙ   САД» ', [5, 5, 5]);
  closed(-1, 'Выше', [5, 5]);
  closed(-1, 'А', [4, 4]);
  closed(-1, 'Я', [3, 4, 5]);
  closed(-2, 'Зелёный сад', [1, 1]);
  const cancelled = publishVisit(-1, 'Зелёный сад', 2, ++messageId);
  rate(cancelled, 1, 1);
  expect(endVisit(cancelled, 'cancelled')).toBe(true);
  const draft = publishVisit(-1, 'Зелёный сад', 2, ++messageId);
  rate(draft, 1, 1);
  const rows = restaurantRatings(-1);
  expect(rows.map(r => r.name)).toEqual(['Выше', 'Зелёный сад', 'Я', 'А']);
  expect(rows[1]).toMatchObject({ score: 4.6, visits: 2, reviews: 5, taste: 4.6 });
  expect(restaurantRatings(-1, { visitId: first.id })[0]?.score).toBe(4);
  expect(restaurantRatings(-2, { visitId: first.id })).toEqual([]);
  expect(restaurantComments(-1, { name: 'зелёный сад' })).toHaveLength(5);
  expect(restaurantComments(-2, { visitId: first.id })).toEqual([]);
});

it('survives reopening the database mid-ballot and enforces quorum, range, uniqueness and finality in storage', () => {
  const visit = publishVisit(-3, 'Бар', 1, ++messageId);
  expect(endVisit(visit, 'closed')).toBe(false);
  publishReview(visit, 1, 'Guest', ++messageId);
  expect(endVisit(visit, 'closed')).toBe(false);
  const submitted = rate(visit, 1, 4);
  publishReview(visit, 1, 'Guest', ++messageId);
  expect(visitProgress(visit)).toEqual({ ready: 1, total: 1 });
  publishReview(visit, 2, 'Guest', ++messageId);
  const start = reviewForUser(visit, 2)!;
  for (const score of [0, 3.25, 6]) expect(advanceReview(start, { kind: 'score', score })).toBeUndefined();
  expect(advanceReview(start, { kind: 'submit', comment: null })).toBeUndefined();
  expect(advanceReview(start, { kind: 'score', score: 3 })?.step).toBe(1);
  expect(advanceReview(start, { kind: 'score', score: 5 })).toBeUndefined();
  closeDb();
  migrate();
  expect(openVisit(-3, 'бар')?.id).toBe(visit.id);
  expect(visitForMessage(-4, visit.message_id)).toBeUndefined();
  expect(reviewForUser(visit, 2)).toMatchObject({ step: 1, impression: 3 });
  const second = rate(visit, 2, 5);
  expect(endVisit(visit, 'closed')).toBe(true);
  expect(endVisit(visit, 'closed')).toBe(false);
  expect(endVisit(visit, 'cancelled')).toBe(false);
  expect(advanceReview(second, { kind: 'back' })).toBeUndefined();
  expect(advanceReview(submitted, { kind: 'back' })).toBeUndefined();
  expect(restaurantRatings(-3)[0]?.score).toBe(4.3);
  expect(getDb().pragma('foreign_key_check')).toEqual([]);
});
