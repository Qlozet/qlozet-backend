/**
 * How a refund reads to the customer. An order paid by card through Stripe
 * (a dollar payment) is refunded to that card, in the currency they paid,
 * at the rate locked at checkout (see WalletsService.refundToStripeCard);
 * a naira card payment split to the stores goes back to that card in naira
 * (split_paid); everything else goes to the naira wallet. Refund amounts are worked out
 * in naira, so messages convert them here.
 */

export interface RefundOrderLike {
  processor?: string | null;
  /** Paid by naira card split to the stores: refunds go back to that card, in naira. */
  split_paid?: boolean | null;
  fx_rate?: number | null;
  presentment_currency?: string | null;
}

/** Whether this order's refunds go back to a card in another currency. */
export function refundsToCard(order: RefundOrderLike | null | undefined): boolean {
  return order?.processor === 'stripe' && Number(order?.fx_rate) > 0;
}

/** The amount as the customer will see it come back: "₦12,000" or "$8.73". */
export function refundAmountText(order: RefundOrderLike | null | undefined, naira: number): string {
  if (!refundsToCard(order)) return `₦${Number(naira).toLocaleString()}`;
  const currency = String(order!.presentment_currency || 'USD').toUpperCase();
  const value = Math.round(Number(naira) * Number(order!.fx_rate) * 100) / 100;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(value);
  } catch {
    return `${currency} ${value.toFixed(2)}`;
  }
}

/** Where it went: "your wallet" or "the card you paid with". */
export function refundDestination(order: RefundOrderLike | null | undefined): string {
  return refundsToCard(order) || !!order?.split_paid ? 'the card you paid with' : 'your wallet';
}
