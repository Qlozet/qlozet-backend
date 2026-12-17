import {
  defaultCommissionPercent,
  maySellInSplitMode,
  subaccountKey,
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
