import { normalizeName } from '../util/ids.js';

// Groups of equivalent Russian given-name forms (canonical/full name first).
// Used so a hint like "миха"/"миша" resolves to a member named "Михаил" and
// vice-versa, without anyone having to spell out the full name.
//
// Some short forms (Саша, Женя, Слава, Гоша, Витя…) legitimately belong to
// several full names — that's fine: a form maps to ALL its groups, and a hint
// only resolves when exactly one roster member matches.
const GROUPS: string[][] = [
  ['александр', 'саша', 'сашка', 'саня', 'санёк', 'санек', 'шура', 'шурик', 'алекс', 'сашок'],
  ['александра', 'саша', 'сашка', 'шура', 'аля'],
  ['алексей', 'алёша', 'алеша', 'лёша', 'леша', 'лёха', 'леха', 'алекс'],
  ['анатолий', 'толя', 'толик', 'толян'],
  ['анастасия', 'настя', 'настюша', 'ася', 'настасья'],
  ['андрей', 'андрюша', 'андрюха', 'дрон', 'дюша', 'андрейка'],
  ['анна', 'аня', 'анюта', 'нюра', 'нюша', 'анька'],
  ['антон', 'антоша', 'антоха', 'тоха', 'тоша', 'тоник'],
  ['аркадий', 'аркаша'],
  ['артём', 'артем', 'тёма', 'тема', 'артёмка', 'артемка'],
  ['борис', 'боря', 'борян', 'бориска'],
  ['вадим', 'вадик', 'вадя'],
  ['валентин', 'валя', 'валик'],
  ['валерий', 'валера', 'валерик', 'валёк', 'валек'],
  ['василий', 'вася', 'васёк', 'васек', 'васян'],
  ['виктор', 'витя', 'витёк', 'витек', 'витюша'],
  ['виктория', 'вика', 'викуся'],
  ['виталий', 'виталик', 'виталя'],
  ['владимир', 'вова', 'вован', 'володя', 'вовка', 'вовчик'],
  ['владислав', 'влад', 'владик', 'слава'],
  ['вячеслав', 'слава', 'славик', 'славян'],
  ['геннадий', 'гена', 'геша', 'генка'],
  ['георгий', 'гоша', 'жора', 'гера', 'гога'],
  ['григорий', 'гриша', 'гриня', 'гришка'],
  ['даниил', 'данил', 'даня', 'данька', 'данчик'],
  ['дарья', 'даша', 'дашка', 'дашуля'],
  ['денис', 'деня', 'дениска'],
  ['дмитрий', 'дима', 'димон', 'митя', 'димка', 'дэн', 'диман'],
  ['евгений', 'женя', 'жека', 'женёк', 'женек', 'евген'],
  ['евгения', 'женя', 'женечка'],
  ['егор', 'егорка', 'гоша'],
  ['екатерина', 'катя', 'катюша', 'катька', 'кэт'],
  ['елена', 'лена', 'ленка', 'алёна', 'алена', 'леночка'],
  ['елизавета', 'лиза', 'лизка', 'лизуша'],
  ['иван', 'ваня', 'ванёк', 'ванек', 'ванька', 'иванка'],
  ['игорь', 'игорёк', 'игорек', 'гарик'],
  ['илья', 'илюша', 'ильюха', 'илюха'],
  ['ирина', 'ира', 'ириша', 'ирка'],
  ['кирилл', 'киря', 'кирюша', 'кирюха'],
  ['константин', 'костя', 'костян', 'котя'],
  ['ксения', 'ксюша', 'ксю', 'ксюха'],
  ['лев', 'лёва', 'лева'],
  ['леонид', 'лёня', 'леня', 'лёнчик'],
  ['любовь', 'люба', 'любаша'],
  ['людмила', 'люда', 'людка', 'мила', 'люся'],
  ['максим', 'макс', 'максик', 'максимка', 'макся'],
  ['марина', 'мариша', 'маринка'],
  ['мария', 'маша', 'машка', 'маня', 'маруся', 'машуля'],
  ['матвей', 'мотя', 'матвейка'],
  ['михаил', 'миша', 'миха', 'мишаня', 'мишка', 'майкл', 'мишутка', 'михалыч'],
  ['надежда', 'надя', 'надюша'],
  ['наталья', 'наталия', 'наташа', 'ната', 'наташка'],
  ['никита', 'никитка', 'никитос'],
  ['николай', 'коля', 'колян', 'николаша', 'колька'],
  ['олег', 'олежа', 'олежка', 'олежек'],
  ['ольга', 'оля', 'олька', 'оленька'],
  ['павел', 'паша', 'пашка', 'павлик', 'пашок'],
  ['пётр', 'петр', 'петя', 'петруха', 'петька'],
  ['роман', 'рома', 'ромка', 'ромчик'],
  ['руслан', 'руся'],
  ['светлана', 'света', 'светик', 'светка'],
  ['сергей', 'серёжа', 'сережа', 'серый', 'серёга', 'серега', 'сёрж'],
  ['станислав', 'стас', 'стасик'],
  ['степан', 'стёпа', 'степа'],
  ['тамара', 'тома', 'томка'],
  ['татьяна', 'таня', 'танюша', 'танька'],
  ['тимофей', 'тима', 'тимоша'],
  ['тимур', 'тим'],
  ['фёдор', 'федор', 'федя', 'федька'],
  ['эдуард', 'эдик', 'эд', 'эдя'],
  ['юлия', 'юля', 'юлька', 'юляша'],
  ['юрий', 'юра', 'юрик', 'юрок', 'юран'],
  ['яков', 'яша', 'яшка'],
  ['ярослав', 'ярик', 'ярослава'],
];

