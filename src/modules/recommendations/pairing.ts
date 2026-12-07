/**
 * The two "goes with this" rows on a product page.
 *
 * Frequently bought together is real orders only: a product shows when it
 * was in the same completed order as this one at least
 * MIN_BOUGHT_TOGETHER_ORDERS times. Nothing qualifies → nothing shown (the
 * row hides itself), so it appears on its own once there are enough orders.
 *
 * Complete the look is for clothing only: accessories for the same side
 * (men / women, unisex always fits), the same store's first. Fabric and
 * accessory pages get nothing.
 */
import type { Audience } from './catalog/product-facts';

export const MIN_BOUGHT_TOGETHER_ORDERS = 2;

/**
 * Products bought with `itemId`, most often first, kept only when they
 * shared at least `minOrders` orders with it. A product appearing twice in
 * one order (two sizes) counts once for that order.
 */
export function coPurchasedIds(
  orders: Array<{ items?: Array<{ product?: unknown }> }>,
  itemId: string,
  minOrders = MIN_BOUGHT_TOGETHER_ORDERS,
): string[] {
  const counts = new Map<string, number>();
  for (const order of orders) {
    const ids = new Set(
      (order.items ?? [])
        .map((i) => (i?.product == null ? '' : String(i.product)))
        .filter(Boolean),
    );
    if (!ids.has(itemId)) continue;
    for (const id of ids) {
      if (id === itemId) continue;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= minOrders)
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);
}

/**
 * Which accessory audiences go with these garments. Men's pieces → men +
 * unisex; women's → women + unisex; a mix, or no audience known → null (any).
 */
export function lookAudiences(garmentAudiences: Array<Audience | undefined>): Audience[] | null {
  const sides = new Set(garmentAudiences.filter((a): a is Audience => a === 'men' || a === 'women'));
  if (sides.size !== 1) return null;
  return [[...sides][0], 'unisex'];
}

/** Same-store accessories first, otherwise in the order given. */
export function sameStoreFirst<T extends { vendor?: string }>(items: T[], stores: Set<string>): T[] {
  const mine = items.filter((i) => i.vendor && stores.has(i.vendor));
  const rest = items.filter((i) => !(i.vendor && stores.has(i.vendor)));
  return [...mine, ...rest];
}
