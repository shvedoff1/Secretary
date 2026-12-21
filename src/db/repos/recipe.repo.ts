import { randomUUID } from 'node:crypto';
import { getDb } from '../client.js';

export function recipeTopic(chat: number, thread: number) {
  return getDb().prepare<[number, number], { style: string }>(
    'SELECT style FROM recipe_topic WHERE chat_id=? AND thread_id=?',
  ).get(chat, thread);
}

export function enableRecipes(chat: number, thread: number) {
  getDb().prepare('INSERT OR IGNORE INTO recipe_topic(chat_id, thread_id) VALUES (?, ?)')
    .run(chat, thread);
}

export function setRecipeStyle(chat: number, thread: number, style: string) {
  getDb().prepare('UPDATE recipe_topic SET style=? WHERE chat_id=? AND thread_id=?')
    .run(style, chat, thread);
}

export function disableRecipes(chat: number, thread: number) {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM recipe_topic WHERE chat_id=? AND thread_id=?').run(chat, thread);
    db.prepare('UPDATE recipe_turn SET pending=0 WHERE chat_id=? AND thread_id=? AND pending=1')
      .run(chat, thread);
  })();
}

export function draftForMessage(chat: number, thread: number, message: number) {
  return getDb().prepare<[number, number, number, number], { draft_id: string }>(`
    SELECT draft_id FROM recipe_turn
    WHERE chat_id=? AND thread_id=? AND (message_id=? OR reply_id=?)
  `).get(chat, thread, message, message)?.draft_id;
}

export function enqueueRecipe(
  chat: number, thread: number, message: number, text: string, draft: string = randomUUID(),
) {
  return getDb().prepare(`
    INSERT OR IGNORE INTO recipe_turn(chat_id, thread_id, message_id, draft_id, request)
    VALUES (?, ?, ?, ?, ?)
  `).run(chat, thread, message, draft, text).changes > 0;
}

export interface Job {
  chat_id: number;
  thread_id: number;
  message_id: number;
  draft_id: string;
  request: string;
  style: string;
}

export function pendingRecipes() {
  return getDb().prepare<[], Job>(`
    SELECT t.*, r.style FROM recipe_turn t JOIN recipe_topic r USING (chat_id, thread_id)
    WHERE pending=1 ORDER BY t.rowid
  `).all();
}

export function stillPending(job: Job) {
  return !!getDb().prepare('SELECT 1 FROM recipe_turn WHERE chat_id=? AND message_id=? AND pending=1')
    .get(job.chat_id, job.message_id);
}

export function recipeHistory(job: Job) {
  // Keep the original brief (including exclusions) even in a long thread.
  return getDb().prepare<[string, number], { request: string; answer: string | null }>(`
    WITH previous AS (
      SELECT message_id, request, answer FROM recipe_turn WHERE draft_id=? AND message_id<?
    )
    SELECT request, answer FROM previous
    WHERE message_id=(SELECT MIN(message_id) FROM previous)
       OR message_id IN (SELECT message_id FROM previous ORDER BY message_id DESC LIMIT 8)
    ORDER BY message_id
  `).all(job.draft_id, job.message_id);
}

export function finishRecipe(job: Job, answer?: string, reply?: number) {
  getDb().prepare(`
    UPDATE recipe_turn SET answer=?, reply_id=?, pending=0 WHERE chat_id=? AND message_id=?
  `).run(answer ?? null, reply ?? null, job.chat_id, job.message_id);
}
