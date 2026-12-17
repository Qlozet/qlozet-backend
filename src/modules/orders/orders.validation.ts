import { Injectable, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Product, ProductDocument } from '../products/schemas';
import {
  Business,
  BusinessDocument,
  BusinessStatus,
} from '../business/schemas/business.schema';
import { ProductKind, ClothingType } from './schemas/orders.interfaces';
import { ProcessedOrderItemDto } from './dto/order-item.dto';
import { resolveFabricPurchase } from '../products/fabric-pieces';
import {
  PlatformSettings,
  PlatformSettingsDocument,
} from '../platform/schema/platformSettings.schema';
import { maySellInSplitMode, overDebtLimit } from '../payment/subaccount-rules';
import { ObjectIdUtils } from '../../common/utils/objectId.utils';

@Injectable()
export class OrderValidationService {
  constructor(
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Business.name)
    private readonly businessModel: Model<BusinessDocument>,
    @InjectModel(PlatformSettings.name)
    private readonly settingsModel: Model<PlatformSettingsDocument>,
  ) {}

  /**
   * Refuse to sell on behalf of a vendor who is not cleared to sell.
   *
   * The catalogue already hides these products - every public query filters to
   * vendors whose status is approved or verified - but hiding is not the same
   * as refusing. A product can still reach checkout from a cart saved before
   * the vendor was suspended, a shared link, or a bespoke quote, and until now
   * the order went through: money taken, and an obligation created with a
   * vendor the platform has not cleared.
   *
   * Checked per item rather than per order, because an order can span vendors
   * and only one of them may be the problem.
   */
  private async assertVendorMaySell(
    businessId: Types.ObjectId | string | undefined,
  ): Promise<void> {
    if (!businessId) return; // nothing to check — handled elsewhere

    const business = await this.businessModel
      .findById(businessId)
      .select('business_name status is_active split_ready')
      .lean();

    if (!business) {
      throw new BadRequestException(
        'This item belongs to a store that no longer exists.',
      );
    }

    const name = business.business_name ?? 'This store';
    const sellable: string[] = [
      BusinessStatus.APPROVED,
      BusinessStatus.VERIFIED,
    ];

    if (business.is_active === false) {
      throw new BadRequestException(
        `${name} is not currently trading, so this item cannot be ordered.`,
      );
    }
    if (!sellable.includes(String(business.status))) {
      throw new BadRequestException(
        `${name} has not completed verification yet, so this item cannot ` +
          'be ordered. Remove it from your bag to continue.',
      );
    }

    // Split payments send the store's share straight to its own bank. With
    // no subaccount, that share would have to sit with Qlozet, which is the
    // holding we're not allowed to do.
    const settings = await this.settingsModel
      .findOne()
      .select('settlement_mode split_debt_limit')
      .lean();
    if (!maySellInSplitMode(settings?.settlement_mode, business)) {
      throw new BadRequestException(
        `${name} can't take payments right now, so this item cannot be ` +
          'ordered. Remove it from your bag to continue.',
      );
    }
    // A split store that owes too much from refunds pauses until it pays.
    if (settings?.settlement_mode === 'split') {
      const Wallet = (this.businessModel as any).db?.models?.['Wallet'];
      const wallet: any = Wallet
        ? await Wallet.findOne(ObjectIdUtils.refMatch('business', String(businessId)))
            .select('owed_balance owed_reserved')
            .lean()
        : null;
      const owed = (Number(wallet?.owed_balance) || 0) + (Number(wallet?.owed_reserved) || 0);
      if (overDebtLimit(settings.settlement_mode, owed, (settings as any).split_debt_limit)) {
        throw new BadRequestException(
          `${name} can't take orders right now, so this item cannot be ` +
            'ordered. Remove it from your bag to continue.',
        );
      }
    }
  }

  /** Entry point for a single order item */
  async validateOrderItem(
    item: Partial<ProcessedOrderItemDto>,
  ): Promise<{ total_price: number; breakdown: any }> {
    if (!item.product_id)
      throw new BadRequestException('Product ID is required');

    // Fetch product once
    const product = await this.productModel.findById(item.product_id);
    if (!product) throw new BadRequestException('Product not found');

    await this.assertVendorMaySell((product as any).business);

    let totalPrice = 0;
    const breakdown: any = {
      product: product.kind,
      fabrics: [],
      variants: [],
      accessories: [],
      styles: [],
    };
    /** ---------------- CLOTHING ---------------- */
    if (product.kind === ProductKind.CLOTHING) {
      const clothing = product.clothing;
      if (!clothing)
        throw new BadRequestException('Clothing product details missing');

      const isCustomize = clothing.type === ClothingType.CUSTOMIZE;
      const {
        fabric_selections,
        color_variant_selections,
        style_selections,
        accessory_selections,
      } = item.selections || {};

      // Validation rules. A made-to-order line may carry neither a fabric
      // nor a size: it is cut from the customer's measurements, in the
      // vendor's own cloth (priced into the garment) or in a fabric bought
      // from another vendor (applied_fabric_id, billed on its own line).
      if (isCustomize) {
        if (fabric_selections?.length && color_variant_selections?.length)
          throw new BadRequestException(
            'Customized clothing cannot include both fabric and variant selections',
          );
      } else {
        if ((item as any).applied_fabric_id)
          throw new BadRequestException(
            'Only made-to-order pieces can be made in another vendor\'s fabric. Remove the fabric to buy this piece as it is.',
          );
        if (!color_variant_selections?.length)
          throw new BadRequestException(
            'Non-customized clothing must include variant selections',
          );
        if (
          fabric_selections?.length ||
          accessory_selections?.length ||
          style_selections?.length
        )
          throw new BadRequestException(
            'Non-customized clothing cannot include fabrics, styles, or accessories',
          );
      }

      /** ---------------- VARIANT PRICING ---------------- */
      if (
        Array.isArray(color_variant_selections) &&
        color_variant_selections?.length
      ) {
        for (const cv of color_variant_selections) {
          // `color_variant_id` may be the INNER size-variant _id (preferred) or
          // the OUTER colour-variant _id. Resolve the colour + the specific size
          // variant from either form — kept in sync with normalizeSelections so
          // validation and inventory deduction agree on the same variant.
          let color = clothing.color_variants?.find((vDoc: any) =>
            (vDoc.variants || []).some(
              (v: any) => String(v._id) === String(cv.color_variant_id),
            ),
          );
          let variant = (color?.variants || []).find(
            (v: any) => String(v._id) === String(cv.color_variant_id),
          );

          // Fallback: the id was the OUTER colour variant → pick the size in it.
          if (!variant) {
            color = clothing.color_variants?.find(
              (vDoc: any) => String(vDoc._id) === String(cv.color_variant_id),
            );
            variant =
              (cv.size
                ? (color?.variants || []).find((v: any) => v.size === cv.size)
                : undefined) ??
              (color?.variants?.length === 1 ? color.variants[0] : undefined);
          }

          if (!color || !variant)
            throw new BadRequestException(
              `Color variant not found: ${cv.color_variant_id}`,
            );

          if ((variant.stock ?? 0) < (cv.quantity ?? 0))
            throw new BadRequestException(
              `Not enough stock for variant "${variant._id}". Remaining: ${variant.stock}`,
            );

          // `variant.price` is an "extra cost" SURCHARGE added on top of the
          // product's selling price (discounted → base), not a replacement.
          const base =
            product.discounted_price && product.discounted_price > 0
              ? product.discounted_price
              : (product.base_price ?? 0);
          const price = base + (variant.price || 0);
          totalPrice += price * (cv.quantity ?? 1);

          breakdown.variants.push({
            name: variant._id,
            price,
            quantity: cv.quantity ?? 1,
          });
        }
      }

      /** ---------------- FABRIC PRICING ---------------- */
      if (Array.isArray(fabric_selections) && fabric_selections?.length > 0) {
        for (const f of fabric_selections) {
          const fabric = clothing.fabrics?.find(
            (fab) => String(fab._id) === String(f.fabric_id),
          );
          if (!fabric)
            throw new BadRequestException(`Fabric not found: ${f.fabric_id}`);

          // Auto-resolve yardage from yard_per_order if not provided
          let resolvedYardage = f.yardage;
          if (!resolvedYardage && f.size && fabric.variants?.length) {
            const matchingVariant = fabric.variants.find(
              (v) => v.size?.toLowerCase() === f.size!.toLowerCase(),
            );
            if (matchingVariant?.yard_per_order) {
              resolvedYardage = matchingVariant.yard_per_order;
            }
          }
          if (!resolvedYardage) resolvedYardage = 0;

          if ((fabric.yard_length ?? 0) < resolvedYardage)
            throw new BadRequestException(
              `Insufficient fabric stock for "${fabric.name}". Remaining: ${fabric.yard_length}`,
            );

          const price = (fabric.price_per_yard ?? 0) * resolvedYardage;
          totalPrice += price * (f.quantity ?? 1);

          breakdown.fabrics.push({
            name: fabric.name,
            yardage: resolvedYardage,
            price,
          });
        }
      }

      /** ---------------- STYLE PRICING ---------------- */
      if (Array.isArray(style_selections) && style_selections?.length > 0) {
        for (const s of style_selections) {
          const style = clothing.styles?.find(
            (st) => String(st._id) === String(s.style_id),
          );
          if (!style)
            throw new BadRequestException(`Style not found: ${s.style_id}`);

          const price = style.price ?? 0;
          totalPrice += price;

          breakdown.styles.push({
            name: style.name,
            price,
          });
        }
      }

      /** ---------------- ACCESSORY PRICING ---------------- */
      if (
        Array.isArray(accessory_selections) &&
        accessory_selections?.length > 0
      ) {
        for (const a of accessory_selections) {
          const accessory = clothing.accessories?.find(
            (acc) => String(acc._id) === String(a.accessory_id),
          );
          if (!accessory)
            throw new BadRequestException(
              `Accessory not found: ${a.accessory_id}`,
            );

          let price = accessory.price ?? 0;
          const variants = accessory.variants;
          if (a.variant_id && variants.length > 0) {
            let found = false;

            for (const v of variants) {
              if (v._id?.toString() === a.variant_id.toString()) {
                found = true;
                price += price ?? 0; // whatever your pricing logic is
                break;
              }
            }

            if (!found) {
              throw new BadRequestException(
                `Selected variant not found for accessory "${accessory.name}"`,
              );
            }
          }

          totalPrice += price * (a.quantity ?? 1);

          breakdown.accessories.push({
            name: accessory.name,
            price,
            quantity: a.quantity,
          });
        }
      }
    } else if (product.kind === ProductKind.FABRIC) {
      /** ---------------- FABRIC PRODUCT ---------------- */
      const fabricSelections = item.selections?.fabric_selections;
      if (!fabricSelections?.length)
        throw new BadRequestException(
          'Fabric product must include fabric selections',
        );
      if (
        (item.selections?.color_variant_selections?.length ?? 0) > 0 ||
        (item.selections?.style_selections?.length ?? 0) > 0 ||
        (item.selections?.accessory_selections?.length ?? 0) > 0
      ) {
        throw new BadRequestException(
          'Fabric product cannot include styles, color variants, or accessories',
        );
      }

      for (const f of fabricSelections) {
        const fabric = product.fabric;
        if (!fabric)
          throw new BadRequestException(`Fabric not found: ${f.fabric_id}`);

        // Piece rules (whole pieces, piece-only fabrics) apply here too.
        const price = resolveFabricPurchase(fabric as any, f as any).cost;
        totalPrice += price;

        breakdown.fabrics.push({
          name: fabric.name,
          yardage: f.yardage,
          price,
        });
      }
    } else if (product.kind === ProductKind.ACCESSORY) {
      /** ---------------- ACCESSORY PRODUCT ---------------- */
      const accessorySelections = item.selections?.accessory_selections;
      if (!accessorySelections?.length)
        throw new BadRequestException(
          'Accessory product must include accessory selections',
        );

      if (
        item.selections?.color_variant_selections?.length ||
        item.selections?.style_selections?.length ||
        item.selections?.fabric_selections?.length
      )
        throw new BadRequestException(
          'Accessory product cannot include styles, variants, or fabrics',
        );

      for (const a of accessorySelections) {
        const accessory = product.accessory;
        if (!accessory)
          throw new BadRequestException(
            `Accessory not found: ${a.accessory_id}`,
          );

        let price = accessory.price ?? 0;
        const variants = accessory.variants;
        if (a.variant_id && variants.length > 0) {
          let found = false;

          for (const v of variants) {
            if (v._id?.toString() === a.variant_id.toString()) {
              found = true;
              price += price ?? 0;
              break;
            }
          }

          if (!found) {
            throw new BadRequestException(
              `Selected variant not found for accessory "${accessory.name}"`,
            );
          }
        }

        totalPrice += price * (a.quantity ?? 1);

        breakdown.accessories.push({
          name: accessory.name,
          price,
          quantity: a.quantity,
        });
      }
    } else {
      /** ---------------- UNSUPPORTED ---------------- */
      throw new BadRequestException(
        `Unsupported product kind: ${product.kind}`,
      );
    }

    return { total_price: totalPrice, breakdown };
  }
  /** ---------------- FULL ORDER VALIDATION ---------------- */
  async validateCompleteOrder(
    items: ProcessedOrderItemDto[],
  ): Promise<{ total_order_price: number; item_breakdowns: any[] }> {
    if (!items?.length)
      throw new BadRequestException('Order must contain at least one item');

    let total_order_price = 0;
    const item_breakdowns: any = [];

    for (const item of items) {
      const result = await this.validateOrderItem(item);
      total_order_price += result.total_price;
      item_breakdowns.push(result.breakdown);
    }

    return { total_order_price, item_breakdowns };
  }
}
