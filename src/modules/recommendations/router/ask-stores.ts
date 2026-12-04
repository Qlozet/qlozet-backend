import { Model, Types } from 'mongoose';
import { ProductStatus } from '../../products/enums/product-status.enum';

/**
 * The stores behind the stylist's picks.
 *
 * Every stylist answer already carries its products with their store
 * populated. This turns that into a short row of store cards, in the order
 * the stores first appear in the ranked picks, so the store behind the best
 * pick comes first. No second search: only stores whose products were picked
 * can appear, so a store card is always relevant to the question.
 *
 * Used for a fresh answer (AskService) and for a reopened conversation
 * (AskConversationsService), so both show the same row.
 */

/** The store fields the stylist populates on each product. */
export const STYLIST_STORE_FIELDS =
  'business_name business_logo_url cover_image_url slug status is_active city state accepts_bespoke';

/** Stores shoppers can buy from (the same rule the stylist hydrates with). */
const LIVE_STATUSES = ['approved', 'verified'];

/** At most this many store cards per answer. */
export const STYLIST_STORES_MAX = 4;

export interface StylistStore {
  business_id: string;
  business_name: string;
  /** For the store address /s/<slug>; null on stores not yet given one. */
  slug: string | null;
  business_logo_url: string | null;
  cover_image_url: string | null;
  city: string | null;
  state: string | null;
  verified: boolean;
  accepts_bespoke: boolean;
  /** How many of this answer's products come from the store. */
  picks: number;
  product_ids: string[];
  /** Mean of the store's product ratings; 0 with none. */
  average_rating: number;
  total_ratings: number;
}

export type StoreRatings = Record<string, { average: number; count: number }>;

export function storesFromPicks(
  products: any[],
  ratings: StoreRatings = {},
  max: number = STYLIST_STORES_MAX,
): StylistStore[] {
  const byId = new Map<string, StylistStore>();
  for (const p of products ?? []) {
    const b = p?.business;
    // Unpopulated (a bare id) or filtered out by the live-store match.
    if (!b || typeof b !== 'object' || !b._id) continue;
    if ((b.status && !LIVE_STATUSES.includes(b.status)) || b.is_active === false) continue;
    const id = String(b._id);
    let store = byId.get(id);
    if (!store) {
      if (byId.size >= max) continue;
      store = {
        business_id: id,
        business_name: b.business_name ?? '',
        slug: b.slug ?? null,
        business_logo_url: b.business_logo_url || null,
        cover_image_url: b.cover_image_url || null,
        city: b.city || null,
        state: b.state || null,
        verified: b.status === 'verified',
        accepts_bespoke: !!b.accepts_bespoke,
        picks: 0,
        product_ids: [],
        average_rating: ratings[id]?.average ?? 0,
        total_ratings: ratings[id]?.count ?? 0,
      };
      byId.set(id, store);
    }
    store.picks += 1;
    if (p._id) store.product_ids.push(String(p._id));
  }
  return [...byId.values()];
}

/** The store ids in a list of products with populated stores. */
export function storeIdsOf(products: any[]): string[] {
  const ids = new Set<string>();
  for (const p of products ?? []) {
    const b = p?.business;
    if (b && typeof b === 'object' && b._id) ids.add(String(b._id));
  }
  return [...ids];
}

/**
 * Store ratings as the store page shows them: the mean of its live
 * products' ratings (ProductsService.getRatingsByBusinessIds, which the
 * recommendations module can't import without a cycle).
 */
export async function storeRatings(
  productModel: Model<any>,
  businessIds: string[],
): Promise<StoreRatings> {
  const ids = businessIds.filter((id) => Types.ObjectId.isValid(id));
  if (!ids.length) return {};
  const rows = await productModel.aggregate([
    {
      $match: {
        business: { $in: ids.map((id) => new Types.ObjectId(id)) },
        status: ProductStatus.ACTIVE,
      },
    },
    {
      $group: {
        _id: '$business',
        sum: { $sum: { $sum: '$ratings.value' } },
        count: { $sum: { $size: { $ifNull: ['$ratings', []] } } },
      },
    },
  ]);
  const out: StoreRatings = {};
  for (const r of rows) {
    out[String(r._id)] = {
      average: r.count > 0 ? Math.round((r.sum / r.count) * 10) / 10 : 0,
      count: r.count,
    };
  }
  return out;
}
