import type { ExpenseDraft, Member } from '../../core/types.js';
import { identityMatches, validNickname } from '../../core/people.js';

export function correctedAlias(before: ExpenseDraft, after: ExpenseDraft, members: Member[]) {
  const role = before.unresolvedRole;
  const alias = before.unresolved[0];
  if (!role || !alias || !validNickname(alias) || after.unresolved.length) return;
  // Compare each role independently: the payer may already be in the split.
  for (const key of ['payers', 'profiteers'] as const) {
    const ids = new Set(after[key].map((s) => s.memberId));
    if (
      ids.size !== before[key].length + Number(key === role) ||
      before[key].some((s) => !ids.has(s.memberId))
    )
      return;
  }
  const added = after[role].find((s) => !before[role].some((old) => old.memberId === s.memberId));
  const member = members.find((m) => m.id === added?.memberId);
  if (!member || identityMatches(alias, members).some((m) => m.id !== member.id)) return;
  return { alias, member };
}
