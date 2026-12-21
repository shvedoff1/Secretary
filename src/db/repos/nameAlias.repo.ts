import { getDb } from '../client.js';
import { normalizeName } from '../../util/ids.js';
import { identityMatches, parseIdentity, validNickname } from '../../core/people.js';
import { resolveHint } from '../../core/expenseService.js';
import type { Member } from '../../core/types.js';

interface Binding {
  alias: string;
  member_id: string;
  member_name: string;
  memory_id: number;
}

export function listAliases(chatId: number) {
  return getDb()
    .prepare('SELECT * FROM name_alias WHERE chat_id = ? ORDER BY alias')
    .all(chatId) as Binding[];
}

export function getAliasMap(chatId: number): Map<string, string> {
  return new Map(listAliases(chatId).map((r) => [r.alias, r.member_id]));
}

export function reviews(chatId: number) {
  return getDb()
    .prepare(
      `SELECT DISTINCT alias,target FROM nickname_queue
    WHERE chat_id=? AND alias IS NOT NULL ORDER BY alias,target`,
    )
    .all(chatId) as { alias: string; target: string }[];
}

function bind(chatId: number, alias: string, member: Member, memoryId: number) {
  const db = getDb();
  db.prepare(
    `INSERT INTO name_alias (chat_id,alias,member_id,member_name,memory_id)
    VALUES (?,?,?,?,?)`,
  ).run(chatId, normalizeName(alias), member.id, member.name, memoryId);
  db.prepare('DELETE FROM nickname_queue WHERE memory_id=?').run(memoryId);
}

// Older versions wrote a second, independent pinned note. Preserve original
// IDs (including aliases whose member has since been renamed or removed).
export function attachLegacyAliases() {
  const db = getDb();
  const old = db.prepare('SELECT * FROM name_alias WHERE memory_id IS NULL').all() as (Binding & {
    chat_id: number;
  })[];
  for (const row of old) {
    const id = nicknameNote(row.chat_id, row.alias, row.member_name);
    db.prepare('UPDATE name_alias SET memory_id=? WHERE chat_id=? AND alias=?').run(
      id,
      row.chat_id,
      row.alias,
    );
    db.prepare('DELETE FROM nickname_queue WHERE memory_id=?').run(id);
  }
}

// Match spelling exactly apart from whitespace/case. General memory dedup
// folds punctuation and ё, which can conflate distinct provider identities.
function nicknameNote(chatId: number, alias: string, name: string) {
  const db = getDb();
  const text = `«${alias}» — это ${name}`;
  const notes = db
    .prepare(
      `SELECT id,content FROM chat_memory_item WHERE chat_id=? AND scope='chat'
    AND source='explicit' AND kind='trait' AND id NOT IN
      (SELECT memory_id FROM name_alias WHERE chat_id=? AND memory_id IS NOT NULL)`,
    )
    .all(chatId, chatId) as { id: number; content: string }[];
  const existing = notes.find((n) => normalizeName(n.content) === normalizeName(text));
  if (existing) return existing.id;
  return Number(
    db
      .prepare(
        `INSERT INTO chat_memory_item
    (chat_id,scope,content,importance,source,created_at,last_seen)
    VALUES (?,'chat',?,3,'explicit',unixepoch()*1000,unixepoch()*1000)`,
      )
      .run(chatId, text).lastInsertRowid,
  );
}

export function saveNickname(chatId: number, alias: string, member: Member) {
  const db = getDb();
  db.transaction(() => {
    const key = normalizeName(alias);
    const current = getAliasMap(chatId).get(key);
    if (!validNickname(alias) || (current && current !== member.id))
      throw new Error('Invalid or occupied nickname');
    if (!current) bind(chatId, alias, member, nicknameNote(chatId, alias, member.name));
    // A deliberate confirmation supersedes standalone conflicting definitions.
    db.prepare(
      `DELETE FROM chat_memory_item WHERE chat_id=? AND id IN
      (SELECT memory_id FROM nickname_queue WHERE chat_id=? AND alias=?)`,
    ).run(chatId, chatId, key);
  })();
}

// Profiles are derived and refreshed from facts. Drop only portraits that
// mention a retired nickname, leaving unrelated profiles and source facts alone.
export function invalidateNicknameProfile(chatId: number, memoryId: number) {
  const row = getDb()
    .prepare('SELECT alias FROM name_alias WHERE chat_id=? AND memory_id=?')
    .get(chatId, memoryId) as { alias: string } | undefined;
  if (!row) return;
  const cards = getDb()
    .prepare('SELECT id,subject,content FROM chat_profile WHERE chat_id=?')
    .all(chatId) as { id: number; subject: string; content: string }[];
  for (const card of cards) {
    if (normalizeName(card.subject) === row.alias || normalizeName(card.content).includes(row.alias)) {
      getDb().prepare('DELETE FROM chat_profile WHERE chat_id=? AND id=?').run(chatId, card.id);
    }
  }
}

export function forgetNickname(chatId: number, alias: string) {
  const db = getDb();
  const key = normalizeName(alias);
  return db.transaction(() => {
    const active = listAliases(chatId).find((r) => r.alias === key);
    if (active) invalidateNicknameProfile(chatId, active.memory_id);
    return (
      db
        .prepare(
          `DELETE FROM chat_memory_item WHERE chat_id=? AND id IN
      (SELECT memory_id FROM nickname_queue WHERE chat_id=? AND alias=?
       UNION SELECT memory_id FROM name_alias WHERE chat_id=? AND alias=?)`,
        )
        .run(chatId, chatId, key, chatId, key).changes > 0
    );
  })();
}

