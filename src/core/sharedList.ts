import { decimalsFor, isValidCurrencyCode, majorToMinor } from '../util/money.js';
import type { ParsedExpense, ParsedSplit } from './types.js';

function currencyCode(word: string): string | undefined {
  if (/^(?:\$|доллар(?:а|ов)?|бакс(?:а|ов)?)$/iu.test(word)) return 'USD';
  if (/^(?:€|евро)$/iu.test(word)) return 'EUR';
  if (/^(?:₽|руб\.?|рубль|рубля|рублей)$/iu.test(word)) return 'RUB';
  if (/^сум(?:а|ов)?$/iu.test(word)) return 'UZS';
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

/** Simple price-first list with a common payer and explicit fractional split.
 * undefined lets the model handle other formats. [] requests a correction. */
export function parseSharedList(text: string, defaultCurrency: string): ParsedExpense[] | undefined {
  const lines = text.split('\n').map(line => line.trim().replace(/\s+/g, ' ')).filter(Boolean);
  if (/^(?:запиши|добавь|внеси|занеси)(?: (?:трату|траты|расходы?))?[:.!]?$/iu.test(lines[0] ?? '')) {
    lines.shift();
  }
  if (lines.length < 3) return;
  const footer = /^(?:за|о)?платила? ([\p{L}-]+)[,;.]? делим:? (.+?)[.!]?$/iu.exec(lines.pop()!);
  if (!footer) return;
  const splits = shares(footer[2]!);
  if (!splits) return;
  if (!splits.length) return [];

  const rows: { price: string; title: string }[] = [];
  let explicit: string | undefined;
  for (const line of lines) {
    const match = /^(\d{1,12}(?:[.,]\d{1,2})?)(?= |[$€₽]) ?(.+)$/u.exec(line);
    if (!match) return;
    const words = match[2]!.split(' ');
    const code = currencyCode(words[0]!);
    if (code) {
      if (explicit && code !== explicit) return;
      explicit = code;
      words.shift();
    }
    // Keep titles simple. Extra words may be a currency or a separate instruction.
    if (words.length !== 1 || !/^\p{L}[\p{L}-]*$/u.test(words[0]!)) return;
    const price = match[1]!.replace(',', '.');
    if (Number(price) === 0) return [];
    rows.push({ price, title: words[0]! });
  }
  const currency = explicit ?? defaultCurrency.toUpperCase();
  if (!isValidCurrencyCode(currency)) return;
  if (!decimalsFor(currency) && rows.some(r => r.price.includes('.'))) return;
  return rows.map(({ price, title }) => ({
    title, amountMinor: majorToMinor(Number(price), currency), currency,
    payerHints: [footer[1]!], profiteerHints: [], splits, confidence: 1, notes: null,
  }));
}
