import { Types } from 'mongoose';
import { TokenService } from './token.service';
import { WalletsService } from './wallets.service';
import { TokenSchema, TokenTransactionSchema } from './schema/token.schema';
import { MemoryMongo, stubLogger } from '../../test-utils/memory-mongo';
import { tokenPurchaseReconcileFilter } from '../webhook/topup-reconcile.cron';

/**
 * Phase 4: token packs are paid by card, not from a wallet, and shoppers
 * can't top up once split payments are on.
 */

jest.setTimeout(60_000);

describe('Token packs bought by card', () => {
  const mongo = new MemoryMongo();
  let Token: any;
  let TokenTx: any;
  let service: TokenService;
  let txs: Map<string, any>;
  let initialize: jest.Mock;
  let verify: jest.Mock;
  const customer = new Types.ObjectId().toString();
  const pack = {
    id: 'starter',
    name: 'Starter',
    price_ngn: 2000,
    tokens: 20,
    bonus_tokens: 5,
    active: true,
  };

  beforeAll(async () => {
    await mongo.start();
    Token = mongo.model('Token', TokenSchema);
    TokenTx = mongo.model('TokenTransaction', TokenTransactionSchema);
  }, 120_000);
  afterAll(() => mongo.stop());

  beforeEach(async () => {
    await Token.deleteMany({});
    await TokenTx.deleteMany({});
    txs = new Map();
    let n = 0;
    initialize = jest.fn(async () => ({
      data: { paymentUrl: 'https://pay/x', processor: 'flutterwave' },
    }));
    verify = jest.fn(async (ref: string) => {
      txs.get(ref).status = 'success';
    });
    service = Object.create(TokenService.prototype);
    Object.assign(service, {
      logger: stubLogger,
      tokenModel: Token,
      tokenTransactionModel: TokenTx,
      platformService: { getSettings: async () => ({ token_packs: [pack] }) },
      nairaGateway: { initialize, verify },
      transactionService: {
        create: async (row: any) => {
          const tx = { ...row, reference: `QLZ-T${++n}`, status: 'pending' };
          txs.set(tx.reference, tx);
          return tx;
        },
        findByReference: async (ref: string) => ({
          ...txs.get(ref),
          metadata: { ...txs.get(ref).metadata },
        }),
        claimMetadataFlag: async (ref: string, key: string) => {
          const tx = txs.get(ref);
          if (tx.metadata[key] === true) return false;
          tx.metadata[key] = true;
          return true;
        },
        attachMetadata: async (ref: string, patch: any) =>
          Object.assign(txs.get(ref).metadata, patch),
      },
    });
  });

  const balance = async () =>
    (await Token.findOne({ customer: new Types.ObjectId(customer) }).lean())
      ?.tokens ?? 0;

  it('starts a card charge for the pack price, with no wallet and no split', async () => {
    const res: any = await service.startCardPurchase(
      'starter',
      { customer },
      'a@b.co',
    );
    expect(res).toMatchObject({
      amount: 2000,
      tokens: 25,
      authorization_url: 'https://pay/x',
    });
    const tx = txs.get(res.reference);
    expect(tx).toMatchObject({
      channel: 'token_purchase',
      amount: 2000,
      type: 'debit',
    });
    expect(tx.wallet).toBeUndefined();
    expect(tx.order).toBeUndefined();
    expect(tx.metadata.token_purchase).toMatchObject({
      pack_id: 'starter',
      total_tokens: 25,
      customer,
    });
    expect(initialize).toHaveBeenCalledWith(res.reference, 'a@b.co', {
      returnTo: 'shop',
    });
    expect(await balance()).toBe(0);
  });

  it('refuses a pack that is not on sale', async () => {
    await expect(
      service.startCardPurchase('gone', { customer }, 'a@b.co'),
    ).rejects.toThrow(/no longer on sale/);
  });

  it('gives the tokens once the payment is confirmed, only once', async () => {
    const { reference } = await service.startCardPurchase(
      'starter',
      { customer },
      'a@b.co',
    );
    const first = await service.confirmCardPurchase(reference, { customer });
    expect(verify).toHaveBeenCalledWith(reference);
    expect(first).toMatchObject({
      status: 'success',
      tokens_added: 25,
      balance: 25,
    });
    // The webhook arrives too: nothing more.
    expect(await service.creditCardPurchase(txs.get(reference))).toBe(false);
    await service.confirmCardPurchase(reference, { customer });
    expect(await balance()).toBe(25);
    expect(await TokenTx.countDocuments({})).toBe(1);
  });

  it('gives nothing while the payment is unpaid', async () => {
    verify.mockImplementation(async () => undefined);
    const { reference } = await service.startCardPurchase(
      'starter',
      { customer },
      'a@b.co',
    );
    const res = await service.confirmCardPurchase(reference, { customer });
    expect(res).toMatchObject({ status: 'pending', tokens_added: 0 });
    expect(await balance()).toBe(0);
  });

  it("someone else can't check another person's purchase", async () => {
    const { reference } = await service.startCardPurchase(
      'starter',
      { customer },
      'a@b.co',
    );
    await expect(
      service.confirmCardPurchase(reference, {
        customer: new Types.ObjectId().toString(),
      }),
    ).rejects.toThrow(/not found/);
  });

  it('the clean-up job looks at pending and uncredited card purchases only', () => {
    const f: any = tokenPurchaseReconcileFilter(new Date());
    expect(f.channel).toBe('token_purchase');
    expect(f.$or[1]).toMatchObject({
      status: 'success',
      'metadata.tokens_credited': { $ne: true },
    });
  });
});

