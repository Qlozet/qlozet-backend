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

/** One store as the split readiness check sees it. */
export interface ReadinessStore {
  _id: unknown;
  business_name?: string | null;
  payout_account_number?: string | null;
  payout_bank_code?: string | null;
  split_ready?: boolean | null;
  split_backup_ready?: boolean | null;
  subaccount_error?: string | null;
}

export type NotReadyReason = 'no_bank' | 'setup_failed' | 'waiting';

/**
 * Before split mode goes on: of the stores that can sell today, how many
 * could still be bought from (a working Flutterwave subaccount), how many
 * also have the Paystack backup, and which ones would stop taking orders,
 * with why. `limit` caps the listed stores, never the counts.
 */
export function summarizeSplitReadiness(stores: ReadinessStore[], limit = 50) {
  let ready = 0;
  let backupReady = 0;
  const counts: Record<NotReadyReason, number> = {
    no_bank: 0,
    setup_failed: 0,
    waiting: 0,
  };
  const notReady: {
    business_id: string;
    business_name: string;
    reason: NotReadyReason;
    error: string | null;
  }[] = [];
  for (const s of stores) {
    if (s.split_ready === true) {
      ready++;
      if (s.split_backup_ready === true) backupReady++;
      continue;
    }
    const hasBank = !!(s.payout_account_number && s.payout_bank_code);
    const reason: NotReadyReason = !hasBank
      ? 'no_bank'
      : s.subaccount_error
        ? 'setup_failed'
        : 'waiting';
    counts[reason]++;
    if (notReady.length < limit) {
      notReady.push({
        business_id: String(s._id),
        business_name: s.business_name || 'Unnamed store',
        reason,
        error: reason === 'setup_failed' ? s.subaccount_error || null : null,
      });
    }
  }
  return {
    total: stores.length,
    ready,
    backup_ready: backupReady,
    not_ready: stores.length - ready,
    no_bank: counts.no_bank,
    setup_failed: counts.setup_failed,
    waiting: counts.waiting,
    stores: notReady,
  };
}
