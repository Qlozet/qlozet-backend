import { Schema, Types } from 'mongoose';
import { TransactionService } from './transactions.service';
import { TransactionSchema } from './schema/transaction.schema';
import { MemoryMongo } from '../../test-utils/memory-mongo';
import { displayStatus } from './transaction-visibility';

/**
 * A card payment is written as pending before the card page opens, so every
 * closed card page left a "Pending" row forever. People see a pending card
 * payment for an hour ("processing"), then not at all; admins see it as
 * "not completed". A pending withdrawal is real and always shows.
 */

jest.setTimeout(60_000);

const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);

describe('displayStatus', () => {
  it('names each kind of pending transaction', () => {
    expect(displayStatus({ status: 'pending', channel: 'checkout', createdAt: ago(5 * MIN) }, 'owner')).toBe('processing');
    expect(displayStatus({ status: 'pending', channel: 'wallet_topup', createdAt: ago(90 * MIN) }, 'admin')).toBe('not_completed');
    expect(displayStatus({ status: 'pending', channel: 'payout', createdAt: ago(3 * 24 * 60 * MIN) }, 'owner')).toBe('on_the_way');
    expect(displayStatus({ status: 'pending', channel: 'payout', createdAt: ago(3 * 24 * 60 * MIN) }, 'admin')).toBe('payout_delayed');
    expect(displayStatus({ status: 'pending', channel: 'payout', createdAt: ago(60 * MIN) }, 'admin')).toBe('on_the_way');
    expect(displayStatus({ status: 'success', channel: 'checkout' }, 'owner')).toBe('success');
  });
});

describe('TransactionService lists: pending card payments', () => {
  const mongo = new MemoryMongo();
  let Tx: any;
  let service: TransactionService;
  const customer = new Types.ObjectId();
  const business = new Types.ObjectId();
  const wallet = new Types.ObjectId();

  beforeAll(async () => {
    await mongo.start();
    Tx = mongo.model('Transaction', TransactionSchema);
    for (const name of ['Order', 'Wallet']) mongo.model(name, new Schema({}, { strict: false }));
    await mongo.connection.collection('wallets').insertOne({ _id: wallet, business });
    service = Object.create(TransactionService.prototype) as TransactionService;
    Object.assign(service, { transactionModel: Tx });
  });
  afterAll(() => mongo.stop());
  beforeEach(() => Tx.collection.deleteMany({}));

  /** Written raw so createdAt stays as given. */
  const tx = (reference: string, f: Record<string, unknown>) =>
    Tx.collection.insertOne({ reference, type: 'debit', amount: 1000, createdAt: new Date(), ...f });

  it("a customer's list: fresh card payments show as processing, abandoned ones are gone", async () => {
    await tx('FRESH', { initiator: customer, status: 'pending', channel: 'checkout', createdAt: ago(10 * MIN) });
    await tx('ABANDONED-CHECKOUT', { initiator: customer, status: 'pending', channel: 'checkout', createdAt: ago(2 * 60 * MIN) });
    await tx('ABANDONED-TOPUP', { initiator: customer, status: 'pending', channel: 'wallet_topup', type: 'fund', createdAt: ago(5 * 60 * MIN) });
    await tx('PAID', { initiator: customer, status: 'success', channel: 'checkout', createdAt: ago(3 * 24 * 60 * MIN) });
    await tx('FAILED', { initiator: customer, status: 'failed', channel: 'checkout', createdAt: ago(3 * 60 * MIN) });

    const mine: any = await service.findByCustomer(String(customer), 1, 20);
    const byRef = Object.fromEntries(mine.data.map((t: any) => [t.reference, t.display_status]));
    expect(byRef).toEqual({ FRESH: 'processing', PAID: 'success', FAILED: 'failed' });
    expect(mine.total_items).toBe(3);

    // The admin console's customer page sees every row.
    const admin: any = await service.findByCustomer(String(customer), 1, 20, undefined, 'admin');
    const adminByRef = Object.fromEntries(admin.data.map((t: any) => [t.reference, t.display_status]));
    expect(adminByRef['ABANDONED-CHECKOUT']).toBe('not_completed');
    expect(adminByRef['ABANDONED-TOPUP']).toBe('not_completed');
    expect(admin.total_items).toBe(5);
  });

  it("a vendor's ledger: an abandoned card top-up is gone, a withdrawal on its way stays", async () => {
    await tx('VENDOR-TOPUP', { initiator: business, wallet, status: 'pending', channel: 'wallet_topup', type: 'fund', createdAt: ago(3 * 60 * MIN) });
    await tx('WITHDRAWAL', { wallet, status: 'pending', channel: 'payout', createdAt: ago(3 * 24 * 60 * MIN) });
    await tx('EARNING', { wallet, status: 'success', channel: 'earning', type: 'credit' });

    const mine: any = await service.findByBusiness(business, 1, 20);
    const byRef = Object.fromEntries(mine.data.map((t: any) => [t.reference, t.display_status]));
    expect(byRef).toEqual({ WITHDRAWAL: 'on_the_way', EARNING: 'success' });

    const admin: any = await service.findByBusiness(business, 1, 20, undefined, 'admin');
    const adminByRef = Object.fromEntries(admin.data.map((t: any) => [t.reference, t.display_status]));
    expect(adminByRef).toEqual({ 'VENDOR-TOPUP': 'not_completed', WITHDRAWAL: 'payout_delayed', EARNING: 'success' });
  });
});
