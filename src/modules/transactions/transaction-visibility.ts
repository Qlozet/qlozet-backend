/**
 * Which pending transactions people see, and what they are called. One rule
 * for the customer list, the vendor ledger and the admin console's views of
 * both, so they cannot disagree.
 *
 * A card payment (checkout, wallet top-up, fabric reservation) is written as
 * pending before the card page opens. Every closed card page left one that
 * stayed "Pending" forever, reading as money stuck somewhere. So:
 *  - a pending card payment under an hour old is "processing" (card payments
 *    settle in minutes);
 *  - older than that it was abandoned: hidden from the person's own list,
 *    shown to admins as "not_completed";
 *  - a pending withdrawal is real money on its way to the bank: always shown,
 *    as "on_the_way" (to admins as "payout_delayed" past two days).
 *
 * Nothing is written: the rule is applied as lists are read, so a late
 * payment confirmation (or the top-up reconcile cron, which checks pending
 * top-ups for 48 hours) still goes through and the row comes back as paid.
 */

export const CARD_PAYMENT_CHANNELS = ['checkout', 'wallet_topup', 'reservation'];
export const CARD_PAYMENT_PENDING_MS = 60 * 60 * 1000;
export const PAYOUT_DELAYED_MS = 2 * 24 * 60 * 60 * 1000;

/** Whose eyes: the person the transactions belong to, or the Qlozet team. */
export type TransactionAudience = 'owner' | 'admin';

export type TransactionDisplayStatus =
  | 'processing'
  | 'not_completed'
  | 'on_the_way'
  | 'payout_delayed'
  | 'success'
  | 'failed'
  | 'reversed'
  | 'pending';

/**
 * A query fragment that leaves out abandoned card payments. Owners only:
 * admins see every row. Uses $nor so it combines with any other $or.
 */
export function hideAbandonedCardPayments(now: Date = new Date()): Record<string, unknown> {
  return {
    $nor: [
      {
        status: 'pending',
        channel: { $in: CARD_PAYMENT_CHANNELS },
        createdAt: { $lt: new Date(now.getTime() - CARD_PAYMENT_PENDING_MS) },
      },
    ],
  };
}

/** What a transaction is called in a list. */
export function displayStatus(
  tx: { status?: string | null; channel?: string | null; createdAt?: Date | string | null },
  audience: TransactionAudience,
  now: Date = new Date(),
): TransactionDisplayStatus {
  const status = String(tx?.status ?? '');
  if (status !== 'pending') return (status || 'pending') as TransactionDisplayStatus;
  const created = tx?.createdAt ? new Date(tx.createdAt).getTime() : now.getTime();
  const age = now.getTime() - created;
  if (tx?.channel === 'payout') {
    return audience === 'admin' && age > PAYOUT_DELAYED_MS ? 'payout_delayed' : 'on_the_way';
  }
  if (CARD_PAYMENT_CHANNELS.includes(String(tx?.channel))) {
    return age < CARD_PAYMENT_PENDING_MS ? 'processing' : 'not_completed';
  }
  return 'pending';
}
