import { Types } from 'mongoose';
import { WalletsService } from './wallets.service';
import { WalletSchema } from './schema/wallet.schema';
import { MemoryMongo } from '../../test-utils/memory-mongo';
import { refundAmountText, refundDestination } from '../orders/refund-words';

/**
 * A dollar card payment (Stripe) is refunded to the card in dollars, at the
 * rate locked at checkout, never to the naira wallet. What the card can't
 * take (Stripe refuses, or the charge is used up) still reaches the wallet.
 */

jest.setTimeout(60_000);

const stubLogger = { log: () => {}, warn: () => {}, error: () => {} };
// ₦1 = $0.0007 (rate incl. markup): ₦100,000 was charged as $70.00.
const RATE = 0.0007;

describe('WalletsService: refunds of dollar card payments', () => {
  const mongo = new MemoryMongo();
  let walletModel: any;
  let service: WalletsService;
  let rows: any[];
  let charges: any[];
  let partialRefund: jest.Mock;
  const customer = new Types.ObjectId();
  const order = { _id: new Types.ObjectId(), reference: 'QLZ-USD', customer };

  beforeAll(async () => {
    await mongo.start();
    walletModel = mongo.model('Wallet', WalletSchema);
  }, 120_000);
  afterAll(() => mongo.stop());

  beforeEach(async () => {
    await walletModel.deleteMany({});
    rows = [];
    charges = [
      {
        reference: 'TX-STRIPE',
        metadata: { payment_method: 'stripe', charge_currency: 'USD', charge_amount_minor: 7000, fx_rate: RATE },
      },
    ];
    partialRefund = jest.fn(async (_ref: string, minor: number) => ({ ok: true, raw: { id: `re_${minor}` } }));
    service = Object.create(WalletsService.prototype);
    Object.assign(service, {
      logger: stubLogger,
      walletModel,
      stripeProvider: { partialRefund },
      transactionService: {
        create: jest.fn(async (row: any) => {
          rows.push(row);
          return row;
        }),
        stripeChargesForOrder: jest.fn(async () => charges),
        stripeRefundedMinor: jest.fn(async (ref: string) =>
          rows
            .filter((r) => r.metadata?.refund_type === 'stripe_card' && r.metadata?.original_transaction === ref)
            .reduce((s, r) => s + r.metadata.refund_amount_minor, 0),
        ),
      },
    });
  });

  const walletBalance = async () => (await walletModel.findOne({ customer }).lean())?.balance ?? 0;

  it('a full refund goes back to the card as exactly what was charged; the wallet is untouched', async () => {
    const result = await service.refundToCustomerWallet({ order, amount: 100_000, reason: 'return_refund' });

    expect(partialRefund).toHaveBeenCalledTimes(1);
    expect(partialRefund.mock.calls[0][0]).toBe('TX-STRIPE');
    expect(partialRefund.mock.calls[0][1]).toBe(7000);
    expect(partialRefund.mock.calls[0][2].idempotencyKey).toBe('qlozet-refund:TX-STRIPE:0:7000');
    expect(result!.walletId).toBeNull();
    expect(await walletBalance()).toBe(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'refund',
      amount: 100_000,
      metadata: { refund_type: 'stripe_card', refund_amount_minor: 7000, charge_currency: 'USD', stripe_refund_id: 're_7000' },
    });
  });

  it('a part refund sends only that part, in dollars', async () => {
    await service.refundToCustomerWallet({ order, amount: 25_000, reason: 'return_refund' });
    expect(partialRefund.mock.calls[0][1]).toBe(1750); // $17.50
    expect(await walletBalance()).toBe(0);
  });

  it('refunds on one charge never add up to more than was charged', async () => {
    await service.refundToStripeCard({ order, amount: 60_000, reason: 'a' }); // $42.00
    const second = await service.refundToStripeCard({ order, amount: 60_000, reason: 'b' }); // only $28.00 left

    expect(partialRefund.mock.calls.map((c) => c[1])).toEqual([4200, 2800]);
    // The $28.00 is worth ₦40,000; the other ₦20,000 has no card money left to come from.
    expect(second).toMatchObject({ refunded_minor: 2800, remaining: 20_000 });
  });

  it('a cent of rounding at the end of the charge does not leave naira owed', async () => {
    // ₦33,333.33 is $23.33 each time; the last cent of the $70.00 stays
    // unrefunded rather than ever going over the charge.
    for (const reason of ['a', 'b', 'c']) {
      const r = await service.refundToStripeCard({ order, amount: 33_333.33, reason });
      expect(r!.remaining).toBe(0);
    }
    expect(partialRefund.mock.calls.map((c) => c[1]).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(7000);
  });

  it('when Stripe refuses, the customer still gets the money, in the wallet', async () => {
    partialRefund.mockRejectedValueOnce(new Error('charge_disputed'));

    await service.refundToCustomerWallet({ order, amount: 25_000, reason: 'dispute_refund' });

    expect(await walletBalance()).toBe(25_000);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      amount: 25_000,
      metadata: { refund_type: 'wallet', card_refund_failed: 'charge_disputed' },
    });
  });

  it('a naira payment is refunded to the wallet as before', async () => {
    charges = [];
    const result = await service.refundToCustomerWallet({ order, amount: 8_000, reason: 'return_refund' });

    expect(partialRefund).not.toHaveBeenCalled();
    expect(result!.walletId).not.toBeNull();
    expect(await walletBalance()).toBe(8_000);
  });
});

describe('refund-words: what the customer is told', () => {
  it('a dollar card order: the dollar amount, back to the card', () => {
    const order = { processor: 'stripe', fx_rate: RATE, presentment_currency: 'USD' };
    expect(refundAmountText(order, 25_000)).toBe('$17.50');
    expect(refundDestination(order)).toBe('the card you paid with');
  });

  it('a naira order: naira, to the wallet', () => {
    const order = { processor: 'paystack', fx_rate: 1, presentment_currency: 'NGN' };
    expect(refundAmountText(order, 25_000)).toBe('₦25,000');
    expect(refundDestination(order)).toBe('your wallet');
    expect(refundDestination(null)).toBe('your wallet');
  });
});
