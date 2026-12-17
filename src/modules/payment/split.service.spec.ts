import { Types } from 'mongoose';
import { SplitService } from './split.service';

describe('SplitService.planFor', () => {
  const A = new Types.ObjectId();
  const B = new Types.ObjectId();
  const FABRIC_SHOP = new Types.ObjectId();
  const FABRIC = new Types.ObjectId();
  const ORDER = new Types.ObjectId();

  function build(
    order: any,
    settings: any = {
      settlement_mode: 'split',
      platform_commission_percent: 10,
    },
  ) {
    const connection: any = {
      models: {
        Order: { findById: () => ({ lean: async () => order }) },
        Product: {
          findById: () => ({
            select: () => ({ lean: async () => ({ business: FABRIC_SHOP }) }),
          }),
        },
      },
    };
    return new SplitService(
      { getSettings: async () => settings } as any,
      {} as any,
      connection,
    );
  }

  const tx = (amount: number, metadata: any = {}) => ({
    order: ORDER,
    amount,
    metadata,
  });

  it('a cart from two stores pays each its net; delivery stays with Qlozet', async () => {
    const svc = build({
      _id: ORDER,
      items: [
        { business: A, total_price: 20_000 },
        { business: B, total_price: 10_000 },
      ],
    });
    const plan = await svc.planFor(tx(35_000)); // ₦5,000 delivery
    expect(
      plan!.shares.map((s) => [String(s.business), s.amount_kobo]),
    ).toEqual([
      [String(A), 1_800_000],
      [String(B), 900_000],
    ]);
    expect(plan!.qlozet_kobo).toBe(3_500_000 - 2_700_000);
  });

  it("pays another shop for its fabric on a tailor's item", async () => {
    const svc = build({
      _id: ORDER,
      items: [
        {
          business: A,
          total_price: 30_000,
          applied_fabric: FABRIC,
          pricing: { external_fabric: 12_000 },
        },
      ],
    });
    const plan = await svc.planFor(tx(45_000));
    expect(plan!.shares.map((s) => [String(s.business), s.net])).toEqual([
      [String(A), 27_000],
      [String(FABRIC_SHOP), 10_800],
    ]);
  });

  it('a bespoke balance pays only the tailor', async () => {
    const svc = build({
      _id: ORDER,
      type: 'bespoke',
      payment_plan: { tailor: A, balance_amount: 75_000 },
      items: [
        { business: A, total_price: 75_000 },
        { business: FABRIC_SHOP, total_price: 15_000 },
      ],
    });
    const plan = await svc.planFor(tx(75_000, { bespoke_balance: true }));
    expect(plan!.shares).toHaveLength(1);
    expect(String(plan!.shares[0].business)).toBe(String(A));
    expect(plan!.shares[0].net).toBe(67_500);
  });

  it('pays no store when split mode is off, or for top-ups and reservation fees', async () => {
    const order = { _id: ORDER, items: [{ business: A, total_price: 10_000 }] };
    expect(
      await build(order, { settlement_mode: 'wallet' }).planFor(tx(10_000)),
    ).toBeNull();
    const on = build(order);
    expect(
      await on.planFor({ ...tx(10_000), wallet: new Types.ObjectId() }),
    ).toBeNull();
    expect(
      await on.planFor({ ...tx(10_000), channel: 'reservation' }),
    ).toBeNull();
    expect(await on.planFor({ amount: 10_000, metadata: {} })).toBeNull();
    expect(
      await build({ ...order, type: 'reservation' }).planFor(tx(10_000)),
    ).toBeNull();
  });
});
