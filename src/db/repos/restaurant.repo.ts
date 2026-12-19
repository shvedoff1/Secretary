import { getDb } from '../client.js';

export const criteria = [
  ['impression', 'Общее впечатление'],
  ['service', 'Обслуживание'],
  ['uniqueness', 'Уникальность'],
  ['taste', 'Вкус'],
  ['interior', 'Интерьер'],
] as const;
type Scores<T> = Record<(typeof criteria)[number][0], T>;
export const COMMENT_STEP = criteria.length;
export const SUBMITTED = COMMENT_STEP + 1;
export const MIN_REVIEWS = 2;

export interface Visit {
  id: number;
  chat_id: number;
  name: string;
  author_id: number;
  message_id: number;
  created_at: number;
  status: 'open' | 'closed' | 'cancelled';
}

export interface Review extends Scores<number | null> {
  chat_id: number;
  visit_id: number;
  user_id: number;
  display_name: string;
  message_id: number;
  step: number;
  comment: string | null;
}

export function restaurantName(raw: string): string {
  return raw.normalize('NFKC').trim().replace(/^(?:«(.+)»|"(.+)"|“(.+)”)$/su, '$1$2$3')
    .trim().replace(/\s+/gu, ' ');
}

// SQLite NOCASE folds ASCII only. Normalize in JS so «Маяк» and «МАЯК» match.
function key(raw: string): string {
  return restaurantName(raw).toLowerCase();
}

export function openVisit(chatId: number, name: string): Visit | undefined {
  return getDb().prepare(`SELECT * FROM restaurant_visit
    WHERE chat_id = ? AND name_key = ? AND status = 'open'`).get(chatId, key(name)) as Visit | undefined;
}

export function visitForMessage(chatId: number, messageId: number): Visit | undefined {
  return getDb().prepare('SELECT * FROM restaurant_visit WHERE chat_id = ? AND message_id = ?')
    .get(chatId, messageId) as Visit | undefined;
}

export function publishVisit(chatId: number, name: string, authorId: number, messageId: number): Visit {
  return getDb().prepare(`INSERT INTO restaurant_visit
    (chat_id, name, name_key, author_id, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id, name_key) WHERE status = 'open'
    DO UPDATE SET message_id = excluded.message_id RETURNING *`)
    .get(chatId, restaurantName(name), key(name), authorId, messageId, Date.now()) as Visit;
}

