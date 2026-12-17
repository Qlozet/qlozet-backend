/**
 * Split payments: how much of one payment goes straight to each store.
 * Pure, so the money rules can be tested without the providers.
 * See docs/split-payments-plan.md.
 *
 * A store's share is what it earns on the order (each item's price minus
 * Qlozet's commission, the same sum BusinessService.recordBusinessEarnings
 * writes down). Qlozet keeps the rest: commissions and delivery, and the
 * provider's fee comes out of Qlozet's part.
 */

export interface CommissionRule {
  type: 'percent' | 'fixed';
  percent: number;
  flat: number;
}

export function commissionRuleFrom(settings: any): CommissionRule {
  return {
    type: settings?.platform_commission_type === 'fixed' ? 'fixed' : 'percent',
    percent: Number(settings?.platform_commission_percent ?? 10),
    flat: Number(settings?.platform_commission_flat ?? 0),
  };
}

/**
 * Qlozet's commission on one item (never more than the item). The same rule
 * recordBusinessEarnings applies, so the split always matches the statement.
 */
export function commissionOn(gross: number, rule: CommissionRule): number {
  if (gross <= 0) return 0;
  return rule.type === 'fixed'
    ? Math.min(rule.flat, gross)
    : gross * (rule.percent / 100);
}

/**
 * A bespoke balance is the second payment for the same item: a flat
 * commission was already taken on the deposit, a percent one applies again.
 */
export function balanceCommissionOn(
  gross: number,
  rule: CommissionRule,
): number {
  if (gross <= 0) return 0;
  return rule.type === 'fixed' ? 0 : gross * (rule.percent / 100);
}

/** One thing a store is paid for in this payment. */
export interface SplitLine {
  business: string;
  gross: number;
  commission: number;
}

export interface StoreShare {
  business: string;
  gross: number;
  commission: number;
  /** What the store earns from this payment. */
  net: number;
  /** Sent to the store's subaccount by the provider, in kobo. */
  amount_kobo: number;
  /**
   * Part of `net` the split couldn't carry (see feeAllowanceKobo). Qlozet
   * receives it and pays it to the store the old way.
   */
  held_back: number;
  /**
   * Taken out of this payment's share to pay what the store owes from
   * earlier refunds (naira). Qlozet receives it instead of the store.
   */
  recovered?: number;
}

export interface SplitPlan {
  total_kobo: number;
  shares: StoreShare[];
  /** What lands with Qlozet: commissions, delivery, held-back parts. */
  qlozet_kobo: number;
}

/**
 * What Qlozet's part must at least cover. Flutterwave sends the WHOLE
 * payment to Qlozet if the store shares leave too little for its fee and the
 * ₦50 stamp duty, which would mean holding store money. 5% covers the
 * dearest card (international, ~4.8% with VAT) and ₦150 covers stamp duty and
 * a flat fee, so a split we send is a split that happens.
 */
export function feeAllowanceKobo(totalKobo: number): number {
  return Math.ceil(totalKobo * 0.05) + 15000;
}

/**
 * Turn what each store earns into provider shares. Lines for the same store
 * are added up. If the shares would eat into the fee allowance (a small flat
 * commission on a big order, say), every share is trimmed by the same
 * fraction and the trimmed part is `held_back`.
 */
export function buildSplitPlan(
  totalNaira: number,
  lines: SplitLine[],
): SplitPlan {
  const totalKobo = Math.round(totalNaira * 100);
  const byStore = new Map<string, { gross: number; commission: number }>();
  for (const l of lines) {
    if (!l.business || !(l.gross > 0)) continue;
    const cur = byStore.get(l.business) ?? { gross: 0, commission: 0 };
    cur.gross += l.gross;
    cur.commission += l.commission;
    byStore.set(l.business, cur);
  }

  const raw = [...byStore.entries()].map(([business, v]) => {
    const net = Math.max(0, v.gross - v.commission);
    return {
      business,
      gross: v.gross,
      commission: v.commission,
      net,
      netKobo: Math.floor(net * 100 + 1e-6),
    };
  });

  const wanted = raw.reduce((s, r) => s + r.netKobo, 0);
  const room = Math.max(0, totalKobo - feeAllowanceKobo(totalKobo));
  const scale = wanted > room ? (wanted === 0 ? 0 : room / wanted) : 1;

  const shares: StoreShare[] = raw.map((r) => {
    const amount = scale === 1 ? r.netKobo : Math.floor(r.netKobo * scale);
    return {
      business: r.business,
      gross: r.gross,
      commission: r.commission,
      net: r.net,
      amount_kobo: amount,
      held_back: Math.max(0, r.netKobo - amount) / 100,
    };
  });

  const toStores = shares.reduce((s, x) => s + x.amount_kobo, 0);
  return { total_kobo: totalKobo, shares, qlozet_kobo: totalKobo - toStores };
}

/**
 * Take what stores owe out of their shares. `owed` maps a store to the naira
 * reserved from its debt for this payment; no share goes below zero, and what
 * is taken lands with Qlozet. Returns a new plan.
 */
export function applyRecovery(
  plan: SplitPlan,
  owed: Record<string, number>,
): SplitPlan {
  let qlozet = plan.qlozet_kobo;
  const shares = plan.shares.map((s) => {
    const wantKobo = Math.floor((Number(owed[s.business]) || 0) * 100 + 1e-6);
    const takeKobo = Math.max(0, Math.min(wantKobo, s.amount_kobo));
    if (!takeKobo) return { ...s };
    qlozet += takeKobo;
    return { ...s, amount_kobo: s.amount_kobo - takeKobo, recovered: takeKobo / 100 };
  });
  return { ...plan, shares, qlozet_kobo: qlozet };
}

/** Flutterwave `subaccounts` for POST /v3/payments: the store gets exactly its share. */
export function flutterwaveSubaccounts(
  plan: SplitPlan,
  subaccountOf: (business: string) => string | null | undefined,
) {
  return plan.shares
    .filter((s) => s.amount_kobo > 0)
    .map((s) => ({
      id: subaccountOf(s.business) as string,
      transaction_charge_type: 'flat_subaccount',
      transaction_charge: s.amount_kobo / 100,
    }));
}

/** Paystack inline `split`: flat shares in kobo, Qlozet bears the fee. */
export function paystackSplit(
  plan: SplitPlan,
  subaccountOf: (business: string) => string | null | undefined,
) {
  return {
    type: 'flat',
    currency: 'NGN',
    bearer_type: 'account',
    subaccounts: plan.shares
      .filter((s) => s.amount_kobo > 0)
      .map((s) => ({
        subaccount: subaccountOf(s.business) as string,
        share: s.amount_kobo,
      })),
  };
}

/**
 * Spread a store's held-back amount over its items in proportion to what
 * each item earns, so the earnings rows still add up to the item totals.
 */
export function heldBackPerItem(
  heldBack: number,
  itemNets: number[],
): number[] {
  const total = itemNets.reduce((s, n) => s + Math.max(0, n), 0);
  if (heldBack <= 0 || total <= 0) return itemNets.map(() => 0);
  let left = heldBack;
  return itemNets.map((n, i) => {
    if (i === itemNets.length - 1)
      return Math.max(0, Math.round(left * 100) / 100);
    const part = Math.round(((heldBack * Math.max(0, n)) / total) * 100) / 100;
    left -= part;
    return part;
  });
}
