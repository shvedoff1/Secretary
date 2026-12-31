import { decimalsFor, isValidCurrencyCode, majorToMinor } from '../util/money.js';
import type { ParsedExpense, ParsedSplit } from './types.js';

/** Return the text after an explicit recording command, if present. */
export function recordingBody(text: string): string | undefined {
  const trimmed = text.trimStart();
  const command = /^(?:(?:@\w+|скай|бот|секретарь|пожалуйста)[,!: ]+)?(?:запиши|добавь|внеси|занеси|запишем)[,:!\s]+(?:пожалуйста[, ]+)?/iu.exec(trimmed);
  return command ? trimmed.slice(command[0].length) : undefined;
}

function currencyCode(word: string): string | undefined {
  if (/^(?:\$|доллар(?:а|ов)?|бакс(?:а|ов)?)$/iu.test(word)) return 'USD';
  if (/^(?:€|евро)$/iu.test(word)) return 'EUR';
  if (/^(?:₽|руб\.?|рубль|рубля|рублей)$/iu.test(word)) return 'RUB';
  if (/^(?:сум(?:а|ов)?|узбекск(?:ий|ого|их) с[уо]м(?:а|ов)?)$/iu.test(word)) return 'UZS';
  if (/^(?:киргизск|кыргызск)(?:ий|ого|их) сом(?:а|ов)?$/iu.test(word)) return 'KGS';
  if (/^лари$/iu.test(word)) return 'GEL';
  return isValidCurrencyCode(word) ? word.toUpperCase() : undefined;
}

function shares(text: string): ParsedSplit[] | undefined {
  const splits: ParsedSplit[] = [];
  // Sum as fractions so validation never depends on rounding to percentages.
  let total = 0n, denominator = 1n;
  for (const part of text.split(/[,; ]+(?:и )?(?=\d+\/)/iu)) {
    const match = /^(\d{1,6})\/(\d{1,6}) (?:на )?([\p{L}-]+)$/iu.exec(part);
    if (!match) return;
    const n = BigInt(match[1]!), d = BigInt(match[2]!);
    const memberHint = match[3]!;
    if (n <= 0n || n > d || splits.some(s => s.memberHint.toLowerCase() === memberHint.toLowerCase())) return [];
    total = total * d + n * denominator;
    denominator *= d;
    splits.push({ memberHint, amountMinor: null, share: Number(n) / Number(d) });
  }
  return total === denominator ? splits : [];
}

/** Price-first purchase or list with an explicit fractional split.
 * undefined lets the model handle other formats. [] requests a correction. */
export function parseSharedList(text: string, defaultCurrency?: string): ParsedExpense[] | undefined {
  if (!text.includes('/')) return;
  const body = recordingBody(text)?.replace(/^(?:трат[уы]|расходы?|так\s*же|ещ[её])[:,.!]?\s+/iu, '') ?? text;
  const lines = body.split('\n').map(line => line.trim().replace(/\s+/g, ' ')).filter(Boolean);
  if (!/^\d/.test(lines[0] ?? '')) return;

  // A price can be followed directly by the allocations. Without an explicit
  // payer buildDraft uses the sender's link in the chosen group.
  const inline = lines.length === 1;
  let payerHints: string[] = [];
  let allocation: string;
  if (inline) {
    const row = /^(.+?)[,; ]+(?:делим:? )?(\d+\/.+?)[.!]?$/iu.exec(lines[0]!);
    if (!row) return;
    lines[0] = row[1]!;
    allocation = row[2]!;
  } else {
    if (lines.length < 3) return;
    const footer = /^(?:за|о)?платила? ([\p{L}-]+)[,;.]? делим:? (.+?)[.!]?$/iu.exec(lines.pop()!);
    if (!footer) return;
    payerHints = [footer[1]!];
    allocation = footer[2]!;
  }
  const splits = shares(allocation);
  if (!splits) return;

  const rows: { price: string; title: string }[] = [];
  let explicit: string | undefined;
  for (const line of lines) {
    const match = /^((?:\d{1,3}(?: \d{3}){1,3}|\d{1,12})(?:[.,]\d{1,2})?)(?= |[$€₽]) ?(.+)$/u.exec(line);
    if (!match) return;
    const words = match[2]!.split(' ');
    const pair = words.length > 1 ? currencyCode(words.slice(0, 2).join(' ')) : undefined;
    const code = pair ?? currencyCode(words[0]!);
    // Fractions alone can describe a recipe, schedule or other non-money task.
    if (inline && !code) return;
    if (code) {
      if (explicit && code !== explicit) return;
      explicit = code;
      words.splice(0, pair ? 2 : 1);
    }
    // Keep titles simple. Extra words may be a currency or a separate instruction.
    const title = words[0] ?? (inline ? 'Трата' : '');
    if (words.length > 1 || !/^\p{L}[\p{L}-]*$/u.test(title) || currencyCode(title)) return;
    const price = match[1]!.replaceAll(' ', '').replace(',', '.');
    rows.push({ price, title });
  }
  const currency = explicit ?? defaultCurrency?.toUpperCase();
  if (!currency || !isValidCurrencyCode(currency)) return;
  if (!splits.length || rows.some(r => Number(r.price) === 0)) return [];
  if (!decimalsFor(currency) && rows.some(r => r.price.includes('.'))) return;
  return rows.map(({ price, title }) => ({
    title, amountMinor: majorToMinor(Number(price), currency), currency,
    payerHints, profiteerHints: [], splits, confidence: 1, notes: null,
  }));
}
