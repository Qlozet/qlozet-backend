import { Types } from 'mongoose';
import { BusinessService } from './business.service';

/**
 * Split payments: when the provider sent each store its share, the store's
 * earnings are written down as already paid (released, never in the
 * wallet). Anything the split couldn't carry goes through the wallet, and a
 * payment that wasn't split is recorded exactly as before.
 */
describe('BusinessService — earnings for split payments', () => {
  const ORDER = new Types.ObjectId();
  const HIMBA = new Types.ObjectId();
  const ITEM = new Types.ObjectId();
  const quiet = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const chain = (v: any) => ({
    sort: () => chain(v),
    select: () => chain(v),
    lean: async () => v,
  });

  function build(splitTx: any) {
    const created: any[] = [];
    const walletIncs: any[] = [];
    const service: any = Object.create(BusinessService.prototype);
    Object.assign(service, {
      logger: quiet,
      orderModel: {
        updateOne: jest.fn(async () => ({ modifiedCount: 1 })),
        findById: jest.fn(async () => ({
          _id: ORDER,
          type: 'standard',
          items: [{ _id: ITEM, business: HIMBA, total_price: 10_000 }],
        })),
      },
      businessEarningsModel: {
        exists: jest.fn(async () => null),
        create: jest.fn(async (row: any) => created.push(row)),
      },
      walletModel: {
        findOneAndUpdate: jest.fn(async (_q: any, u: any) =>
          walletIncs.push(u.$inc),
        ),
      },
      platformSettingsModel: {
        findOne: () =>
          chain({
            platform_commission_percent: 10,
            tailored_order_upfront_percent: 65,
          }),
      },
      transactionModel: { findOne: jest.fn(() => chain(splitTx)) },
      productService: { findById: jest.fn() },
    });
    return { service, created, walletIncs };
  }

  const splitTx = (heldBack = 0) => ({
    metadata: {
      split: {
        applied: true,
        shares: [
          {
            business: String(HIMBA),
            net: 9000,
            amount_kobo: 900000 - heldBack * 100,
            held_back: heldBack,
          },
        ],
      },
    },
  });

  it('a split payment is recorded as paid to the store, not added to its wallet', async () => {
    const { service, created, walletIncs } = build(splitTx());
    await service.recordBusinessEarnings(ORDER);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      business: HIMBA,
      item: ITEM,
      amount: 10_000,
      commission: 1_000,
      net_amount: 9_000,
      released: true,
      settlement: 'split',
    });
    expect(walletIncs).toEqual([]);
  });

  it('the part a split held back goes through the wallet, so nothing is lost', async () => {
    const { service, created, walletIncs } = build(splitTx(500));
    await service.recordBusinessEarnings(ORDER);
    expect(
      created.map((r) => [r.settlement, r.released, r.net_amount]),
    ).toEqual([
      ['split', true, 8_500],
      ['wallet', false, 500],
    ]);
    expect(created.reduce((s, r) => s + r.amount, 0)).toBeCloseTo(10_000, 6);
    expect(created.reduce((s, r) => s + r.commission, 0)).toBeCloseTo(1_000, 6);
    expect(walletIncs).toEqual([{ pending_balance: 500 }]);
  });

  it('a payment that was not split is recorded the old way', async () => {
    const { service, created, walletIncs } = build(null);
    await service.recordBusinessEarnings(ORDER);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ net_amount: 9_000, released: false });
    expect(created[0].settlement).toBeUndefined();
    expect(walletIncs).toEqual([{ pending_balance: 9_000 }]);
  });

  it('only looks at payments the provider confirmed it split', async () => {
    const { service } = build(null);
    await service.recordBusinessEarnings(ORDER);
    const q = service.transactionModel.findOne.mock.calls[0][0];
    expect(q['metadata.split.applied']).toBe(true);
    expect(q['metadata.bespoke_balance']).toEqual({ $ne: true });
  });
});
