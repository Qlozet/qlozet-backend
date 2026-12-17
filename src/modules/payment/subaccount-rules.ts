/**
 * Small rules for split-payment subaccounts, kept pure so they can be tested
 * without the providers (see subaccounts.service.ts).
 */

export interface SubaccountStatus {
  /** Has a Flutterwave subaccount for its current bank: can take split payments. */
  split_ready: boolean;
  /** Also has a Paystack one, so Paystack can take over if Flutterwave is down. */
  split_backup_ready: boolean;
  /** What went wrong, for admins; null when both are set up. */
  error: string | null;
}

/**
 * What a subaccount was made for: the key mode (a test-key subaccount does not
 * exist on the live key), the bank and the account number. A store whose
 * payout account no longer matches needs its subaccount moved.
 */
export function subaccountKey(
  mode: 'live' | 'test',
  bankCode: string,
  accountNumber: string,
): string {
  return `${mode}:${bankCode}:${accountNumber}`;
}

/**
 * The default cut each subaccount is created with, as a percent. Checkout
 * always passes the store's exact share, so this only applies if a payment
 * ever names the subaccount without one; then Qlozet still gets its usual
 * commission rather than nothing. A fixed-amount commission has no percent
 * equivalent, so it falls back to the percent setting (default 10).
 */
export function defaultCommissionPercent(settings: {
  platform_commission_percent?: number | null;
}): number {
  const pct = Number(settings?.platform_commission_percent);
  if (!Number.isFinite(pct) || pct <= 0) return 10;
  return Math.min(pct, 100);
}

/**
 * May this store be paid through split payments? When split mode is on, a
 * store without a working Flutterwave subaccount can't be sold from, because
 * its share would have nowhere to go but Qlozet's own balance.
 */
export function maySellInSplitMode(
  settlementMode: string | null | undefined,
  business: { split_ready?: boolean | null },
): boolean {
  if (settlementMode !== 'split') return true;
  return business?.split_ready === true;
}

/**
 * Split mode: whether a store owes too much to be sold from. Debt is what
 * refunds left it owing plus what a checkout has set aside to recover.
 * A limit of 0 (or unset in wallet mode) never blocks.
 */
export function overDebtLimit(
  settlementMode: string | null | undefined,
  owed: number,
  limit: number | null | undefined,
): boolean {
  if (settlementMode !== 'split') return false;
  const cap = Number(limit ?? 50000);
  if (!(cap > 0)) return false;
  return owed > cap;
}
