/**
 * Every path that credits a wallet top-up has set metadata.funding_credited
 * since the wallet's verify endpoint started using it (31 Oct 2026). Older
 * paid top-ups were credited without it, so they must never be re-credited.
 */
export const FUNDING_FLAG_SINCE = new Date('2026-11-01T00:00:00Z');

/**
 * A wallet top-up is a FUND row with a wallet, the same test the crediting
 * code uses. Not the channel: until Dec 2026 every transaction was saved with
 * channel 'checkout', so top-ups made before then don't say 'wallet_topup'.
 */
export function isWalletTopUp(tx: { type?: string | null; wallet?: unknown } | null | undefined): boolean {
  return tx?.type === 'fund' && tx?.wallet != null;
}
