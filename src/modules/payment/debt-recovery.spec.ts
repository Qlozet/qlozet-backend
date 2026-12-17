import { Types } from 'mongoose';
import { DebtRecoveryService } from './debt-recovery.service';
import { WalletSchema } from '../wallets/schema/wallet.schema';
import { TransactionSchema } from '../transactions/schema/transaction.schema';
import { MemoryMongo, stubLogger } from '../../test-utils/memory-mongo';
import { SplitPlan } from './split';

/**
 * What a split store owes from refunds comes out of its next split share:
 * set aside when the payment starts, kept when it is paid, given back when
 * it isn't. Never taken twice.
 */

jest.setTimeout(60_000);

describe('DebtRecoveryService', () => {
  const mongo = new MemoryMongo();
  let Wallet: any;
  let Tx: any;
  let service: DebtRecoveryService;
  let history: any[];
  const himba = new Types.ObjectId().toString();
  const bantu = new Types.ObjectId().toString();

  const plan = (aKobo: number, bKobo = 0): SplitPlan => ({
    total_kobo: 10_000_000,
    qlozet_kobo: 10_000_000 - aKobo - bKobo,
    shares: [
      {
        business: himba,
        gross: 0,
        commission: 0,
        net: aKobo / 100,
        amount_kobo: aKobo,
        held_back: 0,
      },
      ...(bKobo
        ? [
            {
              business: bantu,
              gross: 0,
              commission: 0,
              net: bKobo / 100,
              amount_kobo: bKobo,
              held_back: 0,
            },
          ]
        : []),
    ],
  });

  beforeAll(async () => {
    await mongo.start();
    Wallet = mongo.model('Wallet', WalletSchema);
    Tx = mongo.model('Transaction', TransactionSchema);
  }, 120_000);
  afterAll(() => mongo.stop());

  beforeEach(async () => {
    await Wallet.deleteMany({});
    await Tx.deleteMany({});
    history = [];
    await Wallet.create({
      business: new Types.ObjectId(himba),
      owed_balance: 3_000,
      currency: 'NGN',
    });
    await Wallet.create({
      business: new Types.ObjectId(bantu),
      owed_balance: 0,
      currency: 'NGN',
    });
    service = new DebtRecoveryService(
      {
        attachMetadata: async (
          reference: string,
          patch: Record<string, any>,
        ) => {
          const set: Record<string, any> = {};
          for (const [k, v] of Object.entries(patch)) set[`metadata.${k}`] = v;
          await Tx.updateOne({ reference }, { $set: set });
        },
        create: async (row: any) => {
          history.push(row);
          return row;
        },
      } as any,
      mongo.connection,
    );
    (service as any).logger = stubLogger;
  });

  const newTx = async (reference: string, extra: Record<string, any> = {}) => {
    await Tx.create({
      reference,
      amount: 100_000,
      type: 'debit',
      status: 'pending',
      channel: 'checkout',
      metadata: {},
      ...extra,
    });
    return (await Tx.findOne({ reference }).lean()) as any;
  };
  const wallet = async (id: string) =>
    (await Wallet.findOne({ business: new Types.ObjectId(id) }).lean()) as any;

  it('sets aside up to the share, only for stores that owe', async () => {
    const tx = await newTx('QLZ-1');
    const taken = await service.reserve(tx, plan(200_000, 500_000));
    expect(taken).toEqual({ [himba]: 2_000 });
    expect(await wallet(himba)).toMatchObject({
      owed_balance: 1_000,
      owed_reserved: 2_000,
    });
    expect(await wallet(bantu)).toMatchObject({ owed_balance: 0 });
    const saved: any = await Tx.findOne({ reference: 'QLZ-1' }).lean();
    expect(saved.metadata.debt_recovery).toMatchObject({
      state: 'reserved',
      amounts: { [himba]: 2_000 },
    });
  });

  it('two checkouts at once never take the same debt twice', async () => {
    const a = await newTx('QLZ-A');
    const b = await newTx('QLZ-B');
    const [ra, rb] = await Promise.all([
      service.reserve(a, plan(300_000)),
      service.reserve(b, plan(300_000)),
    ]);
    const total = (ra[himba] ?? 0) + (rb[himba] ?? 0);
    expect(total).toBeLessThanOrEqual(3_000);
    const w = await wallet(himba);
    expect(w.owed_balance + w.owed_reserved).toBe(3_000);
  });

  it('pressing Pay again keeps the first reservation', async () => {
    const tx = await newTx('QLZ-1');
    await service.reserve(tx, plan(100_000));
    const again = await service.reserve(
      await Tx.findOne({ reference: 'QLZ-1' }).lean(),
      plan(100_000),
    );
    expect(again).toEqual({ [himba]: 1_000 });
    expect(await wallet(himba)).toMatchObject({
      owed_balance: 2_000,
      owed_reserved: 1_000,
    });
  });

  it('a paid split keeps it and writes it to the store history, once', async () => {
    const tx = await newTx('QLZ-1', { metadata: { order_reference: 'ORD-9' } });
    await service.reserve(tx, plan(100_000));
    await Tx.updateOne(
      { reference: 'QLZ-1' },
      { $set: { status: 'success', 'metadata.split': { applied: true } } },
    );
    await service.onPaid('QLZ-1');
    await service.onPaid('QLZ-1');
    expect(await wallet(himba)).toMatchObject({
      owed_balance: 2_000,
      owed_reserved: 0,
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      type: 'debit',
      amount: 1_000,
      channel: 'debt_recovery',
    });
  });

  it('a payment the provider did not split gives the debt back', async () => {
    const tx = await newTx('QLZ-1');
    await service.reserve(tx, plan(100_000));
    await Tx.updateOne(
      { reference: 'QLZ-1' },
      { $set: { status: 'success', 'metadata.split': { applied: false } } },
    );
    await service.onPaid('QLZ-1');
    expect(await wallet(himba)).toMatchObject({
      owed_balance: 3_000,
      owed_reserved: 0,
    });
    expect(history).toHaveLength(0);
  });

  it('the tidy-up gives back failed and day-old unpaid checkouts, and leaves fresh ones', async () => {
    await service.reserve(await newTx('QLZ-F'), plan(50_000));
    await service.reserve(await newTx('QLZ-OLD'), plan(50_000));
    await service.reserve(await newTx('QLZ-NEW'), plan(50_000));
    await Tx.updateOne({ reference: 'QLZ-F' }, { $set: { status: 'failed' } });
    await Tx.collection.updateOne(
      { reference: 'QLZ-OLD' },
      { $set: { createdAt: new Date(Date.now() - 25 * 3600_000) } },
    );
    await service.tidy();
    expect(await wallet(himba)).toMatchObject({
      owed_balance: 2_500,
      owed_reserved: 500,
    });
  });

  it('a very late payment after a release takes the debt again, and pays back any excess', async () => {
    await service.reserve(await newTx('QLZ-1'), plan(300_000));
    await service.release('QLZ-1');
    // Meanwhile the store paid part of its debt another way.
    await Wallet.updateOne(
      { business: new Types.ObjectId(himba) },
      { $set: { owed_balance: 1_000 } },
    );
    await Tx.updateOne(
      { reference: 'QLZ-1' },
      { $set: { status: 'success', 'metadata.split': { applied: true } } },
    );
    await service.onPaid('QLZ-1');
    expect(await wallet(himba)).toMatchObject({
      owed_balance: 0,
      balance: 2_000,
      owed_reserved: 0,
    });
    expect(history).toHaveLength(1);
  });
});
