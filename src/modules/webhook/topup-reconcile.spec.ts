import {
  TopUpReconcileCron,
  topUpReconcileFilter,
  TOPUP_RECONCILE_MAX_AGE_MS,
  TOPUP_RECONCILE_MIN_AGE_MS,
} from './topup-reconcile.cron';

describe('topUpReconcileFilter', () => {
  it('picks pending card top-ups between 3 minutes and 48 hours old', () => {
    const now = new Date('2026-12-06T12:00:00Z');
    const f = topUpReconcileFilter(now);
    expect(f).toMatchObject({ channel: 'wallet_topup', type: 'fund', status: 'pending' });
    expect(now.getTime() - f.createdAt.$lte.getTime()).toBe(TOPUP_RECONCILE_MIN_AGE_MS);
    expect(now.getTime() - f.createdAt.$gte.getTime()).toBe(TOPUP_RECONCILE_MAX_AGE_MS);
  });
});

describe('TopUpReconcileCron', () => {
  const model = (refs: string[]) => {
    const q: any = {
      sort: () => q,
      limit: () => q,
      select: () => q,
      lean: async () => refs.map((reference) => ({ reference })),
    };
    return { find: jest.fn(() => q) } as any;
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
});
