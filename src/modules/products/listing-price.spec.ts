import { Types } from 'mongoose';
import { MemoryMongo } from '../../test-utils/memory-mongo';
import { PriceCalculationService } from '../orders/orders.price-calculation';
import { listingPrice } from './listing-price';
import { ListingPriceService } from './listing-price.service';
import { ProductSchema } from './schemas/product.schema';
import { DiscountSchema } from './schemas/discount.schema';

/**
 * A card shows exactly what the product page opens at: the first colour, the
 * first size under it, the default styles, and the discount as checkout
 * applies it. Each case is checked against the checkout calculator itself.
 */

jest.setTimeout(60_000);

const id = () => new Types.ObjectId();

const style = (part: string, price: number, extra: Record<string, unknown> = {}) => ({
  _id: id(),
  name: `${part} ${price}`,
  type: part,
  categories: [part],
  price,
  ...extra,
});

const colour = (sizes: [string, number][]) => ({
  _id: id(),
  name: 'Indigo',
  hex: '#223',
  variants: sizes.map(([size, price]) => ({ _id: id(), size, price, stock: 5 })),
});

/** What checkout charges for the page's opening selection. */
async function checkoutPrice(product: any, discount: any = null): Promise<number> {
  const svc = new PriceCalculationService(
    { findById: async () => product } as any,
    { findById: () => ({ lean: async () => discount }) } as any,
  );
  const first = product.clothing?.color_variants?.[0];
  const variant = first?.variants?.find((v: any) => v.size) ?? first?.variants?.[0];
  return svc.calculateItemTotal({
    product_id: product._id,
    quantity: 1,
    selections: variant
      ? { color_variant_selection: [{ color_variant_id: variant._id, size: variant.size, quantity: 1 }] }
      : {},
  } as any);
}

describe('listingPrice: the price the product page opens at', () => {
  it('ready-to-wear: the base price, plus the opening size surcharge', async () => {
    const product = {
      _id: id(),
      kind: 'clothing',
      base_price: 10000,
      clothing: { type: 'ready_to_wear', color_variants: [colour([['S', 1500], ['M', 0]]), colour([['S', 0]])] },
    };
    expect(listingPrice(product)).toEqual({ listing_price: 11500, listing_price_before_discount: 11500 });
    expect(await checkoutPrice(product)).toBe(11500);
  });

  it('ready-to-wear on sale: the sale price plus the surcharge, struck through at base plus surcharge', async () => {
    const product = {
      _id: id(),
      kind: 'clothing',
      base_price: 10000,
      discounted_price: 8000,
      clothing: { type: 'ready_to_wear', color_variants: [colour([['M', 1000]])] },
    };
    expect(listingPrice(product)).toEqual({ listing_price: 9000, listing_price_before_discount: 11000 });
    expect(await checkoutPrice(product)).toBe(9000);
  });

  it('custom outfit: base + default styles + surcharge', async () => {
    const product = {
      _id: id(),
      kind: 'clothing',
      base_price: 20000,
      clothing: {
        type: 'customize',
        styles: [style('neckline', 1500), style('neckline', 500), style('sleeve', 2000, { is_default: true })],
        color_variants: [colour([['S', 2000]])],
      },
    };
    // Defaults: the cheapest neckline (500) and the marked sleeve (2,000).
    expect(listingPrice(product).listing_price).toBe(24500);
    expect(await checkoutPrice(product)).toBe(24500);
  });

  it('custom outfit with a percentage discount: taken off the whole outfit, as checkout does', async () => {
    const discount = { _id: id(), type: 'percentage', value: 20 };
    const product = {
      _id: id(),
      kind: 'clothing',
      base_price: 20000,
      // The listing's own sale price only knows the base: 20% of 20,000.
      discounted_price: 16000,
      applied_discount: discount._id,
      clothing: {
        type: 'customize',
        styles: [style('neckline', 1500)],
        color_variants: [colour([['S', 2000]])],
      },
    };
    const price = listingPrice(product, discount);
    // 23,500 before; 20% off the lot. The old card sum said 16,000 + 1,500 = 17,500
    // and left the surcharge out.
    expect(price).toEqual({ listing_price: 18800, listing_price_before_discount: 23500 });
    expect(await checkoutPrice(product, discount)).toBe(18800);
  });

  it('custom outfit with a fixed discount: the amount off once', async () => {
    const discount = { _id: id(), type: 'fixed', value: 3000 };
    const product = {
      _id: id(),
      kind: 'clothing',
      base_price: 20000,
      discounted_price: 17000,
      applied_discount: discount._id,
      clothing: { type: 'customize', styles: [style('collar', 1000)], color_variants: [] },
    };
    expect(listingPrice(product, discount).listing_price).toBe(18000);
    expect(await checkoutPrice(product, discount)).toBe(18000);
  });

  it('a colour with no sizes, or no colours at all, adds nothing', async () => {
    const product = {
      _id: id(),
      kind: 'clothing',
      base_price: 7000,
      clothing: { type: 'ready_to_wear', color_variants: [] },
    };
    expect(listingPrice(product).listing_price).toBe(7000);
    expect(await checkoutPrice(product)).toBe(7000);
  });

  it('fabric and accessories keep their per-unit sale price', () => {
    expect(listingPrice({ kind: 'fabric', base_price: 2000, discounted_price: 1800 })).toEqual({
      listing_price: 1800,
      listing_price_before_discount: 2000,
    });
    expect(listingPrice({ kind: 'accessory', base_price: 5000 }).listing_price).toBe(5000);
    // A "sale" price above the base is not a discount.
    expect(listingPrice({ kind: 'accessory', base_price: 5000, discounted_price: 6000 }).listing_price).toBe(5000);
  });
});

