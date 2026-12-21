import { getDb } from '../client.js';
import { normalizeName } from '../../util/ids.js';
import { listAliases } from './nameAlias.repo.js';

interface Link {
  tg_user_id: number;
  username: string | null;
  display_name: string | null;
  provider_member_id: string;
  member_name: string;
}

// Join facts and profiles at read time. Changing /link must not move or
// rewrite a person's historical facts, which belong to their Telegram ID.
export function personLabels(chatId: number) {
  const people = new Map<string, Set<string>>();
  const ids = new Map<number, string>();
  const byName = new Map<string, Set<string>>();
  function add(id: string, label: string | null) {
    if (!label) return;
    if (!people.has(id)) people.set(id, new Set());
    people.get(id)!.add(label);
    const key = normalizeName(label);
    if (!byName.has(key)) byName.set(key, new Set());
    byName.get(key)!.add(id);
  }
  const roster = getDb()
    .prepare('SELECT member_id,name FROM chat_person WHERE chat_id=?')
    .all(chatId) as { member_id: string; name: string }[];
  const active = new Set(roster.map((m) => m.member_id));
  for (const m of roster) {
    add(m.member_id, m.name);
    const first = normalizeName(m.name).split(' ')[0]!;
    if (!byName.has(first)) byName.set(first, new Set());
    byName.get(first)!.add(m.member_id);
  }
  for (const a of listAliases(chatId)) {
    if (active.size && !active.has(a.member_id)) continue;
    add(a.member_id, a.member_name);
    add(a.member_id, a.alias);
  }
  const links = getDb()
    .prepare(
      `SELECT m.*,u.username,u.display_name FROM member_map m
    LEFT JOIN users u ON u.tg_user_id=m.tg_user_id WHERE m.chat_id=?`,
    )
    .all(chatId) as Link[];
  for (const link of links) {
    const id = link.provider_member_id;
    if (active.size && !active.has(id)) continue;
    // Never collapse two Telegram accounts into a single portrait.
    if (links.filter((other) => other.provider_member_id === id).length !== 1) continue;
    ids.set(link.tg_user_id, id);
    add(id, link.member_name);
    add(id, link.display_name);
    if (link.username) add(id, '@' + link.username);
  }
  return (subject: string, tgId?: number | null) => {
    const candidates = byName.get(normalizeName(subject));
    const id = tgId != null ? ids.get(tgId) : candidates?.size === 1 ? [...candidates][0] : undefined;
    if (!id) return subject;
    const names = [...people.get(id)!].filter(
      (n) => normalizeName(n) !== normalizeName(subject) && byName.get(normalizeName(n))?.size === 1,
    );
    return names.length ? [subject, ...names].filter(Boolean).join(' / ') : subject;
  };
}