// form (normalized) -> set of canonical full names it can stand for.
const formToCanonicals = new Map<string, Set<string>>();
for (const group of GROUPS) {
  const canonical = group[0]!;
  for (const form of group) {
    const key = normalizeName(form);
    let set = formToCanonicals.get(key);
    if (!set) {
      set = new Set();
      formToCanonicals.set(key, set);
    }
    set.add(canonical);
  }
}

function firstToken(name: string): string {
  return normalizeName(name).split(' ')[0] ?? '';
}

/** Canonical group names a name's first token can stand for (empty if unknown). */
export function canonicalsOf(name: string): Set<string> {
  return formToCanonicals.get(firstToken(name)) ?? new Set();
}

/**
 * Do two names refer to the same given name through the diminutive dictionary?
 * e.g. sameGivenName("Миха", "Михаил Иванов") === true.
 */
export function sameGivenName(a: string, b: string): boolean {
  const ca = canonicalsOf(a);
  if (ca.size === 0) return false;
  for (const x of canonicalsOf(b)) if (ca.has(x)) return true;
  return false;
}

// Generate a small set of common Russian case forms from a KNOWN nickname.
// Do not stem arbitrary input or choose between two plausible owners.
export function nicknameForms(alias: string): string[] {
  const name = normalizeName(alias).replace(/ё/g, 'е');
  const forms = [name];
  if (!/^[а-я]{3,}$/.test(name)) return forms;
  if (/(ый|ой|ий)$/.test(name)) {
    const stem = name.slice(0, -2);
    const soft = name.endsWith('ий') && !/[кгх]$/.test(stem);
    for (const suffix of soft ? ['его','ему','им','ем'] : ['ого','ому','ым','ом']) {
      forms.push(stem + suffix);
    }
  } else if (/[бвгджзклмнпрстфхцчшщ]$/.test(name)) {
    for (const suffix of ['а','у','ом']) forms.push(name + suffix);
  } else if (/[ая]$/.test(name)) {
    forms.push(name.slice(0,-1) + (name.endsWith('я') ? 'ю' : 'у'));
  }
  return forms;
}
