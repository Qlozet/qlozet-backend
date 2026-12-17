import { Types } from 'mongoose';
import {
  TopUpReconcileCron,
  topUpReconcileFilter,
  TOPUP_RECONCILE_MAX_AGE_MS,
} from './topup-reconcile.cron';
import { WebhookService } from './webhook.service';
import { TransactionSchema } from '../transactions/schema/transaction.schema';
import { MemoryMongo, stubLogger } from '../../test-utils/memory-mongo';

/**
 * A card top-up is credited when it is confirmed paid. Marking it paid and
 * crediting the wallet are two steps, so a crash or a failed credit between
 * them used to leave it "success" with nothing credited, and nothing looked
 * at it again. The 10-minute check now picks those up too, and credits once.
 */

jest.setTimeout(60_000);

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = new Date('2026-12-12T12:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe('topUpReconcileFilter (real Mongo)', () => {
  const mongo = new MemoryMongo();
  let Tx: any;

  beforeAll(async () => {
    await mongo.start();
    Tx = mongo.model('Transaction', TransactionSchema);
  });
  afterAll(() => mongo.stop());

  const topUp = (reference: string, f: Record<string, unknown>) =>
    Tx.collection.insertOne({ reference, channel: 'wallet_topup', type: 'fund', wallet: new Types.ObjectId(), amount: 5000, ...f });

  it('picks pending top-ups to ask about, and paid ones never credited', async () => {
    await topUp('PENDING-FRESH', { status: 'pending', createdAt: ago(1 * MIN) }); // too new: the shop's own confirm first
    await topUp('PENDING', { status: 'pending', createdAt: ago(30 * MIN) });
    await topUp('PENDING-OLD', { status: 'pending', createdAt: ago(TOPUP_RECONCILE_MAX_AGE_MS + MIN) });
    await topUp('PAID-UNCREDITED', { status: 'success', createdAt: ago(2 * DAY), metadata: { funding_credited: false } });
    await topUp('PAID-NO-FLAG', { status: 'success', createdAt: ago(5 * DAY) });
    await topUp('PAID-CREDITED', { status: 'success', createdAt: ago(2 * DAY), metadata: { funding_credited: true } });
    // Before every credit path set the flag: credited without it, never touch.
    await topUp('PAID-LEGACY', { status: 'success', createdAt: new Date('2026-10-20T10:00:00Z') });
    await topUp('PAID-TOO-OLD', { status: 'success', createdAt: ago(40 * DAY) });
    // Saved before create() kept the channel: still a top-up.
    await topUp('OLD-CHANNEL', { channel: 'checkout', status: 'pending', createdAt: ago(20 * MIN) });
    await Tx.collection.insertOne({ reference: 'CHECKOUT', channel: 'checkout', type: 'debit', status: 'success', createdAt: ago(DAY) });

    const picked = await Tx.find(topUpReconcileFilter(NOW)).lean();
    expect(picked.map((t: any) => t.reference).sort()).toEqual(['OLD-CHANNEL', 'PAID-NO-FLAG', 'PAID-UNCREDITED', 'PENDING']);
  });
});

describe('verifyAndFinalize: a top-up marked paid but never credited', () => {
  const build = (tx: any) => {
    const credited: number[] = [];
    let flag = tx.metadata?.funding_credited === true;
    const service = Object.create(WebhookService.prototype) as WebhookService;
    Object.assign(service, {
      logger: stubLogger,
      transactionService: {
        findByReference: jest.fn(async () => tx),
        claimMetadataFlag: jest.fn(async () => {
          if (flag) return false;
          flag = true;
          return true;
        }),
        attachMetadata: jest.fn(),
      },
      walletsService: { creditWallet: jest.fn(async (_w: string, amount: number) => credited.push(amount)) },
      nairaGateway: { verify: jest.fn() },
    });
    return { service, credited };
  };
  const paidTopUp = (over: Record<string, unknown> = {}) => ({
    reference: 'TOPUP-1',
    channel: 'wallet_topup',
    type: 'fund',
    status: 'success',
    amount: 5000,
    wallet: new Types.ObjectId(),
    createdAt: new Date('2026-12-10T10:00:00Z'),
    metadata: {},
    save: jest.fn(),
    ...over,
  });

  it('credits it, once, without asking the provider again', async () => {
    const tx = paidTopUp();
    const { service, credited } = build(tx);

    await expect(service.verifyAndFinalize('TOPUP-1')).resolves.toEqual({ success: true, status: 'success' });
    await service.verifyAndFinalize('TOPUP-1');

    expect(credited).toEqual([5000]);
    expect((service as any).nairaGateway.verify).not.toHaveBeenCalled();
  });

  it('leaves a top-up from before the credited flag alone', async () => {
    const tx = paidTopUp({ createdAt: new Date('2026-10-20T10:00:00Z') });
    const { service, credited } = build(tx);
    await service.verifyAndFinalize('TOPUP-1');
    expect(credited).toEqual([]);
  });
});

describe('TopUpReconcileCron', () => {
  // Top-ups come back for the top-up query; token purchases for theirs.
  const model = (refs: string[], tokenRefs: string[] = []) => {
    const q = (list: string[]): any => {
      const self: any = {
        sort: () => self,
        limit: () => self,
        select: () => self,
        lean: async () => list.map((reference) => ({ reference })),
      };
      return self;
    };
    return {
      find: jest.fn((filter: any) => q(filter?.channel === 'token_purchase' ? tokenRefs : refs)),
    } as any;
  };

  it('confirms each through verifyAndFinalize and counts the credited ones', async () => {
    const verifyAndFinalize = jest
      .fn()
      .mockResolvedValueOnce({ success: true, status: 'success' })
      .mockResolvedValueOnce({ success: false, status: 'pending' })
      .mockRejectedValueOnce(new Error('Paystack down'));
    const cron = new TopUpReconcileCron({ verifyAndFinalize } as any, model(['a', 'b', 'c']));
    await expect(cron.run()).resolves.toBe(1);
    expect(verifyAndFinalize.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c']);
  });

  it('also confirms token packs bought by card', async () => {
    const verifyAndFinalize = jest.fn().mockResolvedValue({ success: true, status: 'success' });
    const cron = new TopUpReconcileCron({ verifyAndFinalize } as any, model(['a'], ['t1']));
    await expect(cron.run()).resolves.toBe(2);
    expect(verifyAndFinalize.mock.calls.map((c) => c[0])).toEqual(['a', 't1']);
  });
});
