import { inferChannel } from './transaction-channel';
import { isWalletTopUp } from '../webhook/topup-funding-flag';

describe('inferChannel (repairing rows saved as checkout)', () => {
  const row = (r: any) => ({ channel: 'checkout', ...r });

  it('reads the real channel back from the rest of the row', () => {
    expect(inferChannel(row({ type: 'fund' }))).toBe('wallet_topup');
    expect(inferChannel(row({ type: 'refund', metadata: { refund_type: 'wallet' } }))).toBe('refund');
    expect(inferChannel(row({ type: 'debit', metadata: { debt_recovery: true, payment_method: 'wallet' } }))).toBe('debt_recovery');
    expect(inferChannel(row({ type: 'debit', metadata: { withdrawal: true } }))).toBe('payout');
    expect(inferChannel(row({ type: 'debit', metadata: { payout_amount: 900 } }))).toBe('payout');
    expect(inferChannel(row({ type: 'debit', metadata: { reservation_reference: 'RSV-1' } }))).toBe('reservation');
    expect(inferChannel(row({ type: 'debit', metadata: { payment_method: 'wallet' } }))).toBe('wallet_checkout');
    expect(inferChannel(row({ type: 'debit', description: 'Bought the Starter pack: 60 tokens (10 free)' }))).toBe('wallet_topup');
    expect(inferChannel(row({ type: 'debit', description: 'Purchased 5 tokens' }))).toBe('wallet_topup');
  });

  it('leaves real card checkouts and other channels alone', () => {
    expect(inferChannel(row({ type: 'debit', metadata: { payment_method: 'paystack' } }))).toBeNull();
    expect(inferChannel(row({ type: 'debit', metadata: { payment_method: 'stripe' } }))).toBeNull();
    expect(inferChannel({ channel: 'earning', type: 'credit' })).toBeNull();
    expect(inferChannel({ channel: 'wallet_topup', type: 'fund' })).toBeNull();
  });
});

describe('isWalletTopUp', () => {
  it('is a FUND row with a wallet, whatever its channel says', () => {
    expect(isWalletTopUp({ type: 'fund', wallet: 'w1' })).toBe(true);
    expect(isWalletTopUp({ type: 'fund', wallet: null })).toBe(false);
    expect(isWalletTopUp({ type: 'debit', wallet: 'w1' })).toBe(false);
  });
});
