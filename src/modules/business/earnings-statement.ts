/**
 * A store's earnings statement: every sale, what Qlozet kept, how the store
 * was paid, and anything taken back, in one dated list. With split payments
 * most sales are paid to the store's bank at the moment of sale, so the
 * statement (not a wallet balance) is what tells a store where its money is.
 *
 * Pure: the caller loads the records.
 */

export type StatementKind =
  | 'sale'
  | 'refund_taken'
  | 'debt_recovered'
  | 'paid_to_bank'
  | 'top_up';

export interface StatementLine {
  kind: StatementKind;
  date: string;
  order_reference: string | null;
  description: string;
  /** What the customer paid for this store's part (sales only). */
  gross: number | null;
  /** What Qlozet kept (sales only). */
  commission: number | null;
  /** + money to the store, - money taken from it. */
  amount: number;
  /**
   * Where a sale's money went: 'bank' (split, paid at the sale), 'wallet'
   * (held, then paid out), 'pending' (held, not yet released).
   */
  paid_via: 'bank' | 'wallet' | 'pending' | null;
  milestone?: string | null;
  reference?: string | null;
}

export interface StatementEarning {
  order?: any;
  amount: number;
  commission: number;
  net_amount: number;
  released: boolean;
  release_date?: Date | string | null;
  settlement?: string | null;
  milestone?: string | null;
  createdAt?: Date | string | null;
}

export interface StatementTransaction {
  reference?: string | null;
  type: string;
  status: string;
  amount: number;
  channel?: string | null;
  description?: string | null;
  metadata?: Record<string, any> | null;
  createdAt?: Date | string | null;
}

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const iso = (d: any) =>
  d ? new Date(d).toISOString() : new Date(0).toISOString();

const MILESTONE_WORDS: Record<string, string> = {
  upfront: 'Deposit',
  completion: 'Sale',
  balance: 'Balance',
  cancellation_fee: 'Kept on cancellation',
};

/** Turn earning rows and wallet history into statement lines, newest first. */
export function buildStatementLines(
  earnings: StatementEarning[],
  transactions: StatementTransaction[],
  orderRefs: Map<string, string>,
): StatementLine[] {
  const lines: StatementLine[] = [];

  for (const e of earnings) {
    const ref = e.order ? (orderRefs.get(String(e.order)) ?? null) : null;
    const paid_via: StatementLine['paid_via'] =
      e.settlement === 'split' ? 'bank' : e.released ? 'wallet' : 'pending';
    lines.push({
      kind: 'sale',
      date: iso(e.createdAt),
      order_reference: ref,
      description: `${MILESTONE_WORDS[e.milestone ?? 'completion'] ?? 'Sale'}${ref ? ` for order ${ref}` : ''}`,
      gross: r2(e.amount),
      commission: r2(e.commission),
      amount: r2(e.net_amount),
      paid_via,
      milestone: e.milestone ?? null,
    });
  }

  for (const t of transactions) {
    if (t.status !== 'success') continue;
    const m = t.metadata ?? {};
    const base = {
      date: iso(t.createdAt),
      order_reference: m.order_reference ?? null,
      gross: null,
      commission: null,
      paid_via: null,
      reference: t.reference ?? null,
    };
    if (t.channel === 'debt_recovery' || m.debt_recovery) {
      lines.push({
        ...base,
        kind: 'debt_recovered',
        description: t.description || 'Taken to pay what you owed',
        amount: -r2(t.amount),
      });
    } else if (t.type === 'refund' && m.clawback) {
      lines.push({
        ...base,
        kind: 'refund_taken',
        description: t.description || 'Taken back for a refund',
        amount: -r2(t.amount),
      });
    } else if (t.channel === 'payout') {
      lines.push({
        ...base,
        kind: 'paid_to_bank',
        description: t.description || 'Paid to your bank',
        amount: -r2(t.amount),
      });
    } else if (t.type === 'fund') {
      lines.push({
        ...base,
        kind: 'top_up',
        description: t.description || 'You added money',
        amount: r2(t.amount),
      });
    }
  }

  return lines.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

export interface StatementTotals {
  sales: number;
  commission: number;
  earned: number;
  paid_at_sale: number;
  taken_back: number;
  paid_to_bank: number;
}

/** Period totals for the top of the statement. */
export function statementTotals(lines: StatementLine[]): StatementTotals {
  const t: StatementTotals = {
    sales: 0,
    commission: 0,
    earned: 0,
    paid_at_sale: 0,
    taken_back: 0,
    paid_to_bank: 0,
  };
  for (const l of lines) {
    if (l.kind === 'sale') {
      t.sales += l.gross ?? 0;
      t.commission += l.commission ?? 0;
      t.earned += l.amount;
      if (l.paid_via === 'bank') t.paid_at_sale += l.amount;
    } else if (l.kind === 'refund_taken' || l.kind === 'debt_recovered') {
      t.taken_back += -l.amount;
    } else if (l.kind === 'paid_to_bank') {
      t.paid_to_bank += -l.amount;
    }
  }
  return Object.fromEntries(
    Object.entries(t).map(([k, v]) => [k, r2(v)]),
  ) as unknown as StatementTotals;
}
