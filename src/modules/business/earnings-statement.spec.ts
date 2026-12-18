import { buildStatementLines, statementTotals } from './earnings-statement';

describe('earnings statement', () => {
  const refs = new Map([
    ['o1', 'QLZ-1'],
    ['o2', 'QLZ-2'],
  ]);
  const lines = buildStatementLines(
    [
      {
        order: 'o1',
        amount: 10_000,
        commission: 1_000,
        net_amount: 9_000,
        released: true,
        settlement: 'split',
        createdAt: '2026-12-10',
      },
      {
        order: 'o2',
        amount: 5_000,
        commission: 500,
        net_amount: 4_500,
        released: false,
        settlement: 'wallet',
        milestone: 'upfront',
        createdAt: '2026-12-11',
      },
    ],
    [
      {
        type: 'refund',
        status: 'success',
        amount: 2_000,
        metadata: { clawback: true, order_reference: 'QLZ-1' },
        createdAt: '2026-12-12',
      },
      {
        type: 'debit',
        status: 'success',
        amount: 500,
        channel: 'debt_recovery',
        metadata: { debt_recovery: true },
        createdAt: '2026-12-13',
      },
      {
        type: 'debit',
        status: 'success',
        amount: 3_000,
        channel: 'payout',
        createdAt: '2026-12-14',
      },
      {
        type: 'fund',
        status: 'success',
        amount: 1_000,
        createdAt: '2026-12-15',
      },
      {
        type: 'debit',
        status: 'failed',
        amount: 9,
        channel: 'payout',
        createdAt: '2026-12-16',
      },
    ],
    refs,
  );

  it('lists sales and money movements, newest first, skipping failed ones', () => {
    expect(lines.map((l) => [l.kind, l.amount])).toEqual([
      ['top_up', 1_000],
      ['paid_to_bank', -3_000],
      ['debt_recovered', -500],
      ['refund_taken', -2_000],
      ['sale', 4_500],
      ['sale', 9_000],
    ]);
  });

  it('says how each sale was paid', () => {
    const sales = lines.filter((l) => l.kind === 'sale');
    expect(
      sales.map((s) => [s.order_reference, s.paid_via, s.description]),
    ).toEqual([
      ['QLZ-2', 'pending', 'Deposit for order QLZ-2'],
      ['QLZ-1', 'bank', 'Sale for order QLZ-1'],
    ]);
  });

  it('adds up the period', () => {
    expect(statementTotals(lines)).toEqual({
      sales: 15_000,
      commission: 1_500,
      earned: 13_500,
      paid_at_sale: 9_000,
      taken_back: 2_500,
      paid_to_bank: 3_000,
    });
  });
});
