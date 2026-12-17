import { Types } from 'mongoose';
import { WalletsService } from './wallets.service';
import { WalletSchema } from './schema/wallet.schema';
import { MemoryMongo } from '../../test-utils/memory-mongo';
import { refundDestination } from '../orders/refund-words';

/**
 * A naira card payment split to the stores is refunded to that card through
 * the provider that took it, never to the wallet. What the card can't take is
 * held for admin to pay by bank transfer, still never the wallet.
 */

jest.setTimeout(60_000);

const stubLogger = { log: () => {}, warn: () => {}, error: () => {} };

describe('WalletsService: refunds of split card payments', () => {
  const mongo = new MemoryMongo();
  let walletModel: any;
  let service: WalletsService;
  let rows: any[];
  let charges: any[];
  let refundCard: jest.Mock;
  const customer = new Types.ObjectId();
  const order = { _id: new Types.ObjectId(), reference: 'QLZ-SPLIT', customer };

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
        reference: 'TX-DEP',
        amount: 30_000,
        metadata: { split: { provider: 'flutterwave', applied: true } },
      },
      {
        reference: 'TX-BAL',
        amount: 20_000,
        metadata: { split: { provider: 'paystack', applied: true } },
      },
    ];
    refundCard = jest.fn(async (ref: string, amount: number) => ({
      id: `rf_${ref}_${amount}`,
    }));
    service = Object.create(WalletsService.prototype);
    Object.assign(service, {
      logger: stubLogger,
      walletModel,
      stripeProvider: { partialRefund: jest.fn() },
      nairaGateway: { refundCard },
      transactionService: {
        create: jest.fn(async (row: any) => {
          rows.push(row);
          return row;
        }),
        stripeChargesForOrder: jest.fn(async () => []),
        splitChargesForOrder: jest.fn(async () => charges),
        nairaRefundedKobo: jest.fn(async (ref: string) =>
          rows
            .filter(
              (r) =>
                r.metadata?.refund_type === 'naira_card' &&
                r.metadata?.original_transaction === ref,
            )
            .reduce((s, r) => s + r.metadata.refund_amount_kobo, 0),
        ),
      },
    });
  });

  const walletBalance = async () =>
    (await walletModel.findOne({ customer }).lean())?.balance ?? 0;

  it('goes back to the card, spreading over the charges oldest first; the wallet is untouched', async () => {
    const result = await service.refundToCustomerWallet({
      order,
      amount: 40_000.5,
      reason: 'return_refund',
    });

    expect(refundCard.mock.calls).toEqual([
      ['TX-DEP', 30_000],
      ['TX-BAL', 10_000.5],
    ]);
    expect(result!.walletId).toBeNull();
    expect(await walletBalance()).toBe(0);
    expect(
      rows.map((r) => [
        r.metadata.refund_type,
        r.amount,
        r.status,
        r.metadata.provider,
      ]),
    ).toEqual([
      ['naira_card', 30_000, 'success', 'flutterwave'],
      ['naira_card', 10_000.5, 'success', 'paystack'],
    ]);
  });

  it('never refunds a charge twice over', async () => {
    await service.refundToCard({ order, amount: 30_000, reason: 'a' });
    await service.refundToCard({ order, amount: 5_000, reason: 'b' });
    expect(refundCard.mock.calls).toEqual([
      ['TX-DEP', 30_000],
      ['TX-BAL', 5_000],
    ]);
  });

  it('refunds the named charge first', async () => {
    await service.refundToCard({
      order,
      amount: 20_000,
      reason: 'paid_after_cancel',
      chargeReference: 'TX-BAL',
    });
    expect(refundCard.mock.calls).toEqual([['TX-BAL', 20_000]]);
  });

  it('holds what the card refuses for a bank transfer, not the wallet', async () => {
    refundCard.mockRejectedValueOnce(new Error('card closed'));
    const result = await service.refundToCustomerWallet({
      order,
      amount: 12_000,
      reason: 'dispute',
    });

    expect(result!.card).toMatchObject({
      remaining: 0,
      manual: 12_000,
      error: 'card closed',
    });
    expect(await walletBalance()).toBe(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'refund',
      amount: 12_000,
      status: 'pending',
      metadata: {
        refund_type: 'bank_transfer',
        card_refund_failed: 'card closed',
      },
    });
  });

  it('holds what is more than the card was charged for a bank transfer', async () => {
    const result = await service.refundToCard({
      order,
      amount: 50_100,
      reason: 'return_refund',
    });
    expect(result).toMatchObject({
      refunded_minor: 5_000_000,
      manual: 100,
      remaining: 0,
    });
    expect(rows.at(-1)).toMatchObject({
      status: 'pending',
      amount: 100,
      metadata: { refund_type: 'bank_transfer' },
    });
  });

  it('leaves orders without a split charge to the wallet as before', async () => {
    charges = [];
    const result = await service.refundToCustomerWallet({
      order,
      amount: 5_000,
      reason: 'r',
    });
    expect(refundCard).not.toHaveBeenCalled();
    expect(result!.walletId).toBeTruthy();
    expect(await walletBalance()).toBe(5_000);
  });

  it('tells the shopper a split order went back to the card', () => {
    expect(refundDestination({ split_paid: true })).toBe(
      'the card you paid with',
    );
    expect(refundDestination({ processor: 'flutterwave' })).toBe('your wallet');
  });
});
