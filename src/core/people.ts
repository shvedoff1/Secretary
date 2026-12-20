import { normalizeName } from '../util/ids.js';
import { isReservedHint } from './expenseService.js';
import type { Member } from './types.js';

export function validNickname(alias: string): boolean {
  return (
    /\p{L}/u.test(alias) &&
    /^[\p{L}\p{N}][\p{L}\p{N} _'-]{0,63}$/u.test(alias) &&
    !isReservedHint(alias) &&
    !/^(?:он|она|мы|вы|ты|они|его|её|ее|кто|это|никто|каждый|нам|нас|всё|бот|плательщик)$/i.test(alias)
  );
}

function unquote(s: string) {
  return s
    .trim()
    .replace(/^[«"“](.+)[»"”]$/, '$1')
    .trim();
}

// Only standalone assertions. Never mine a sentence fragment, a question,
// a negation, or infer the direction of an arbitrary pair of names.
export function parseIdentity(text: string) {
  if (text.length > 180 || /[\r\n?？]/.test(text)) return;
  const line = text
    .trim()
    .replace(/ +/g, ' ')
    .replace(/[.!]$/, '')
    .replace(/^запомни[,:]?\s+/i, '');
  const pair = /^(?:(?:кличка|прозвище|ник)\s+)?(.+?)\s*(?:[—–-]?\s+это\s+|=)\s*(.+)$/i.exec(line);
  const reverse =
    /^(.+?)\s+(?:по прозвищу|по кличке|также известен как|также известна как)\s+(.+)$/i.exec(line);
  if (!pair && !reverse) return;
  const alias = unquote(pair?.[1] ?? reverse![2]!);
  const target = unquote(pair?.[2] ?? reverse![1]!);
  if (!validNickname(alias) || !validNickname(target) || normalizeName(alias) === normalizeName(target))
    return;
  if (
    /(?:^| )(?:не|или|вроде|ли|возможно|наверное|если|кажется|раньше|бывший|бывшая|теперь|точно)(?: |$)/i.test(
      alias + ' ' + target,
    )
  )
    return;
  return { alias, target };
}

// Do not use the expense resolver's substring guesses for a durable binding.
export function identityMatches(query: string, members: Member[]) {
  const fold = (s: string) => normalizeName(s).replace(/ё/g, 'е');
  const name = fold(query);
  return members.filter(
    (m) =>
      fold(m.name) === name ||
      fold(m.name).split(' ').includes(name) ||
      (!!m.initials && fold(m.initials) === name),
  );
}

export function aliasTarget(
  query: string,
  members: Member[],
  aliases: Map<string, string>,
  accusative = false,
) {
  const name = normalizeName(query);
  const forms = [name];
  if (accusative && name.endsWith('а') && name.length > 2) forms.push(name.slice(0, -1));
  const ids = new Set(forms.map((f) => aliases.get(f)).filter(Boolean));
  for (const form of forms) for (const m of identityMatches(form, members)) ids.add(m.id);
  return ids.size === 1 ? members.find((m) => ids.has(m.id)) : undefined;
}