describe('ListingPriceService.attach', () => {
  const mongo = new MemoryMongo();
  let Product: any;
  let Discount: any;
  let service: ListingPriceService;

  beforeAll(async () => {
    await mongo.start();
    Product = mongo.model('Product', ProductSchema);
    Discount = mongo.model('Discount', DiscountSchema);
    service = new ListingPriceService(Product, Discount);
  });
  afterAll(() => mongo.stop());

  const insert = async (doc: Record<string, unknown>) => {
    const _id = id();
    await Product.collection.insertOne({ _id, ...doc });
    return _id;
  };

  it('adds the opening price to products anywhere in a response, whatever fields the endpoint picked', async () => {
    const discount = await Discount.collection.insertOne({ type: 'percentage', value: 10 });
    const outfit = await insert({
      kind: 'clothing',
      base_price: 10000,
      applied_discount: discount.insertedId,
      clothing: {
        type: 'customize',
        styles: [{ _id: id(), type: 'neckline', categories: ['neckline'], price: 2000 }],
        color_variants: [{ _id: id(), name: 'Red', variants: [{ _id: id(), size: 'M', price: 1000 }] }],
      },
    });
    const dress = await insert({
      kind: 'clothing',
      base_price: 5000,
      clothing: { type: 'ready_to_wear', color_variants: [] },
    });

    // A feed row with a trimmed product (no styles, no colours, no discount)
    // and a paged list of a second one under `id`.
    const response = {
      items: [{ itemId: String(outfit), product: { _id: outfit, kind: 'clothing', base_price: 10000 } }],
      page: { rows: [{ id: String(dress), kind: 'clothing', base_price: 5000, name: 'Dress' }] },
      note: 'not a product',
    };
    const out: any = await service.attach(response);

    expect(out.items[0].product.listing_price).toBe(11700); // 13,000 less 10%
    expect(out.items[0].product.listing_price_before_discount).toBe(13000);
    expect(out.page.rows[0].listing_price).toBe(5000);
    expect(out.page.rows[0].name).toBe('Dress');
    expect(out.note).toBe('not a product');
  });

  it('leaves a response with no products, or an unknown product, as it was', async () => {
    expect(await service.attach({ ok: true })).toEqual({ ok: true });
    const ghost = { _id: String(id()), kind: 'fabric', base_price: 100 };
    expect(await service.attach([ghost])).toEqual([ghost]);
    expect(await service.attach(null)).toBeNull();
  });

  it('never fails the request: on a database error the response goes out unchanged', async () => {
    const broken = new ListingPriceService(
      { find: () => ({ select: () => ({ lean: () => Promise.reject(new Error('db down')) }) }) } as any,
      Discount,
    );
    const data = [{ _id: String(id()), kind: 'clothing', base_price: 1 }];
    expect(await broken.attach(data)).toBe(data);
  });
});