describe('Shopper top-ups and refunds in split mode', () => {
  const make = (mode: string, rows: any[] = []) => {
    const s: any = Object.create(WalletsService.prototype);
    Object.assign(s, {
      logger: stubLogger,
      platformSettingsModel: {
        findOne: () => ({
          select: () => ({ lean: async () => ({ settlement_mode: mode }) }),
        }),
      },
      getOrCreateWallet: jest.fn(async () => ({ _id: 'w1', id: 'w1' })),
      transactionService: {
        create: jest.fn(async () => ({ reference: 'QLZ-F' })),
        refundsForCustomer: jest.fn(async () => ({ rows, total: rows.length })),
      },
      nairaGateway: {
        initialize: jest.fn(async () => ({ data: { paymentUrl: 'u' } })),
      },
    });
    return s as WalletsService;
  };

  it('refuses a shopper top-up in split mode, but lets a store top up to pay what it owes', async () => {
    await expect(
      make('split').fundWallet(5000, 'a@b.co', 'c1'),
    ).rejects.toThrow(/no longer available/);
    await expect(
      make('split').fundWallet(5000, 'a@b.co', undefined, 'b1'),
    ).resolves.toBeTruthy();
    await expect(
      make('wallet').fundWallet(5000, 'a@b.co', 'c1'),
    ).resolves.toBeTruthy();
  });

  it('lists refunds with where each one went', async () => {
    const rows = [
      {
        reference: 'R1',
        amount: 100,
        status: 'success',
        metadata: { refund_type: 'naira_card', order_reference: 'O1' },
      },
      {
        reference: 'R2',
        amount: 50,
        status: 'pending',
        metadata: { refund_type: 'bank_transfer' },
      },
      {
        reference: 'R3',
        amount: 20,
        status: 'success',
        metadata: { refund_type: 'wallet_from_paystack' },
      },
      {
        reference: 'R4',
        amount: 70,
        status: 'success',
        metadata: {
          refund_type: 'stripe_card',
          charge_currency: 'USD',
          refund_amount_minor: 4900,
        },
      },
    ];
    const res = await make('split', rows).customerRefunds('c1');
    expect(
      res.items.map((i) => [i.reference, i.destination, i.status]),
    ).toEqual([
      ['R1', 'card', 'refunded'],
      ['R2', 'bank_transfer', 'waiting_for_transfer'],
      ['R3', 'wallet', 'refunded'],
      ['R4', 'card', 'refunded'],
    ]);
    expect(res.items[3].card_amount).toEqual({ currency: 'USD', minor: 4900 });
  });
});
