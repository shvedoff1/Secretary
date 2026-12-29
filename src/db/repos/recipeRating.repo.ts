import { randomUUID } from 'node:crypto';
import { getDb } from '../client.js';

export const criteria = [
  ['cooking', 'Сложность приготовления', '1 — приготовить легко, 5 — очень сложно'],
  ['ingredients', 'Сложность ингредиентов', '1 — всё легко найти, 5 — очень трудно достать'],
  ['value', 'Вкус ↔ сложность', '1 — вкус не оправдывает усилий, 5 — точно стоит труда'],
  ['overall', 'Общая оценка', '1 — плохо, 5 — отлично'],
] as const;
export const SUBMITTED = criteria.length;
type Scores<T> = Record<(typeof criteria)[number][0], T>;

export interface Poll {
  id: string;
  chat_id: number;
  thread_id: number;
  slug: string;
  title: string;
  author_id: number;
  message_id: number;
  status: 'open' | 'closed' | 'cancelled';
  synced: 0 | 1;
}

export interface Review extends Scores<number | null> {
  chat_id: number;
  thread_id: number;
  poll_id: string;
  user_id: number;
  message_id: number;
  step: number;
}

export function openPoll(chat: number, thread: number, slug: string) {
  return getDb().prepare<[number, number, string], Poll>(`SELECT * FROM recipe_poll
    WHERE chat_id = ? AND thread_id = ? AND slug = ? AND status = 'open'`).get(chat, thread, slug);
}

export function pollForMessage(chat: number, thread: number, messageId: number) {
  return getDb().prepare<[number, number, number], Poll>(`SELECT * FROM recipe_poll
    WHERE chat_id = ? AND thread_id = ? AND message_id = ?`).get(chat, thread, messageId);
}

export function publishPoll(
  chat: number, thread: number, slug: string, title: string, authorId: number, messageId: number,
): Poll {
  return getDb().prepare(`INSERT INTO recipe_poll
    (id, chat_id, thread_id, slug, title, author_id, message_id) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id, thread_id, slug) WHERE status = 'open'
    DO UPDATE SET message_id = excluded.message_id, title = excluded.title RETURNING *`)
    .get(randomUUID(), chat, thread, slug, title, authorId, messageId) as Poll;
}

// If a public poll was already started during a retry of the publication,
// keep both polls usable. The site accepts either slug for the same recipe.
export function renameOpenPoll(chat: number, thread: number, oldSlug: string, newSlug: string) {
  getDb().prepare(`UPDATE OR IGNORE recipe_poll SET slug = ?
    WHERE chat_id = ? AND thread_id = ? AND slug = ? AND status = 'open'`)
    .run(newSlug, chat, thread, oldSlug);
}

export function pollProgress(poll: Poll) {
  return getDb().prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE step = ?) AS ready
    FROM recipe_review WHERE poll_id = ?`).get(SUBMITTED, poll.id) as { ready: number; total: number };
}

export function reviewForUser(poll: Poll, userId: number) {
  return getDb().prepare<[string, number], Review>('SELECT * FROM recipe_review WHERE poll_id = ? AND user_id = ?')
    .get(poll.id, userId);
}

export function reviewForMessage(chat: number, thread: number, messageId: number) {
  return getDb().prepare<[number, number, number], Review>(`SELECT * FROM recipe_review
    WHERE chat_id = ? AND thread_id = ? AND message_id = ?`).get(chat, thread, messageId);
}

export function pollForReview(review: Review): Poll {
  return getDb().prepare('SELECT * FROM recipe_poll WHERE id = ?').get(review.poll_id) as Poll;
}

export function publishReview(poll: Poll, userId: number, messageId: number) {
  getDb().prepare(`INSERT INTO recipe_review (chat_id, thread_id, poll_id, user_id, message_id)
    SELECT chat_id, thread_id, id, ?, ? FROM recipe_poll WHERE id = ? AND message_id = ? AND status = 'open'
    ON CONFLICT(poll_id, user_id) DO UPDATE SET message_id = excluded.message_id`)
    .run(userId, messageId, poll.id, poll.message_id);
}

// Bind every tap to the current ballot and question. A repeated delivery
// cannot answer the next question or change an already closed poll.
export function advanceReview(review: Review, score: number | 'back'): Review | undefined {
  const { step } = review;
  let change: string;
  const args: number[] = [];
  if (score === 'back') {
    if (step === 0) return;
    change = 'step = step - 1';
  } else {
    const criterion = criteria[step];
    if (!criterion || !Number.isInteger(score) || score < 1 || score > 5) return;
    change = `${criterion[0]} = ?, step = step + 1`;
    args.push(score);
  }
  return getDb().prepare(`UPDATE recipe_review SET ${change}
    WHERE poll_id = ? AND user_id = ? AND message_id = ? AND step = ?
      AND EXISTS (SELECT 1 FROM recipe_poll WHERE id = recipe_review.poll_id AND status = 'open')
    RETURNING *`)
    .get(...args, review.poll_id, review.user_id, review.message_id, step) as Review | undefined;
}

export function endPoll(poll: Poll, status: 'closed' | 'cancelled'): boolean {
  return getDb().prepare(`UPDATE recipe_poll SET status = ?
    WHERE id = ? AND message_id = ? AND status = 'open'
      AND (? = 'cancelled' OR EXISTS (
        SELECT 1 FROM recipe_review WHERE poll_id = recipe_poll.id AND step = ?
      ))`).run(status, poll.id, poll.message_id, status, SUBMITTED).changes === 1;
}

export function pendingPolls(): Poll[] {
  return getDb().prepare(`SELECT * FROM recipe_poll WHERE status = 'closed' AND synced = 0 ORDER BY rowid`)
    .all() as Poll[];
}

export function markSynced(id: string) {
  getDb().prepare("UPDATE recipe_poll SET synced = 1 WHERE id = ? AND status = 'closed'").run(id);
}

export interface PollResult extends Scores<number> {
  slug: string;
  count: number;
}

// Send only totals. The site can weight ballots equally across polls without
// receiving a Telegram user, message, thread or chat identifier.
export function pollResult(poll: Poll): PollResult {
  const result = getDb().prepare<[string, number], PollResult>(`SELECT p.slug, count(*) AS count,
      sum(r.cooking) AS cooking, sum(r.ingredients) AS ingredients,
      sum(r.value) AS value, sum(r.overall) AS overall
    FROM recipe_poll p JOIN recipe_review r ON r.poll_id = p.id
    WHERE p.id = ? AND p.status = 'closed' AND r.step = ? GROUP BY p.id`)
    .get(poll.id, SUBMITTED);
  if (!result) throw new Error('Recipe poll has no final result');
  return result;
}
