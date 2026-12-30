import { describe, expect, it } from 'vitest';
import { parseSharedList } from '../src/core/sharedList.js';

describe('parseSharedList', () => {
  it('keeps individual purchases, inherits the sole currency and preserves exact shares', () => {
    const result = parseSharedList([
      'Запиши ', '4 доллара сок', '8.5 метро', '21 бакс музей', '',
      'Платил я, делим 1/3 я 2/3 на Борис',
    ].join('\n'), 'RUB');
    expect(result?.map(r => [r.title, r.amountMinor, r.currency])).toEqual([
      ['сок', 400, 'USD'], ['метро', 850, 'USD'], ['музей', 2100, 'USD'],
    ]);
    for (const row of result!) {
      expect(row.payerHints).toEqual(['я']);
      expect(row.splits).toEqual([
        { memberHint: 'я', share: 1 / 3, amountMinor: null },
        { memberHint: 'Борис', share: 2 / 3, amountMinor: null },
      ]);
    }
  });

  it('allows a named payer, decimal commas and different denominators', () => {
    const result = parseSharedList(
      'Запиши траты:\r\n10,05 латте\r\n11 EUR сыр\r\nПлатила Лена, делим: 1/2 Лена, 1/4 Оля и 1/4 я.',
      'USD',
    );
    expect(result?.[0]).toMatchObject({
      amountMinor: 1005, currency: 'EUR', payerHints: ['Лена'],
      splits: [{ share: 0.5 }, { share: 0.25 }, { share: 0.25 }],
    });
  });

  it('uses the group default and its minor units when no currency was supplied', () => {
    const result = parseSharedList('140 чай\n690 пицца\nПлатил я делим 1/2 я 1/2 Саша', 'JPY');
    expect(result?.map(r => [r.currency, r.amountMinor])).toEqual([['JPY', 140], ['JPY', 690]]);
  });

  it.each(['1/0 я 1/2 Макс', '1/4 я 1/2 Макс', '1/2 я 3/4 Макс', '1/2 Макс 1/2 макс'])(
    'requests clarification for invalid shares %s', split => {
      expect(parseSharedList('12 чай\n18 пирог\nПлатил я, делим ' + split, 'EUR')).toEqual([]);
    },
  );

  it.each([
    '12 чай', '12 чай\nпирог 18', '12 EUR чай\n18 пирог\n2 USD джем',
    '12 чай\n18 лир пирог', '12 чай\n18 пирог на всех', '12 чай\n18.005 пирог',
  ])('falls back for the entire request when any row is ambiguous (%s)', rows => {
    expect(parseSharedList(rows + '\nПлатил я, делим 1/2 я 1/2 Катя', 'EUR')).toBeUndefined();
  });

  it('leaves other instructions to the model', () => {
    expect(parseSharedList('12 чай\n18 пирог\nПлатил я, делим на всех', 'EUR')).toBeUndefined();
  });
});
