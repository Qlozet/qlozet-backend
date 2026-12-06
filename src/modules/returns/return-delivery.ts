// Who pays for delivery on a return.
//
// A customer who changed their mind, or picked the wrong size, pays to send
// the item back and gets the item price back. When the store got it wrong
// (wrong item, damaged, not as described), the customer also gets back:
//   - the delivery they paid for that store's parcel, once per parcel, and
//   - what they paid to send it back, up to the admin limit
//     (platform setting return_send_back_cap).
// The store pays both, from its balance (owed if short), since delivery was
// never part of its earnings.
// The store agreed to the reason when it approved the return; if it disputes
// the reason, it rejects the return and the customer can report a problem.
import { ReturnReason } from './schemas/return.schema';

export const DEFAULT_RETURN_SEND_BACK_CAP = 5000;

const STORE_FAULT: ReadonlySet<string> = new Set([
  ReturnReason.WRONG_ITEM,
  ReturnReason.DAMAGED,
  ReturnReason.NOT_AS_DESCRIBED,
]);

/** True when the reason means the store, not the customer, got it wrong. */
export function isStoreFault(reason: unknown): boolean {
  return STORE_FAULT.has(String(reason));
}

/** The admin limit on refunding what the customer paid to send it back. */
export function sendBackCapFrom(settings: any): number {
  const n = Number(settings?.return_send_back_cap);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : DEFAULT_RETURN_SEND_BACK_CAP;
}

/** What the customer paid to deliver this store's parcel (not fabric legs). */
export function parcelDeliveryFee(order: any, businessId: string): number {
  return (order?.shipments || [])
    .filter(
      (s: any) =>
        String(s.business) === String(businessId) &&
        s.shipment_type !== 'fabric_transfer',
    )
    .reduce((sum: number, s: any) => sum + Math.max(0, Number(s.shipping_fee) || 0), 0);
}

export interface ReturnDeliveryRefund {
  /** The original delivery for the parcel. */
  parcel: number;
  /** What the customer paid to send it back, capped. */
  sent_back: number;
  total: number;
}

export function returnDeliveryRefund(input: {
  reason: unknown;
  parcelFee: number;
  /** The parcel's delivery was already refunded on an earlier return. */
  parcelAlreadyRefunded: boolean;
  sentBackCost: number;
  cap: number;
}): ReturnDeliveryRefund {
  if (!isStoreFault(input.reason)) return { parcel: 0, sent_back: 0, total: 0 };
  const parcel = input.parcelAlreadyRefunded ? 0 : Math.max(0, Math.round(input.parcelFee || 0));
  const sent_back = Math.min(
    Math.max(0, Math.round(input.sentBackCost || 0)),
    Math.max(0, input.cap),
  );
  return { parcel, sent_back, total: parcel + sent_back };
}