interface Candidate {
  id: number;
  content: string;
  source: string;
  scope: string;
  review_only: number;
}

// Called with a fresh roster only. No network calls or model guesses inside
// this transaction. Reviewed cases never become active just because someone
// left the group, or the bot restarted.
export function syncPeople(chatId: number, groupId: string, members: Member[]) {
  const db = getDb();
  if (chatId >= 0 || !members.length) return;
  db.transaction(() => {
    if (
      !db
        .prepare('SELECT 1 FROM chat_config WHERE chat_id=? AND provider_group_id=?')
        .get(chatId, groupId)
    )
      return;
    const previous = db
      .prepare('SELECT member_id,name FROM chat_person WHERE chat_id=?')
      .all(chatId) as { member_id: string; name: string }[];
    const names = new Map(members.map((m) => [m.id, m.name]));
    if (previous.length !== members.length || previous.some((r) => names.get(r.member_id) !== r.name)) {
      db.prepare('DELETE FROM chat_person WHERE chat_id=?').run(chatId);
      const put = db.prepare('INSERT INTO chat_person(chat_id,member_id,name) VALUES (?,?,?)');
      const refresh = db.prepare(
        'UPDATE member_map SET member_name=? WHERE chat_id=? AND provider_member_id=?',
      );
      for (const [id, name] of names) {
        put.run(chatId, id, name);
        refresh.run(name, chatId, id);
      }
    }
    for (const row of listAliases(chatId)) {
      const member = members.find((m) => m.id === row.member_id);
      if (member && member.name !== row.member_name) {
        // Updating the note invalidates its binding via nickname_change.
        // Reattach to the SAME ID, never look up the old name.
        const text = `«${row.alias}» — это ${member.name}`;
        db.prepare('UPDATE chat_memory_item SET content=? WHERE id=?').run(text, row.memory_id);
        db.prepare('DELETE FROM name_alias WHERE memory_id=?').run(row.memory_id);
        bind(chatId, row.alias, member, row.memory_id);
      }
    }
    const waiting = db
      .prepare(
        `SELECT m.id,m.content,m.source,m.scope,q.review_only
      FROM nickname_queue q JOIN chat_memory_item m ON m.id=q.memory_id
      WHERE q.chat_id=? AND q.alias IS NULL`,
      )
      .all(chatId) as Candidate[];
    if (!waiting.length) return;
    const mark = db.prepare('UPDATE nickname_queue SET alias=?, target=? WHERE memory_id=?');
    const discard = db.prepare('DELETE FROM nickname_queue WHERE memory_id=?');
    const batches = new Map<string, Candidate[]>();
    for (const fact of waiting) {
      const pair = parseIdentity(fact.content);
      if (!pair) {
        discard.run(fact.id);
        continue;
      }
      const key = normalizeName(pair.alias);
      const matches = identityMatches(pair.target, members);
      if (!matches.length && !fact.review_only) {
        discard.run(fact.id);
        continue;
      }
      mark.run(key, pair.target, fact.id);
      if (!batches.has(key)) batches.set(key, []);
      batches.get(key)!.push(fact);
    }
    const pending = reviews(chatId);
    // Fold redundant standalone definitions only after all matching targets
    // have been checked. Keep unrelated memories and conflicting facts.
    const mergeDuplicates = db.prepare(`DELETE FROM chat_memory_item WHERE chat_id=? AND scope='chat'
      AND id IN (SELECT memory_id FROM nickname_queue WHERE chat_id=? AND alias=?)`);
    const aliases = getAliasMap(chatId);
    for (const [alias, facts] of batches) {
      const targets = pending
        .filter((r) => r.alias === alias)
        .map((r) => identityMatches(r.target, members));
      const member = targets[0]?.[0];
      if (!member || targets.some((t) => t.length !== 1 || t[0]!.id !== member.id)) continue;
      const active = aliases.get(alias);
      if (active === member.id) {
        mergeDuplicates.run(chatId, chatId, alias);
        continue;
      }
      if (active || resolveHint(alias, members, null) || identityMatches(alias, members).length)
        continue;
      const explicit = facts.find(
        (f) => f.source === 'explicit' && f.scope === 'chat' && !f.review_only,
      );
      if (!explicit || alias.includes(' ')) continue;
      bind(chatId, alias, member, explicit.id);
      mergeDuplicates.run(chatId, chatId, alias);
    }
  })();
}

// This is the entire identity projection allowed on memory-free expense turns.
// Never include Telegram handles, profiles, facts, or unresolved suggestions.
export function expenseRoster(chatId: number, members: Member[]) {
  if (!members.length) return [];
  const rows = listAliases(chatId);
  return members.map(({ id, name, initials }) => {
    const aliases = rows
      .filter(
        (r) =>
          r.member_id === id &&
          validNickname(r.alias) &&
          !members.some((other) => other.id !== id && normalizeName(other.name) === r.alias),
      )
      .map((r) => r.alias);
    return { name, initials, ...(aliases.length ? { aliases } : {}) };
  });
}
