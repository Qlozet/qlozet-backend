import { Model, Types } from 'mongoose';

/**
 * A shopper's first quick estimate (height, weight, gender) is free. It is
 * offered at sign-up and when a made-to-measure piece needs measurements,
 * and a new shopper has no tokens. One atomic flag on the user decides it,
 * so two estimates at once can't both be free; a failed estimate gives it
 * back.
 */

function toId(customerId?: string | null): Types.ObjectId | null {
  return customerId && Types.ObjectId.isValid(customerId) ? new Types.ObjectId(customerId) : null;
}

/** Whether this shopper's next estimate would be free. */
export async function hasFreeEstimate(users: Model<any>, customerId?: string | null): Promise<boolean> {
  const _id = toId(customerId);
  if (!_id) return false;
  return Boolean(await users.exists({ _id, free_estimate_used: { $ne: true } }));
}

/** Uses the free estimate. True only for the one call that got it. */
export async function claimFreeEstimate(users: Model<any>, customerId?: string | null): Promise<boolean> {
  const _id = toId(customerId);
  if (!_id) return false;
  const res = await users.updateOne(
    { _id, free_estimate_used: { $ne: true } },
    { $set: { free_estimate_used: true } },
  );
  return res.modifiedCount === 1;
}

/** Gives the free estimate back, when the estimate it paid for failed. */
export async function releaseFreeEstimate(users: Model<any>, customerId?: string | null): Promise<void> {
  const _id = toId(customerId);
  if (!_id) return;
  await users.updateOne({ _id }, { $set: { free_estimate_used: false } });
}
