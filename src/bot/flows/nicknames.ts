import { getDb } from '../../db/client.js';
import type { ExpenseDraft, Member } from '../../core/types.js';
import { isReservedHint } from '../../core/expenseService.js';
import { normalizeName } from '../../util/ids.js';
import { deleteAlias, listAliases, setAlias } from '../../db/repos/nameAlias.repo.js';
import { getAllItems, insertPinned, removeMemoryItem } from '../../db/repos/memoryItem.repo.js';

export function validNickname(alias: string): boolean {
  return /^[\p{L}\p{N}][\p{L}\p{N} _'-]{0,63}$/u.test(alias) && !isReservedHint(alias);
}

export function correctedAlias(before: ExpenseDraft, after: ExpenseDraft, members: Member[]) {
  const role = before.unresolvedRole;
  const alias = before.unresolved[0];
  if (!role || !alias || !validNickname(alias) || after.unresolved.length) return;
  // Compare each role independently: the payer may already be in the split.
  for (const key of ['payers', 'profiteers'] as const) {
    const ids = new Set(after[key].map(s => s.memberId));
    if (ids.size !== before[key].length + Number(key === role) ||
        before[key].some(s => !ids.has(s.memberId))) return;
  }
  const added = after[role].find(s => !before[role].some(old => old.memberId === s.memberId));
  const member = members.find(m => m.id === added?.memberId);
  return member && { alias, member };
}

export function saveNickname(chatId: number, alias: string, member: Member) {
  getDb().transaction(() => {
    setAlias(chatId, alias, member.id, member.name);
    insertPinned(chatId, `«${alias}» — это ${member.name}`);
  })();
}

export function forgetNickname(chatId: number, alias: string) {
  return getDb().transaction(() => {
    const row = listAliases(chatId).find(r => r.alias === normalizeName(alias));
    if (!row || !deleteAlias(chatId, alias)) return false;
    const note = normalizeName(`«${alias}» — это ${row.member_name}`);
    for (const item of getAllItems(chatId)) {
      if (item.scope === 'chat' && normalizeName(item.content) === note) removeMemoryItem(chatId, item.id);
    }
    return true;
  })();
}
