/**
 * Until Dec 2026 TransactionService.create dropped the caller's channel, so
 * every transaction made through it was saved as 'checkout': top-ups,
 * refunds, payouts, wallet payments, reservation fees. The rest of the row
 * still says what it was. This reads it back, for the one-time repair in
 * scripts/backfill-transaction-channels.ts.
 *
 * Returns the channel the row should have, or null to leave it alone (a real
 * card checkout, or anything it can't tell).
 */
export function inferChannel(tx: {
  channel?: string | null;
  type?: string | null;
  description?: string | null;
  metadata?: Record<string, any> | null;
}): string | null {
  if (tx?.channel !== 'checkout') return null;
  const meta = tx.metadata ?? {};
  const type = String(tx.type ?? '');
  const description = String(tx.description ?? '');

  if (type === 'fund') return 'wallet_topup';
  if (type === 'refund') return 'refund';
  if (meta.debt_recovery === true) return 'debt_recovery';
  if (meta.withdrawal === true || meta.payout_amount != null) return 'payout';
  if (meta.reservation_reference != null) return 'reservation';
  if (type === 'debit' && meta.payment_method === 'wallet') return 'wallet_checkout';
  // Tokens bought from the wallet (TokenService writes these as wallet_topup).
  if (type === 'debit' && /^(Bought the |Purchased \d+ tokens?$)/.test(description)) {
    return 'wallet_topup';
  }
  return null;
}
