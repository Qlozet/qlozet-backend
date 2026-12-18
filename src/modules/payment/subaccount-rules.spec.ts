import {
  defaultCommissionPercent,
  maySellInSplitMode,
  subaccountKey,
  summarizeSplitReadiness,
} from './subaccount-rules';

describe('subaccount rules', () => {
  it('a subaccount is tied to the key mode, bank and account number', () => {
    expect(subaccountKey('live', '044', '0123456789')).toBe(
      'live:044:0123456789',
    );
    // Same bank account, different key: a different subaccount.
    expect(subaccountKey('test', '044', '0123456789')).not.toBe(
      subaccountKey('live', '044', '0123456789'),
    );
    // Moving bank changes the key, so the subaccount gets moved.
    expect(subaccountKey('live', '058', '0123456789')).not.toBe(
      subaccountKey('live', '044', '0123456789'),
    );
  });

  it('creates subaccounts with the usual commission, never zero', () => {
    expect(defaultCommissionPercent({ platform_commission_percent: 10 })).toBe(
      10,
    );
    expect(
      defaultCommissionPercent({ platform_commission_percent: 12.5 }),
    ).toBe(12.5);
    expect(defaultCommissionPercent({ platform_commission_percent: 0 })).toBe(
      10,
    );
    expect(
      defaultCommissionPercent({ platform_commission_percent: null }),
    ).toBe(10);
    expect(defaultCommissionPercent({})).toBe(10);
    expect(defaultCommissionPercent({ platform_commission_percent: 250 })).toBe(
      100,
    );
  });

  it('only split mode needs a subaccount to sell', () => {
    expect(maySellInSplitMode('wallet', {})).toBe(true);
    expect(maySellInSplitMode(undefined, {})).toBe(true);
    expect(maySellInSplitMode('split', { split_ready: true })).toBe(true);
    expect(maySellInSplitMode('split', { split_ready: false })).toBe(false);
    expect(maySellInSplitMode('split', {})).toBe(false);
  });
});

describe('summarizeSplitReadiness', () => {
  const bank = { payout_account_number: '0123456789', payout_bank_code: '044' };

  it('counts ready stores and says why the others would stop selling', () => {
    const r = summarizeSplitReadiness([
      { _id: 'a', business_name: 'Himba', ...bank, split_ready: true, split_backup_ready: true },
      { _id: 'b', business_name: 'AfraThread', ...bank, split_ready: true, split_backup_ready: false },
      { _id: 'c', business_name: 'BantuBlue', payout_account_number: '', payout_bank_code: null },
      { _id: 'd', business_name: 'Mojacloth', ...bank, split_ready: false, subaccount_error: 'Flutterwave needs a phone number' },
      { _id: 'e', business_name: 'New store', ...bank },
    ]);
    expect(r).toMatchObject({
      total: 5,
      ready: 2,
      backup_ready: 1,
      not_ready: 3,
      no_bank: 1,
      setup_failed: 1,
      waiting: 1,
    });
    expect(r.stores).toEqual([
      { business_id: 'c', business_name: 'BantuBlue', reason: 'no_bank', error: null },
      { business_id: 'd', business_name: 'Mojacloth', reason: 'setup_failed', error: 'Flutterwave needs a phone number' },
      { business_id: 'e', business_name: 'New store', reason: 'waiting', error: null },
    ]);
  });

  it('caps the list but never the counts', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ _id: String(i), business_name: `S${i}` }));
    const r = summarizeSplitReadiness(many, 2);
    expect(r.no_bank).toBe(5);
    expect(r.stores).toHaveLength(2);
  });

  it('a store with no bank is "no bank" even if an old error is stored', () => {
    const r = summarizeSplitReadiness([{ _id: 'x', subaccount_error: 'old' }]);
    expect(r.stores[0]).toMatchObject({ reason: 'no_bank', error: null, business_name: 'Unnamed store' });
  });
});
