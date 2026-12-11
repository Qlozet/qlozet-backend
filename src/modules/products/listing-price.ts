import { discountAmount } from './discount-amount';
import { defaultStylesPrice, usesDefaultStyles, StyleLike } from './style-defaults';

/**
 * The price a product card shows: exactly what the product page opens at.
 *
 * Both shops open a clothing listing on its first colour and the first size
 * listed under it, with the default styles filled in, and price that with
 * the checkout maths (orders.price-calculation.ts). Cards used to add up
 * part of it themselves (sale price + default styles), so they missed the
 * opening size's surcharge and, on a custom outfit, took a percentage
 * discount off the base alone when checkout takes it off the whole outfit.
 *
 * Mirrors calculateClothingTotal for quantity 1 with no picks:
 *  - ready-to-wear: sale (or base) price + the opening variant's surcharge;
 *  - custom outfit: base + default styles + surcharge, then the applied
 *    discount off that whole total;
 *  - fabric and accessories: the per-unit sale (or base) price, as before.
 */

export interface ListingPriceInput {
  kind?: string | null;
  base_price?: number | null;
  discounted_price?: number | null;
  default_styles_price?: number | null;
  applied_discount?: unknown;
  clothing?: {
    type?: string | null;
    styles?: StyleLike[] | null;
    color_variants?: { variants?: { size?: string | null; price?: number | null }[] | null }[] | null;
  } | null;
}

export interface ListingPrice {
  /** What the product page opens at, after any discount. */
  listing_price: number;
  /** The same before discount (struck through when higher). */
  listing_price_before_discount: number;
}

const money = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** The first colour's first sized variant: what both product pages pick first. */
export function openingSurcharge(product: ListingPriceInput): number {
  if (product?.kind !== 'clothing') return 0;
  const first = product.clothing?.color_variants?.[0];
  const variants = first?.variants ?? [];
  const variant = variants.find((v) => v?.size) ?? variants[0];
  return Math.max(0, num(variant?.price));
}

/** The sale price when it is a real discount, else the base price. */
export function craftPrice(product: ListingPriceInput): number {
  const base = Math.max(0, num(product?.base_price));
  const sale = num(product?.discounted_price);
  return sale > 0 && sale < base ? sale : base;
}

/**
 * `discount` is the product's applied discount document (only read for a
 * custom outfit, where checkout applies it to the whole total).
 */
export function listingPrice(product: ListingPriceInput, discount?: unknown): ListingPrice {
  const base = Math.max(0, num(product?.base_price));

  if (product?.kind !== 'clothing') {
    return { listing_price: money(craftPrice(product)), listing_price_before_discount: money(base) };
  }

  const surcharge = openingSurcharge(product);

  if (product.clothing?.type === 'customize') {
    const styles = usesDefaultStyles(product as any)
      ? product.clothing?.styles?.length
        ? defaultStylesPrice(product.clothing.styles)
        : Math.max(0, num(product.default_styles_price))
      : 0;
    const before = base + styles + surcharge;
    const off = product.applied_discount && discount ? Math.min(discountAmount(before, discount), before) : 0;
    return { listing_price: money(before - off), listing_price_before_discount: money(before) };
  }

  return {
    listing_price: money(craftPrice(product) + surcharge),
    listing_price_before_discount: money(base + surcharge),
  };
}
