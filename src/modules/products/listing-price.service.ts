import {
  CallHandler,
  ExecutionContext,
  Global,
  Injectable,
  Logger,
  Module,
  NestInterceptor,
} from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { from, Observable } from 'rxjs';
import { mergeMap } from 'rxjs/operators';
import { Product, ProductSchema } from './schemas/product.schema';
import { Discount, DiscountSchema } from './schemas/discount.schema';
import { listingPrice } from './listing-price';

const KINDS = new Set(['clothing', 'fabric', 'accessory']);

/** Only what the opening price needs: no images, no descriptions. */
const PRICE_FIELDS =
  'kind base_price discounted_price default_styles_price applied_discount clothing.type ' +
  'clothing.styles.price clothing.styles.type clothing.styles.categories clothing.styles.is_default ' +
  'clothing.color_variants.variants.size clothing.color_variants.variants.price';

/**
 * Adds listing_price and listing_price_before_discount to every product in a
 * response (see listing-price.ts). The prices are worked out on the way out,
 * not stored: discounts are written straight to the collection from several
 * places and flash sales start and end on a timer, so a stored copy would
 * drift. The product's own fields are re-read here, so it does not matter
 * which fields the endpoint chose to send.
 */
@Injectable()
export class ListingPriceService {
  private readonly logger = new Logger(ListingPriceService.name);

  constructor(
    @InjectModel(Product.name) private readonly productModel: Model<Product>,
    @InjectModel(Discount.name) private readonly discountModel: Model<Discount>,
  ) {}

  /**
   * A plain copy of `data` with the prices added. Never fails the request:
   * on any error the response goes out as it was (cards then fall back to
   * their own sum).
   */
  async attach<T>(data: T): Promise<T> {
    if (data == null || typeof data !== 'object') return data;
    try {
      // The same JSON the client would get (documents run their toJSON).
      const plain = JSON.parse(JSON.stringify(data));
      const found: Record<string, any>[] = [];
      collectProducts(plain, found, 0);
      if (!found.length) return plain;

      const ids = [...new Set(found.map(idOf).filter((id) => Types.ObjectId.isValid(id)))];
      if (!ids.length) return plain;
      const products = await this.productModel
        .find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } })
        .select(PRICE_FIELDS)
        .lean();
      const byId = new Map(products.map((p: any) => [String(p._id), p]));

      const discountIds = [
        ...new Set(
          products
            .filter((p: any) => p.applied_discount && p.clothing?.type === 'customize')
            .map((p: any) => String(p.applied_discount)),
        ),
      ];
      const discounts = discountIds.length
        ? await this.discountModel
            .find({ _id: { $in: discountIds.map((id) => new Types.ObjectId(id)) } })
            .lean()
        : [];
      const discountById = new Map(discounts.map((d: any) => [String(d._id), d]));

      for (const obj of found) {
        const p = byId.get(idOf(obj));
        if (!p) continue;
        const price = listingPrice(p as any, discountById.get(String((p as any).applied_discount)));
        obj.listing_price = price.listing_price;
        obj.listing_price_before_discount = price.listing_price_before_discount;
      }
      return plain;
    } catch (e) {
      this.logger.warn(`Listing prices skipped: ${(e as Error).message}`);
      return data;
    }
  }
}

const idOf = (obj: Record<string, any>) => String(obj._id ?? obj.id ?? '');

/** Product-shaped objects anywhere in the response: a kind, a base price, an id. */
function collectProducts(value: unknown, out: Record<string, any>[], depth: number) {
  if (depth > 8 || value == null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const v of value) collectProducts(v, out, depth + 1);
    return;
  }
  const obj = value as Record<string, any>;
  if (KINDS.has(obj.kind) && obj.base_price !== undefined && (obj._id || obj.id)) {
    out.push(obj);
  }
  for (const key of Object.keys(obj)) {
    const v = obj[key];
    if (v && typeof v === 'object') collectProducts(v, out, depth + 1);
  }
}

/** Put on a route that returns products for shop cards. */
@Injectable()
export class ListingPriceInterceptor implements NestInterceptor {
  constructor(private readonly listingPrices: ListingPriceService) {}

  intercept(_ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(mergeMap((data) => from(this.listingPrices.attach(data))));
  }
}

/** Global so any controller can use the interceptor without new imports. */
@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Product.name, schema: ProductSchema },
      { name: Discount.name, schema: DiscountSchema },
    ]),
  ],
  providers: [ListingPriceService, ListingPriceInterceptor],
  exports: [ListingPriceService, ListingPriceInterceptor],
})
export class ListingPriceModule {}
