import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import {
  type Poll, advanceReview, endPoll, markSynced, openPoll, pendingPolls,
  pollForMessage, pollForReview, pollProgress, pollResult, publishPoll,
  publishReview, renameOpenPoll, reviewForMessage, reviewForUser,
} from '../src/db/repos/recipeRating.repo.js';

vi.mock('../src/logger.js', () => ({ logger: { info: vi.fn() } }));

const dir = mkdtempSync(join(process.cwd(), '.recipe-rating-test-'));
beforeAll(() => {
  vi.stubEnv('DATABASE_PATH', join(dir, 'test.sqlite'));
  vi.stubEnv('BOT_TOKEN', 'test');
  vi.stubEnv('ADMIN_TELEGRAM_ID', '1');
  vi.stubEnv('ANTHROPIC_API_KEY', 'test');
  migrate();
});
afterAll(() => {
  closeDb();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function rate(poll: Poll, user: number, message: number, scores: number[]) {
  publishReview(poll, user, message);
  let review = reviewForUser(poll, user)!;
  for (const score of scores) review = advanceReview(review, score)!;
  return review;
}

it('scopes polls to a topic, resumes after restart and retires stale keyboards', () => {
  const first = publishPoll(-1, 10, 'pesto', 'Спагетти', 9, 100);
  const other = publishPoll(-1, 20, 'pesto', 'Спагетти', 4, 101);
  expect(other.id).not.toBe(first.id);
  expect(openPoll(-2, 10, 'pesto')).toBeUndefined();
  expect(pollForMessage(-1, 20, 100)).toBeUndefined();
  const start = rate(first, 1, 102, []);
  for (const score of [0, 1.5, 6, 'back'] as const) {
    expect(advanceReview(start, score)).toBeUndefined();
  }
  const step = advanceReview(start, 3)!;
  expect(advanceReview(start, 5)).toBeUndefined();
  closeDb();
  migrate();
  expect(openPoll(-1, 10, 'pesto')).toEqual(first);
  expect(reviewForMessage(-1, 20, 102)).toBeUndefined();
  expect(reviewForMessage(-2, 10, 102)).toBeUndefined();
  expect(reviewForMessage(-1, 10, 102)).toEqual(step);

  const repost = publishPoll(-1, 10, 'pesto', 'Спагетти', 2, 103);
  expect(repost).toMatchObject({ id: first.id, author_id: 9, message_id: 103 });
  expect(pollForMessage(-1, 10, 100)).toBeUndefined();
  expect(endPoll(first, 'cancelled')).toBe(false);
  publishReview(repost, 1, 104);
  expect(reviewForMessage(-1, 10, 102)).toBeUndefined();
  expect(advanceReview(step, 3)).toBeUndefined();
  expect(reviewForUser(repost, 1)).toMatchObject({ message_id: 104, step: 1, cooking: 3 });
  expect(pollProgress(repost)).toEqual({ ready: 0, total: 1 });
  expect(endPoll(repost, 'closed')).toBe(false);
  expect(endPoll(repost, 'cancelled')).toBe(true);
});

it('delivers immutable sums of completed ballots only, even after promotion and restart', () => {
  const poll = publishPoll(-3, 10, 'draft-x', 'Ризотто', 1, 200);
  const submitted = rate(poll, 1, 201, [1, 2, 3, 4]);
  const editing = advanceReview(submitted, 'back')!;
  expect(endPoll(poll, 'closed')).toBe(false);
  const edited = advanceReview(editing, 5)!;
  rate(poll, 2, 202, [3, 1, 2, 4]);
  rate(poll, 3, 203, [5, 5, 5]);
  expect(pollProgress(poll)).toEqual({ ready: 2, total: 3 });
  markSynced(poll.id);
  expect(pendingPolls()).toEqual([]);
  expect(() => pollResult(poll)).toThrow();
  expect(endPoll(poll, 'closed')).toBe(true);
  expect(endPoll(poll, 'cancelled')).toBe(false);
  expect(advanceReview(edited, 'back')).toBeUndefined();
  publishReview(poll, 4, 204);
  expect(reviewForUser(poll, 4)).toBeUndefined();
  const totals = { slug: 'draft-x', count: 2, cooking: 4, ingredients: 3, value: 5, overall: 9 };
  expect(pollResult(poll)).toEqual(totals);

  const next = publishPoll(-3, 10, 'draft-x', 'Ризотто', 2, 205);
  const review = rate(next, 1, 206, [4, 5, 5, 5]);
  renameOpenPoll(-3, 10, 'draft-x', 'risotto');
  expect(openPoll(-3, 10, 'draft-x')).toBeUndefined();
  expect(openPoll(-3, 10, 'risotto')?.id).toBe(next.id);
  expect(pollForReview(review).slug).toBe('risotto');
  expect(endPoll(next, 'cancelled')).toBe(true);
  expect(() => pollResult(next)).toThrow();
  closeDb();
  migrate();
  expect(pendingPolls()).toEqual([{ ...poll, status: 'closed' }]);
  expect(pollResult(poll)).toEqual(totals);
  markSynced(poll.id);
  expect(pendingPolls()).toEqual([]);
  expect(getDb().pragma('foreign_key_check')).toEqual([]);
});

it('preserves both open ballots when publication is retried after a public poll started', () => {
  const draft = publishPoll(-4, 10, 'draft-x', 'Ризотто', 1, 100);
  const draftReview = rate(draft, 1, 101, [1]);
  const published = publishPoll(-4, 10, 'risotto', 'Ризотто', 2, 102);
  const publicReview = rate(published, 2, 103, [4]);
  renameOpenPoll(-4, 10, 'draft-x', 'risotto');
  expect(openPoll(-4, 10, 'risotto')).toEqual(published);
  expect(advanceReview(draftReview, 2)?.step).toBe(2);
  expect(advanceReview(publicReview, 3)?.step).toBe(2);
});
