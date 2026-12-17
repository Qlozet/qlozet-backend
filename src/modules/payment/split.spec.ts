import {
  applyRecovery,
  balanceCommissionOn,
  buildSplitPlan,
  commissionOn,
  commissionRuleFrom,
  feeAllowanceKobo,
  flutterwaveSubaccounts,
  heldBackPerItem,
  paystackSplit,
} from './split';

const pct10 = commissionRuleFrom({ platform_commission_percent: 10 });
const line = (business: string, gross: number, rule = pct10) => ({
  business,
  gross,
  commission: commissionOn(gross, rule),
});

describe('split payments', () => {
  it('uses the same commission rule as the earnings', () => {
    expect(commissionOn(10000, pct10)).toBe(1000);
    const flat = commissionRuleFrom({
      platform_commission_type: 'fixed',
      platform_commission_flat: 500,
    });
    expect(commissionOn(10000, flat)).toBe(500);
    expect(commissionOn(300, flat)).toBe(300); // never more than the item
    // A flat commission was taken on the deposit; a percent one applies again.
    expect(balanceCommissionOn(20000, flat)).toBe(0);
    expect(balanceCommissionOn(20000, pct10)).toBe(2000);
  });

  it('one store: it gets its net, Qlozet keeps commission and delivery', () => {
    // ₦8,000 top + ₦2,500 delivery
    const plan = buildSplitPlan(10500, [line('himba', 8000)]);
    expect(plan.shares).toEqual([
      {
        business: 'himba',
        gross: 8000,
        commission: 800,
        net: 7200,
        amount_kobo: 720000,
        held_back: 0,
      },
    ]);
    expect(plan.qlozet_kobo).toBe(1050000 - 720000);
  });

  it('several stores in one cart: one share each, lines added up per store', () => {
    const plan = buildSplitPlan(100000, [
      line('a', 25000),
      line('b', 12000),
      line('a', 5000),
      line('c', 50000),
    ]);
    expect(plan.shares.map((s) => [s.business, s.amount_kobo])).toEqual([
      ['a', 2700000],
      ['b', 1080000],
      ['c', 4500000],
    ]);
    expect(plan.shares.every((s) => s.held_back === 0)).toBe(true);
  });

  it('never sends shares that leave too little for the fee (Flutterwave would keep it all)', () => {
    // ₦100,000 item, flat ₦500 commission, no delivery: Qlozet's part would be
    // ₦500, below a ₦5,150 allowance, so every share is trimmed.
    const flat = commissionRuleFrom({
      platform_commission_type: 'fixed',
      platform_commission_flat: 500,
    });
    const plan = buildSplitPlan(100000, [line('a', 100000, flat)]);
    const allowance = feeAllowanceKobo(10000000);
    expect(plan.qlozet_kobo).toBeGreaterThanOrEqual(allowance);
    const s = plan.shares[0];
    expect(s.amount_kobo).toBe(10000000 - allowance);
    // Nothing is lost: what the split doesn't carry is held back for the store.
    expect(s.amount_kobo / 100 + s.held_back).toBeCloseTo(s.net, 2);
  });

  it('rounds shares down to whole kobo', () => {
    const rule = commissionRuleFrom({ platform_commission_percent: 7.5 });
    const plan = buildSplitPlan(20000, [line('a', 3333.33, rule)]);
    expect(Number.isInteger(plan.shares[0].amount_kobo)).toBe(true);
    expect(plan.shares[0].amount_kobo).toBe(
      Math.floor((3333.33 - 3333.33 * 0.075) * 100 + 1e-6),
    );
  });

  it('skips free lines and stores', () => {
    const plan = buildSplitPlan(5000, [
      line('a', 0),
      { business: '', gross: 100, commission: 10 },
    ]);
    expect(plan.shares).toEqual([]);
    expect(plan.qlozet_kobo).toBe(500000);
  });

  it('formats the same plan for both providers', () => {
    const plan = buildSplitPlan(30000, [line('a', 10000), line('b', 15000)]);
    const ids: Record<string, string> = { a: 'RS_A', b: 'RS_B' };
    expect(flutterwaveSubaccounts(plan, (b) => ids[b])).toEqual([
      {
        id: 'RS_A',
        transaction_charge_type: 'flat_subaccount',
        transaction_charge: 9000,
      },
      {
        id: 'RS_B',
        transaction_charge_type: 'flat_subaccount',
        transaction_charge: 13500,
      },
    ]);
    const codes: Record<string, string> = { a: 'ACCT_A', b: 'ACCT_B' };
    expect(paystackSplit(plan, (b) => codes[b])).toEqual({
      type: 'flat',
      currency: 'NGN',
      bearer_type: 'account',
      subaccounts: [
        { subaccount: 'ACCT_A', share: 900000 },
        { subaccount: 'ACCT_B', share: 1350000 },
      ],
    });
  });

  it("spreads a held-back amount over a store's items so rows still add up", () => {
    expect(heldBackPerItem(0, [100, 200])).toEqual([0, 0]);
    const parts = heldBackPerItem(30, [100, 200]);
    expect(parts).toEqual([10, 20]);
    const odd = heldBackPerItem(10, [1, 1, 1]);
    expect(odd.reduce((a, b) => a + b, 0)).toBeCloseTo(10, 2);
  });
  it('takes what a store owes out of its share, never below zero', () => {
    const plan = buildSplitPlan(25000, [line('a', 10000), line('b', 15000)]);
    const before = plan.qlozet_kobo;
    const out = applyRecovery(plan, { a: 2500.555, b: 999999 });
    const a = out.shares.find((s) => s.business === 'a')!;
    const b = out.shares.find((s) => s.business === 'b')!;
    expect(a.amount_kobo).toBe(900000 - 250055);
    expect(a.recovered).toBe(2500.55);
    expect(b.amount_kobo).toBe(0);
    expect(b.recovered).toBe(13500);
    expect(out.qlozet_kobo).toBe(before + 250055 + 1350000);
    // The total never changes, and the original plan is untouched.
    expect(out.qlozet_kobo + out.shares.reduce((t, s) => t + s.amount_kobo, 0)).toBe(out.total_kobo);
    expect(plan.shares[0].amount_kobo).toBe(900000);
    expect(applyRecovery(plan, {})).toEqual(plan);
  });
});