export function visitProgress(visit: Visit): { ready: number; total: number } {
  return getDb().prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE step = ?) AS ready
    FROM restaurant_review WHERE chat_id = ? AND visit_id = ?`)
    .get(SUBMITTED, visit.chat_id, visit.id) as { ready: number; total: number };
}

export function reviewForUser(visit: Visit, userId: number): Review | undefined {
  return getDb().prepare(`SELECT * FROM restaurant_review
    WHERE chat_id = ? AND visit_id = ? AND user_id = ?`)
    .get(visit.chat_id, visit.id, userId) as Review | undefined;
}

export function reviewForMessage(chatId: number, messageId: number): Review | undefined {
  return getDb().prepare('SELECT * FROM restaurant_review WHERE chat_id = ? AND message_id = ?')
    .get(chatId, messageId) as Review | undefined;
}

export function visitForReview(review: Review): Visit {
  return getDb().prepare('SELECT * FROM restaurant_visit WHERE chat_id = ? AND id = ?')
    .get(review.chat_id, review.visit_id) as Visit;
}

export function publishReview(visit: Visit, userId: number, displayName: string, messageId: number): void {
  getDb().prepare(`INSERT INTO restaurant_review (chat_id, visit_id, user_id, display_name, message_id)
    SELECT chat_id, id, ?, ?, ? FROM restaurant_visit WHERE chat_id = ? AND id = ? AND status = 'open'
    ON CONFLICT(visit_id, user_id) DO UPDATE SET
      display_name = excluded.display_name, message_id = excluded.message_id`)
    .run(userId, displayName, messageId, visit.chat_id, visit.id);
}

export type ReviewAction =
  | { kind: 'score'; score: number }
  | { kind: 'back' }
  | { kind: 'submit'; comment: string | null };

/** Compare-and-set on both message and step. A retried tap cannot answer the next question. */
export function advanceReview(review: Review, action: ReviewAction): Review | undefined {
  const { step } = review;
  let change: string;
  const args: (string | number | null)[] = [];
  if (action.kind === 'score') {
    const criterion = criteria[step];
    if (!criterion || !Number.isInteger(action.score) || action.score < 1 || action.score > 5) return;
    change = `${criterion[0]} = ?, step = step + 1`;
    args.push(action.score);
  } else if (action.kind === 'back') {
    if (step === 0) return;
    change = 'step = step - 1';
  } else {
    if (step !== COMMENT_STEP) return;
    const comment = action.comment?.trim() || null;
    if (comment && comment.length > 1000) return;
    change = 'comment = ?, step = step + 1';
    args.push(comment);
  }
  return getDb().prepare(`UPDATE restaurant_review SET ${change}
    WHERE chat_id = ? AND visit_id = ? AND message_id = ? AND user_id = ? AND step = ?
      AND EXISTS (SELECT 1 FROM restaurant_visit WHERE id = restaurant_review.visit_id AND status = 'open')
    RETURNING *`)
    .get(...args, review.chat_id, review.visit_id, review.message_id, review.user_id, step) as Review | undefined;
}

/** Only an open survey can change state. Quorum and the transition are one SQLite operation. */
export function endVisit(visit: Visit, status: 'closed' | 'cancelled'): boolean {
  return getDb().prepare(`UPDATE restaurant_visit SET status = ?
    WHERE chat_id = ? AND id = ? AND message_id = ? AND status = 'open'
      AND (? = 'cancelled' OR
        (SELECT count(*) FROM restaurant_review WHERE visit_id = restaurant_visit.id AND step = ?) >= ?)`)
    .run(status, visit.chat_id, visit.id, visit.message_id, status, SUBMITTED, MIN_REVIEWS).changes === 1;
}

export interface Rating extends Scores<number> {
  name: string;
  visits: number;
  reviews: number;
  score: number;
}

// Every submitted ballot has exactly five scores. Dividing the integer total
// once gives the mean of the five means without rounding the individual columns.
// SQLite's single min() chooses v.name from the first visit (original casing).
export function restaurantRatings(chatId: number, filter?: { name: string } | { visitId: number }): Rating[] {
  const where = filter ? ('name' in filter ? 'AND v.name_key = ?' : 'AND v.id = ?') : '';
  const params = filter ? ['name' in filter ? key(filter.name) : filter.visitId] : [];
  return getDb().prepare(`SELECT v.name, count(DISTINCT v.id) AS visits, count(*) AS reviews,
      ${criteria.map(([c]) => `avg(r.${c}) AS ${c}`).join(', ')},
      sum(${criteria.map(([c]) => `r.${c}`).join(' + ')}) / (5.0 * count(*)) AS score,
      min(v.id) AS first_visit
    FROM restaurant_visit v JOIN restaurant_review r ON r.visit_id = v.id
    WHERE v.chat_id = ? AND v.status = 'closed' AND r.step = ? ${where}
    GROUP BY v.name_key ORDER BY score DESC, reviews DESC, v.name_key`)
    .all(chatId, SUBMITTED, ...params) as Rating[];
}

export function restaurantComments(chatId: number, filter: { name: string } | { visitId: number }) {
  return getDb().prepare(`SELECT v.created_at, r.display_name, r.comment
    FROM restaurant_visit v JOIN restaurant_review r ON r.visit_id = v.id
    WHERE v.chat_id = ? AND v.status = 'closed' AND r.step = ? AND r.comment IS NOT NULL
      AND ${'name' in filter ? 'v.name_key' : 'v.id'} = ?
    ORDER BY v.id DESC, r.user_id`)
    .all(chatId, SUBMITTED, 'name' in filter ? key(filter.name) : filter.visitId) as
      { created_at: number; display_name: string; comment: string }[];
}

export function openRestaurants(chatId: number): string[] {
  return getDb().prepare(`SELECT name FROM restaurant_visit WHERE chat_id = ? AND status = 'open'
    ORDER BY id DESC`).pluck().all(chatId) as string[];
}
