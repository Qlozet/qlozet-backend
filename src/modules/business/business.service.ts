import { shipbubbleContactName } from '../logistics/contact-name';
import {
  DEADLINE_PASSED_MESSAGE,
  MANUAL_CHECK_LABELS,
  fullCheckDueAt,
  graceDays,
  missingManualChecks,
  pastFullCheckDeadline,
  verificationMode,
} from '../qoreid/manual-verification';
import { customerForVendor } from '../../common/utils/customer-privacy';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { setMethod } from '../../common/utils/measurement-snapshot';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, Types, PipelineStage } from 'mongoose';
import { Wallet, WalletDocument } from '../wallets/schema/wallet.schema';
import {
  Transaction,
  TransactionDocument,
  TransactionType,
  TransactionStatus,
} from '../transactions/schema/transaction.schema';
import { generateUniqueQlozetReference } from '../../common/utils/generateString';
import { Warehouse, WarehouseDocument } from './schemas/warehouse.schema';
import { CreateWarehouseDto } from './dto/create-warehouse.dto';
import {
  Business,
  BusinessDocument,
  BusinessStatus,
} from './schemas/business.schema';
import { Utils } from 'src/common/utils/pagination';
import { percentageChange } from '../../common/utils/percentageChange';
import { ObjectIdUtils } from 'src/common/utils/objectId.utils';
import { CreateBusinessAddressDto } from './dto/create-address.dto';
import { settlementDate } from './settlement';
import { normalizeOfferings, offeringsUpdate, setupSteps } from './offerings';
import {
  SHIP_AFTER_BALANCE_DAYS,
  balanceDaysFrom,
  balanceDueAt,
} from '../orders/bespoke-payment-plan';
import { Cron, CronExpression } from '@nestjs/schedule';
import { LogisticsService } from '../logistics/logistics.service';
import { User, UserDocument } from '../ums/schemas';
import { PaginationQueryType } from 'src/common/types/pagination.type';
import { ProductService } from '../products/products.service';
import { computeAvailability } from '../products/product-availability';
import { Order, OrderDocument } from '../orders/schemas/orders.schema';
import {
  BusinessEarning,
  BusinessEarningDocument,
} from './schemas/business-earnings.schema';
import {
  PlatformSettings,
  PlatformSettingsDocument,
} from '../platform/schema/platformSettings.schema';
import { CAPACITY_OCCUPYING_STATUSES } from '../orders/schemas/orders.schema';
import {
  Token,
  TokenDocument,
  TokenTransaction,
  TokenTransactionDocument,
  TokenTransactionType,
} from '../wallets/schema/token.schema';
import { bucketSeries, describeRange, resolveDashboardRange } from '../orders/dashboard-range';
import {
  classifyBodyType,
  CLASSIFIER_VERSION,
} from '../../common/utils/body-type-classifier';
import { VendorVerificationNotifier } from '../notifications/vendor-verification-notifier.service';
import {
  PREVIOUS_SLUGS_KEPT,
  ensureStoreSlug,
  freeSlugFor,
  normalizeSlug,
  slugOwnerFilter,
  slugProblem,
} from './store-slug';

/** Orderings the public vendor list accepts. */
export type PublicVendorSort = 'active' | 'newest' | 'name';

/**
 * The body type a vendor sees for a customer: the stored classification when
 * it is about the customer's default set and from the current classifier,
 * otherwise worked out from the default set right now (not written back; a
 * vendor looking at a customer must not change their record).
 */
export function vendorBodyType(
  cached: any,
  defaultSet: { name?: string; measurements?: Record<string, number> } | null | undefined,
  gender?: string | null,
): {
  type: string;
  confidence: string;
  flattering_fits: string[];
  avoid_fits: string[];
  computed_at: Date | null;
} | null {
  const measurements = defaultSet?.measurements;
  if (!measurements || !Object.keys(measurements).length) return null;
  const current =
    cached?.bodyType &&
    (cached.classifier_version ?? 1) === CLASSIFIER_VERSION &&
    (!cached.from_set || cached.from_set === defaultSet?.name);
  if (current) {
    return {
      type: cached.bodyType,
      confidence: cached.confidence,
      flattering_fits: cached.flattering_fits ?? [],
      avoid_fits: cached.avoid_fits ?? [],
      computed_at: cached.computed_at ?? null,
    };
  }
  const result = classifyBodyType(measurements, gender ?? undefined);
  return {
    type: result.bodyType,
    confidence: result.confidence,
    flattering_fits: result.flattering_fits,
    avoid_fits: result.avoid_fits,
    computed_at: null,
  };
}

/** Payout bank fields: only Settings > Payout may change them (see updateBusinessProfile). */
const PAYOUT_FIELDS = [
  'payout_bank_name',
  'payout_bank_code',
  'payout_account_number',
  'payout_account_name',
] as const;

@Injectable()
export class BusinessService {
  private readonly logger = new Logger(BusinessService.name);
  constructor(
    @InjectModel(Business.name)
    private businessModel: Model<BusinessDocument>,
    @InjectModel(Warehouse.name)
    private warehouseModel: Model<WarehouseDocument>,
    @InjectModel(PlatformSettings.name)
    private platformSettingsModel: Model<PlatformSettingsDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly logisticService: LogisticsService,
    private readonly productService: ProductService,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(Order.name) private orderModel: Model<OrderDocument>,
    @InjectModel(BusinessEarning.name)
    private businessEarningsModel: Model<BusinessEarningDocument>,
    @InjectModel(Wallet.name)
    private walletModel: Model<WalletDocument>,
    @InjectModel(Transaction.name)
    private transactionModel: Model<TransactionDocument>,
    @InjectModel(Token.name)
    private tokenModel: Model<TokenDocument>,
    @InjectModel(TokenTransaction.name)
    private tokenTransactionModel: Model<TokenTransactionDocument>,
    // Optional so specs that hand-build this service keep working.
    @Optional()
    private readonly verificationNotifier?: VendorVerificationNotifier,
  ) {}

  // The legacy non-sparse unique index migration that used to live here as
  // onModuleInit now lives in scripts/fix-sparse-indexes.ts, runnable from the
  // Actions tab ("Run maintenance script" -> fix:sparse-indexes). It ran on
  // every boot and could never converge — dropIndex removed the index that
  // ensureIndexes then recreated under the same auto-generated name — so each
  // restart opened a window with no uniqueness enforcement at all.

  async createWarehouse(
    dto: CreateWarehouseDto,
    business: string,
  ): Promise<Warehouse> {
    const session = await this.connection.startSession();
    session.startTransaction();

    try {
      const businessId = new Types.ObjectId(business);
      const existingWithName = await this.warehouseModel
        .findOne({ business: businessId, name: dto.name })
        .session(session);

      if (existingWithName) {
        throw new BadRequestException(
          'Warehouse name must be unique for this business.',
        );
      }

      const existingCount = await this.warehouseModel
        .countDocuments({ business: businessId })
        .session(session);

      // ✅ Create new warehouse
      const warehouse = new this.warehouseModel({
        ...dto,
        ...(existingCount > 0 && { status: 'active' }),
        business: businessId,
      });

      await warehouse.save({ session });

      await session.commitTransaction();
      session.endSession();

      return warehouse.toJSON();
    } catch (error) {
      await session.abortTransaction();
      session.endSession();
      throw error;
    }
  }

  async findAllWarehouse(
    business: string,
    query?: { page?: number; size?: number },
  ) {
    const { page = 1, size = 10 } = query || {};
    const { take, skip } = await Utils.getPagination(page, size);
    const filter = { business: new Types.ObjectId(business) };

    const [warehouses, totalCount] = await Promise.all([
      this.warehouseModel
        .find(filter)
        .skip(skip)
        .limit(take)
        .populate('business', 'name email')
        .lean()
        .exec(),
      this.warehouseModel.countDocuments(filter),
    ]);

    // Return paginated result
    return Utils.getPagingData(
      { count: totalCount, rows: warehouses },
      page,
      size,
    );
  }

  async findOneWarehouse(id: string): Promise<Warehouse> {
    const warehouse = await this.warehouseModel
      .findById(id)
      .populate('business', 'name email')
      .exec();

    if (!warehouse) {
      throw new NotFoundException(`Warehouse with ID ${id} not found`);
    }

    return warehouse;
  }
  async activateWarehouse(id: string, business: string): Promise<Warehouse> {
    const session = await this.connection.startSession();
    session.startTransaction();

    try {
      const businessId = new Types.ObjectId(business);
      const warehouseId = new Types.ObjectId(id);

      const warehouse = await this.warehouseModel
        .findOne({ _id: warehouseId, business: businessId })
        .session(session);

      if (!warehouse) {
        throw new NotFoundException('Warehouse not found for this business.');
      }

      // Deactivate all others
      await this.warehouseModel.updateMany(
        { business: businessId, _id: { $ne: warehouseId } },
        { $set: { status: 'inactive' } },
        { session },
      );

      // Activate this one
      warehouse.status = 'active';
      await warehouse.save({ session });

      await session.commitTransaction();
      session.endSession();

      return warehouse.toJSON();
    } catch (error) {
      await session.abortTransaction();
      session.endSession();
      throw error;
    }
  }

  async updateWarehouse(
    id: string,
    dto: CreateWarehouseDto,
  ): Promise<Warehouse> {
    const warehouse = await this.warehouseModel
      .findByIdAndUpdate(id, dto, { new: true })
      .exec();

    if (!warehouse) {
      throw new NotFoundException(`Warehouse with ID ${id} not found`);
    }

    return warehouse;
  }

  async deleteWarehouse(id: string): Promise<{ message: string }> {
    const result = await this.warehouseModel.findByIdAndDelete(id).exec();
    if (!result) {
      throw new NotFoundException(`Warehouse with ID ${id} not found`);
    }
    return { message: 'Warehouse deleted successfully' };
  }
  async findAllBusinesses(
    page: number = 1,
    size: number = 10,
    status?: string,
    search?: string,
    sort?: string,
    order?: string,
    startDate?: string,
    endDate?: string,
    offering?: string,
  ) {
    const skip = (page - 1) * size;
    const limit = size;
    const [sells] = normalizeOfferings([offering]);

    const result = await this.businessModel.aggregate([
      // Narrow before the lookups below, so a filtered page does not join
      // products and orders for businesses it is about to discard.
      ...BusinessService.vendorStatusStage(status),
      ...(sells ? [{ $match: { offerings: sells } }] : []),
      ...BusinessService.vendorOnboardedStage(startDate, endDate),
      // -------------------- Vendor info --------------------
      {
        $lookup: {
          from: 'users',
          let: { vendorId: '$created_by.id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$_id', '$$vendorId'] } } },
            { $project: { _id: 1, full_name: 1, email: 1 } },
          ],
          as: 'vendor',
        },
      },
      { $unwind: { path: '$vendor', preserveNullAndEmptyArrays: true } },

      // -------------------- Search --------------------
      // Placed after the vendor lookup so it can match the vendor's own name
      // and email — the table falls back to those when a business carries
      // neither — but before the product and order joins, so discarded rows are
      // never joined.
      ...BusinessService.vendorSearchStage(search),

      // -------------------- Products --------------------
      {
        $lookup: {
          from: 'products',
          localField: '_id',
          foreignField: 'business',
          as: 'products',
        },
      },

      // -------------------- Orders --------------------
      {
        $lookup: {
          from: 'orders',
          let: { businessId: '$_id' },
          pipeline: [
            {
              $match: {
                status: 'completed',
                $expr: {
                  $gt: [
                    {
                      $size: {
                        $filter: {
                          input: '$items',
                          as: 'it',
                          cond: { $eq: ['$$it.business', '$$businessId'] },
                        },
                      },
                    },
                    0,
                  ],
                },
              },
            },
          ],
          as: 'orders',
        },
      },

      // -------------------- Calculated fields --------------------
      {
        $addFields: {
          total_products: { $size: '$products' },
          total_orders: { $size: '$orders' },
          total_revenue: { $sum: '$orders.total' },
        },
      },

      // -------------------- Remove raw arrays --------------------
      {
        $project: {
          products: 0,
          orders: 0,
        },
      },

      // -------------------- Sort --------------------
      // After $addFields, so the computed columns (revenue, products, orders)
      // are sortable, and before $facet so the sort applies to the whole
      // result rather than to one page of it.
      ...BusinessService.vendorSortStage(sort, order),

      // -------------------- Pagination --------------------
      {
        $facet: {
          metadata: [{ $count: 'total' }],
          data: [{ $skip: skip }, { $limit: limit }],
        },
      },
    ]);

    const count = result[0]?.metadata[0]?.total || 0;
    const rows = result[0]?.data || [];

    // getPagingData is async — spreading it unawaited yields a Promise's own
    // (zero) enumerable properties, silently dropping total_items/data/… from
    // the response.
    const [paging, summary] = await Promise.all([
      Utils.getPagingData({ count, rows }, page, size),
      // Whole-collection figures for the page's stat cards, so they do not
      // change as the reader pages through the table or filters it.
      this.getVendorSummary(),
    ]);

    return { ...paging, summary };
  }

  /**
   * Date-onboarded range, matched on `createdAt` — the "Date onboarded" column.
   *
   * An invalid date is ignored rather than turned into a match on Invalid Date,
   * which would silently return nothing.
   */
  private static vendorOnboardedStage(
    startDate?: string,
    endDate?: string,
  ): PipelineStage[] {
    const range: Record<string, Date> = {};

    const parse = (value?: string): Date | undefined => {
      if (!value?.trim()) return undefined;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? undefined : date;
    };

    const from = parse(startDate);
    const to = parse(endDate);
    if (from) range.$gte = from;
    if (to) range.$lte = to;

    return Object.keys(range).length ? [{ $match: { createdAt: range } }] : [];
  }

  /** Table column -> the field the pipeline can actually sort on. */
  private static readonly VENDOR_SORT_FIELDS: Record<string, string> = {
    revenue: 'total_revenue',
    products: 'total_products',
    orders: 'total_orders',
    date: 'createdAt',
    name: 'business_name',
  };

  /**
   * Sort stage for the vendors table.
   *
   * Defaults to oldest-first by `createdAt`. That is the order the collection
   * happened to return before this stage existed, so adding an explicit sort
   * does not silently reshuffle the page — but it is now guaranteed rather than
   * incidental, which also makes pagination stable.
   */
  private static vendorSortStage(sort?: string, order?: string): PipelineStage[] {
    const field =
      BusinessService.VENDOR_SORT_FIELDS[sort?.trim().toLowerCase() ?? ''] ??
      'createdAt';
    const direction = order?.trim().toLowerCase() === 'desc' ? -1 : 1;

    // `_id` breaks ties: without it, documents with equal revenue can be
    // returned in a different order per page, so one could appear twice while
    // another never shows.
    return [{ $sort: { [field]: direction, _id: 1 } }];
  }

  /**
   * Case-insensitive search across everything the vendors table displays as
   * identity: the business name and email, and the owning vendor's name and
   * email.
   *
   * Returns an empty array (no stage) for a blank term, so the caller can
   * spread it unconditionally.
   */
  private static vendorSearchStage(search?: string): PipelineStage[] {
    const term = search?.trim();
    if (!term) return [];

    // Escaped: a vendor searching for "a+b" or "c.o" must not have those read
    // as regex syntax.
    const rx = {
      $regex: term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      $options: 'i',
    };

    return [
      {
        $match: {
          $or: [
            { business_name: rx },
            { business_email: rx },
            { 'vendor.full_name': rx },
            { 'vendor.email': rx },
          ],
        },
      },
    ];
  }

  /**
   * Translate the admin console's status filter into a Mongo match.
   *
   * The console offers three buckets — Active / Awaiting verification /
   * Inactive — while the collection stores five statuses, so the buckets map to
   * sets rather than values. A raw status ('verified', 'in-review', …) is also
   * accepted so the endpoint stays usable directly.
   *
   * Returns undefined for an empty or unrecognised filter, which means "all".
   */
  private static vendorStatusStage(status?: string): PipelineStage[] {
    const raw = status?.trim().toLowerCase();
    if (!raw) return [];

    const match = (value: Record<string, unknown>): PipelineStage[] => [
      { $match: { status: value } },
    ];

    if (raw === 'active') {
      return match({ $in: BusinessService.ACTIVE_VENDOR_STATUSES });
    }
    if (raw === 'inactive') {
      return match({ $in: BusinessService.INACTIVE_VENDOR_STATUSES });
    }
    // The console labels this bucket "Awaiting verification" and sends
    // 'pending'. Expressed as an exclusion rather than a list, so a status
    // added later lands here instead of vanishing from every bucket.
    if (raw === 'pending' || raw === 'awaiting') {
      return match({
        $nin: [
          ...BusinessService.ACTIVE_VENDOR_STATUSES,
          ...BusinessService.INACTIVE_VENDOR_STATUSES,
        ],
      });
    }

    const known = Object.values(BusinessStatus) as string[];
    return known.includes(raw) ? [{ $match: { status: raw } }] : [];
  }

  /** How far back the vendor stat cards' percentage badges compare. */
  private static readonly VENDOR_TREND_DAYS = 30;

  /**
   * Status buckets, matching what the vendors TABLE renders — see
   * `getVendorStatus` in the admin app. The cards would otherwise contradict
   * the rows directly beneath them.
   *
   * Deliberately NOT `is_active`: that field defaults to true and nothing ever
   * sets it false, so it reports every vendor as active including the ones the
   * table shows as Inactive.
   */
  private static readonly ACTIVE_VENDOR_STATUSES = [
    BusinessStatus.APPROVED,
    BusinessStatus.VERIFIED,
    'active',
  ];

  private static readonly INACTIVE_VENDOR_STATUSES = [
    BusinessStatus.REJECTED,
    // Not in the enum, but the admin app maps them and a deployment may hold
    // them from an earlier schema.
    'suspended',
    'disabled',
    'inactive',
  ];

  /**
   * Totals and 30-day movement for the vendors page's three stat cards.
   *
   * CAVEAT on the active/inactive movement: a Business carries no record of
   * *when* its status changed, so those two compare documents currently in the
   * bucket whose `updatedAt` falls in the window. `total_vendors` is by
   * `createdAt` and has no such caveat.
   */
  private async getVendorSummary() {
    const days = BusinessService.VENDOR_TREND_DAYS;
    const now = Date.now();
    const current = { $gte: new Date(now - days * 86_400_000) };
    const previous = {
      $gte: new Date(now - 2 * days * 86_400_000),
      $lt: new Date(now - days * 86_400_000),
    };

    const active = { $in: BusinessService.ACTIVE_VENDOR_STATUSES };
    const inactive = { $in: BusinessService.INACTIVE_VENDOR_STATUSES };
    const tally = (match: Record<string, unknown>) => [
      { $match: match },
      { $count: 'n' },
    ];

    const [rows] = await this.businessModel.aggregate<
      Record<string, { n: number }[]>
    >([
      {
        $facet: {
          total: tally({}),
          active: tally({ status: active }),
          inactive: tally({ status: inactive }),
          totalCurrent: tally({ createdAt: current }),
          totalPrevious: tally({ createdAt: previous }),
          activeCurrent: tally({ status: active, updatedAt: current }),
          activePrevious: tally({ status: active, updatedAt: previous }),
          inactiveCurrent: tally({ status: inactive, updatedAt: current }),
          inactivePrevious: tally({ status: inactive, updatedAt: previous }),
        },
      },
    ]);

    const read = (key: string): number => rows?.[key]?.[0]?.n ?? 0;
    const total = read('total');
    const activeCount = read('active');
    const inactiveCount = read('inactive');

    return {
      total_vendors: total,
      active_vendors: activeCount,
      inactive_vendors: inactiveCount,
      // Everything that is neither: pending and in-review. Exposed so the three
      // cards visibly account for the whole population rather than appearing to
      // lose vendors.
      awaiting_vendors: total - activeCount - inactiveCount,
      changes: {
        period_days: days,
        total_vendors: percentageChange(
          read('totalCurrent'),
          read('totalPrevious'),
        ),
        active_vendors: percentageChange(
          read('activeCurrent'),
          read('activePrevious'),
        ),
        inactive_vendors: percentageChange(
          read('inactiveCurrent'),
          read('inactivePrevious'),
        ),
      },
    };
  }

  /**
   * Bulk fetch businesses by their IDs in a single query.
   * Used by the recommendation pipeline to avoid N+1 individual lookups.
   */
  async findBusinessesByIds(ids: string[]): Promise<any[]> {
    if (!ids.length) return [];
    const objectIds = ids
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    if (!objectIds.length) return [];

    return this.businessModel
      .find({ _id: { $in: objectIds } })
      .lean()
      .exec();
  }

  /**
   * Orderings the public vendor list offers.
   *
   * Every one ends in `_id` so the order is total: without a unique final key
   * two vendors that tie on everything else can swap places between page 1
   * and page 2, which shows one twice and hides the other.
   *
   * `active` is the default and leads on sales rather than on `is_featured`.
   * The featured flag exists, and putting it first would make the default
   * order quietly editorial — if featured placement is ever wanted it should
   * be labelled on the card, not hidden in the sort.
   */
  private static readonly PUBLIC_VENDOR_SORTS: Record<
    PublicVendorSort,
    Record<string, 1 | -1>
  > = {
    active: { total_items_sold: -1, createdAt: -1, _id: -1 },
    newest: { createdAt: -1, _id: -1 },
    name: { business_name: 1, _id: 1 },
  };

  /**
   * Public storefront: list active vendors with basic profile info.
   * Used by the customer shop for vendor carousels and listing pages.
   *
   * This had no sort at all, which was two problems wearing one coat.
   *
   * The visible one: Mongo's natural order put the earliest-registered
   * vendors first, so they collected the attention on every vendor list in
   * the shop, permanently, and nothing a newer vendor did could change it.
   *
   * The quieter one: an unsorted find() with skip/limit has no defined order
   * between calls, so paging could show the same vendor twice and never show
   * another at all. Any sort fixes that only if it is total, which is why
   * every option below ends in `_id`.
   */
  async getPublicVendors(
    page = 1,
    limit = 20,
    search?: string,
    bespokeOnly = false,
    sort: PublicVendorSort = 'active',
  ) {
    const skip = (page - 1) * limit;
    const filter: any = {
      status: { $in: [BusinessStatus.APPROVED, BusinessStatus.VERIFIED] },
    };

    // The bespoke flow asks for this: a quote request sent to a shop that does
    // not sew is a wasted slot for the customer, who may only pick a handful.
    // `$ne: false` rather than `true` so a business saved before the field
    // existed still counts as available.
    if (bespokeOnly) filter.accepts_bespoke = { $ne: false };

    // When a search term is provided, return vendors that either match by their
    // own fields (name / description / category) OR that sell products matching
    // the term — so the Vendors Results reflect the same search as the items.
    const term = search?.trim();
    if (term) {
      const rx = { $regex: term, $options: 'i' };
      const productBusinessIds =
        await this.productService.findBusinessIdsBySearch(term);
      filter.$or = [
        { business_name: rx },
        { description: rx },
        { business_category: rx },
        ...(productBusinessIds.length
          ? [{ _id: { $in: productBusinessIds } }]
          : []),
      ];
    }

    const [vendors, total] = await Promise.all([
      this.businessModel
        .find(filter)
        .sort(BusinessService.PUBLIC_VENDOR_SORTS[sort])
        .select(
          'business_name slug business_logo_url business_logo_svg_url cover_image_url ' +
          'theme_color description business_category business_address city state country ' +
          // website omitted here for the same reason it is omitted from the
          // public detail projection below: it is a competing checkout.
          'social_links total_items_sold ' +
          'success_rate is_featured year_founded accepts_external_fabric ' +
          'accepts_bespoke offerings createdAt'
        )
        .skip(skip)
        .limit(limit)
        .lean(),
      this.businessModel.countDocuments(filter),
    ]);

    // Flag vendors that currently have live deals, so storefront/vendor cards
    // can show a discount indicator.
    const discountedIds = new Set(
      await this.productService.findBusinessIdsWithActiveDiscounts(
        vendors.map((v: any) => v._id),
      ),
    );
    // Active-product count per vendor, so the storefront can hide empty shops.
    const productCounts = await this.productService.countActiveByBusinessIds(
      vendors.map((v: any) => v._id),
    );
    // Computed vendor rating (mean of product ratings) — the Business schema has
    // no own rating field, so vendor cards would otherwise show 0.
    const ratings = await this.productService.getRatingsByBusinessIds(
      vendors.map((v: any) => v._id),
    );
    const data = vendors.map((v: any) => ({
      ...v,
      has_active_discount: discountedIds.has(String(v._id)),
      total_products: productCounts[String(v._id)] ?? 0,
      average_rating: ratings[String(v._id)]?.average ?? 0,
      total_ratings: ratings[String(v._id)]?.count ?? 0,
    }));

    return { data, total, page, pages: Math.ceil(total / limit) };
  }

  /**
   * Public storefront: get a single vendor's profile with product count.
   * Excludes revenue, internal fields, and vendor user details.
   */
  async getPublicProfile(idOrSlug: string) {
    // Either the store id (old /vendor/<id> links) or its shop address, current
    // or previous (/s/<slug>). Slugs are never 24-hex, so the two can't clash.
    const key = String(idOrSlug ?? '').trim();
    const byId = /^[0-9a-fA-F]{24}$/.test(key);
    const slug = normalizeSlug(key);
    if (!byId && !slug) {
      throw new NotFoundException('Business not found');
    }

    const result = await this.businessModel.aggregate([
      {
        $match: {
          ...(byId
            ? { _id: new Types.ObjectId(key) }
            : slugOwnerFilter(slug)),
          status: { $in: [BusinessStatus.APPROVED, BusinessStatus.VERIFIED] },
        },
      },

      // Count active products
      {
        $lookup: {
          from: 'products',
          let: { businessId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$business', '$$businessId'] },
                status: 'active',
              },
            },
            { $count: 'count' },
          ],
          as: 'productCount',
        },
      },

      // Product ratings (for the computed vendor rating)
      {
        $lookup: {
          from: 'products',
          let: { businessId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$business', '$$businessId'] },
                status: 'active',
              },
            },
            { $project: { ratings: 1, average_rating: 1 } },
          ],
          as: 'ratingProducts',
        },
      },

      // Computed fields
      {
        $addFields: {
          total_products: {
            $ifNull: [{ $arrayElemAt: ['$productCount.count', 0] }, 0],
          },
          followers_count: { $size: { $ifNull: ['$followers', []] } },
          // Vendor rating aggregated from product ratings (the Business schema
          // has no own rating field — this is the source of truth).
          total_number_of_ratings: {
            $sum: {
              $map: {
                input: '$ratingProducts',
                as: 'p',
                in: { $size: { $ifNull: ['$$p.ratings', []] } },
              },
            },
          },
          // True vendor rating = mean of ALL individual ratings (sum of rating
          // values / number of ratings). Averaging product `average_rating`
          // wrongly counted unrated products (average 0), dragging e.g. a lone
          // 5.0 among 12 products down to ~0.4.
          cumulative_rating: {
            $let: {
              vars: {
                rsum: {
                  $sum: {
                    $map: {
                      input: '$ratingProducts',
                      as: 'p',
                      in: { $sum: '$$p.ratings.value' },
                    },
                  },
                },
                rcnt: {
                  $sum: {
                    $map: {
                      input: '$ratingProducts',
                      as: 'p',
                      in: { $size: { $ifNull: ['$$p.ratings', []] } },
                    },
                  },
                },
              },
              in: {
                $cond: [
                  { $gt: ['$$rcnt', 0] },
                  { $round: [{ $divide: ['$$rsum', '$$rcnt'] }, 1] },
                  0,
                ],
              },
            },
          },
        },
      },

      // Public projection — include storefront fields, exclude sensitive data
      {
        $project: {
          business_name: 1,
          // The current address. A visit by an old one gets this back and the
          // shop moves the browser to it.
          slug: 1,
          business_logo_url: 1,
          business_logo_svg_url: 1,
          cover_image_url: 1,
          theme_color: 1,
          description: 1,
          business_category: 1,
          business_address: 1,
          city: 1,
          state: 1,
          country: 1,
          // website is deliberately absent. A vendor's own site is a competing
          // checkout carrying the same garments at no commission, and linking
          // it from our storefront puts the exit one click from the buy
          // button. Social handles stay: a handle is identity, and a customer
          // can find the brand on Instagram with or without our help - a
          // direct path to another till is a different thing.
          social_links: 1,
          cumulative_rating: 1,
          total_number_of_ratings: 1,
          // Alias under the names the storefront reads, so the vendor rating
          // score actually renders (the shop uses average_rating/total_ratings).
          average_rating: '$cumulative_rating',
          total_ratings: '$total_number_of_ratings',
          total_products: 1,
          total_items_sold: 1,
          success_rate: 1,
          successful_deliveries: 1,
          followers_count: 1,
          is_featured: 1,
          year_founded: 1,
          accepts_external_fabric: 1,
          accepts_bespoke: 1,
          // What the store sells (offerings.ts), for the labels under its name.
          offerings: 1,
          createdAt: 1,
          // The platform's verification tier, the same rule as the bespoke
          // vendor picker's badge (suggested-vendors.service). Stores approved
          // without it (manual fallback) are listed but not badged.
          verified: { $eq: ['$status', BusinessStatus.VERIFIED] },
          // Exclude: created_by, revenue, orders, earnings, payout data,
          // team_members, order_settings, etc.
        },
      },
    ]);

    if (!result || result.length === 0) {
      throw new NotFoundException('Business not found');
    }

    // Storefronts show "fully booked" from this rather than letting the
    // customer discover it at checkout. Cheap: one count on an indexed field.
    const capacity = await this.getCapacity(String(result[0]._id)).catch(
      () => null,
    );

    return { ...result[0], at_capacity: capacity?.at_capacity ?? false };
  }

  /**
   * A vendor's live capacity position. Reads the orders collection through the
   * shared connection rather than injecting OrderModel, which would close a
   * module cycle (orders already depends on business).
   */
  async getCapacity(businessId: string) {
    if (!Types.ObjectId.isValid(businessId)) {
      throw new NotFoundException('Business not found');
    }
    const business = await this.businessModel
      .findById(businessId)
      .select('max_open_orders')
      .lean();
    if (!business) throw new NotFoundException('Business not found');

    const limit = (business as any).max_open_orders ?? 0;
    const openOrders = await this.connection
      .collection('orders')
      .countDocuments({
        'items.business': new Types.ObjectId(businessId),
        payment_status: 'paid',
        status: { $in: CAPACITY_OCCUPYING_STATUSES },
      });

    return {
      max_open_orders: limit,
      open_orders: openOrders,
      // 0 means the vendor set no cap, so they are never "full".
      at_capacity: limit > 0 && openOrders >= limit,
      remaining: limit > 0 ? Math.max(0, limit - openOrders) : null,
    };
  }

  async findBusinessById(businessId: string) {
    const result = await this.businessModel.aggregate([
      { $match: { _id: new Types.ObjectId(businessId) } },

      {
        $lookup: {
          from: 'users',
          let: { vendorId: '$created_by.id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$_id', '$$vendorId'] } } },
            // phone_number too: the console shows the owner's phone as
            // "Admin phone number", which had nothing to read without it.
            { $project: { _id: 1, full_name: 1, email: 1, phone_number: 1 } },
          ],
          as: 'vendor',
        },
      },
      { $unwind: { path: '$vendor', preserveNullAndEmptyArrays: true } },

      // 2️⃣ All products for this business
      {
        $lookup: {
          from: 'products',
          localField: '_id',
          foreignField: 'business',
          as: 'products',
        },
      },

      // 3️⃣ Orders that contain this business AND are completed
      {
        $lookup: {
          from: 'orders',
          let: { businessId: '$_id' },
          pipeline: [
            {
              $match: {
                status: 'completed',
                $expr: {
                  $gt: [
                    {
                      $size: {
                        $filter: {
                          input: '$items',
                          as: 'it',
                          cond: { $eq: ['$$it.business', '$$businessId'] },
                        },
                      },
                    },
                    0,
                  ],
                },
              },
            },
          ],
          as: 'orders',
        },
      },

      // 4️⃣ Calculated fields
      // Warehouses — the console shows a count beside its "View warehouses"
      // link, which previously had no source at all.
      {
        $lookup: {
          from: 'warehouses',
          let: { businessId: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$business', '$$businessId'] } } },
            { $count: 'count' },
          ],
          as: 'warehouseCount',
        },
      },

      {
        $addFields: {
          total_products: { $size: '$products' },
          total_orders: { $size: '$orders' },
          total_revenue: { $sum: '$orders.total' },
          total_warehouses: {
            $ifNull: [{ $arrayElemAt: ['$warehouseCount.count', 0] }, 0],
          },
          // Tailored throughput the vendor has actually achieved: paid,
          // non-cancelled bespoke/custom orders over the last 30 days,
          // averaged per day. Rounded to one decimal — most vendors sit
          // below one a day and an integer would read as zero.
          custom_orders_per_day: {
            $let: {
              vars: {
                recentCustom: {
                  $size: {
                    $filter: {
                      input: '$orders',
                      as: 'o',
                      cond: {
                        $and: [
                          { $eq: ['$$o.type', 'bespoke'] },
                          { $eq: ['$$o.payment_status', 'paid'] },
                          { $ne: ['$$o.status', 'cancelled'] },
                          {
                            $gte: [
                              '$$o.createdAt',
                              {
                                $dateSubtract: {
                                  startDate: '$$NOW',
                                  unit: 'day',
                                  amount: 30,
                                },
                              },
                            ],
                          },
                        ],
                      },
                    },
                  },
                },
              },
              in: {
                $round: [{ $divide: ['$$recentCustom', 30] }, 1],
              },
            },
          },
        },
      },

      // 5️⃣ Remove raw arrays
      {
        $project: {
          products: 0,
          orders: 0,
          warehouseCount: 0,
        },
      },
    ]);

    if (!result || result.length === 0) {
      throw new NotFoundException('Business not found');
    }

    return result[0]; // single business
  }

  /**
   * `owner` is the signed-in owner saving it: their email and phone stand in
   * when the store has none yet. Shipbubble checks the address with a contact
   * email, and a new store saves its email in the same form as its address,
   * so the store's own email may not be there yet.
   */
  async updateBusinessAddress(
    business: Business,
    dto: CreateBusinessAddressDto,
    owner?: { email?: string; phone_number?: string },
  ) {
    // Vendor warehouse addresses must be in Nigeria (Shipbubble coverage)
    const country = (dto.country || '').trim().toLowerCase();
    if (country && country !== 'nigeria' && country !== 'ng') {
      throw new BadRequestException(
        'Vendor warehouse addresses are currently limited to Nigeria. Please provide a Nigerian address.',
      );
    }

    try {
      const validateAddress = await this.logisticService.validateAddress({
        ...dto,
        // A person's full name: the owner's, else one made from the store name.
        name: shipbubbleContactName(
          (business as any).created_by?.name,
          business.business_name,
        ),
        ...addressContact(business, owner),
      });
      return this.businessModel.findByIdAndUpdate(
        business.id,
        {
          ...dto,
          business_address: validateAddress.formatted_address,
          address_code: validateAddress.address_code,
          validated_address: validateAddress.formatted_address,
          address_completed: true,
        },
        { new: true },
      );
    } catch (err) {
      // Keep the courier's own status (a 4xx is the address, not us); an
      // HttpException carries it in getStatus(), not response.status.
      const status =
        typeof err?.getStatus === 'function'
          ? err.getStatus()
          : err?.response?.status || 500;
      throw new HttpException(
        err.message || err?.response?.data || 'Unable to update address',
        status,
      );
    }
  }

  async updateBusinessProfile(businessId: string, dto: any) {
    const set: Record<string, unknown> = { ...dto };
    // The payout bank is where split payments send the store's share, so it
    // only changes through Settings > Payout, which checks the account and
    // moves the store's subaccounts with it. A profile edit carrying the same
    // values (the admin drawer sends them back) is fine; a different one is not.
    const payoutKeys = PAYOUT_FIELDS.filter((k) => dto?.[k] !== undefined);
    if (payoutKeys.length) {
      const current: any = await this.businessModel
        .findById(businessId)
        .select(PAYOUT_FIELDS.join(' '))
        .lean();
      if (!current) throw new NotFoundException('Business not found');
      const changed = payoutKeys.filter(
        (k) => String(dto[k] ?? '').trim() !== String(current[k] ?? '').trim(),
      );
      if (changed.length) {
        throw new BadRequestException(
          "Bank details can only be changed in the store's Settings > Payout, so the account is checked before payments go to it.",
        );
      }
      for (const k of payoutKeys) delete set[k];
    }
    // What the store sells and the bespoke switch move together
    // (offerings.ts), so read the current pair when either is sent.
    if (dto?.offerings !== undefined || typeof dto?.accepts_bespoke === 'boolean') {
      const current = await this.businessModel
        .findById(businessId)
        .select('offerings offerings_answered_at accepts_bespoke')
        .lean();
      if (!current) throw new NotFoundException('Business not found');
      delete set.offerings;
      delete set.accepts_bespoke;
      Object.assign(set, offeringsUpdate(current as any, dto));
    }
    const business = await this.businessModel.findByIdAndUpdate(
      businessId,
      { $set: set },
      { new: true },
    );
    if (!business) throw new NotFoundException('Business not found');
    return business;
  }

  /**
   * The dashboard's "Get your store ready" card: what the store sells and
   * which first steps are done, worked out from the real records each time.
   */
  async getSetupSteps(businessId: string) {
    const business = await this.businessModel
      .findById(businessId)
      .select(
        'offerings offerings_answered_at setup_dismissed_at business_logo_url ' +
          'description payout_account_number transfer_recipient_code stripe_connect_id',
      )
      .lean();
    if (!business) throw new NotFoundException('Business not found');
    const id = new Types.ObjectId(String(businessId));

    const counts = await this.connection
      .collection('products')
      .aggregate([
        { $match: { business: { $in: [id, String(id)] }, deleted_at: null } },
        {
          $group: {
            _id: {
              $switch: {
                branches: [
                  { case: { $eq: ['$kind', 'fabric'] }, then: 'fabric' },
                  { case: { $eq: ['$kind', 'accessory'] }, then: 'accessory' },
                  {
                    case: { $eq: ['$clothing.type', 'customize'] },
                    then: 'made_to_measure',
                  },
                ],
                default: 'ready_to_wear',
              },
            },
            n: { $sum: 1 },
          },
        },
      ])
      .toArray();
    const listings = { made_to_measure: 0, ready_to_wear: 0, fabric: 0, accessory: 0 };
    for (const c of counts) (listings as any)[c._id] = c.n;

    const b: any = business;
    const offerings = normalizeOfferings(b.offerings);
    const steps = setupSteps({
      offerings,
      hasLogo: !!b.business_logo_url,
      hasDescription: !!String(b.description ?? '').trim(),
      hasPayout: !!(b.payout_account_number || b.transfer_recipient_code || b.stripe_connect_id),
      listings,
    });
    return {
      offerings,
      offerings_answered: !!b.offerings_answered_at,
      dismissed: !!b.setup_dismissed_at,
      steps,
      done: steps.every((st) => st.done),
    };
  }

  /** Hide the first-steps card for good. */
  async dismissSetupSteps(businessId: string) {
    await this.businessModel.updateOne(
      { _id: businessId },
      { $set: { setup_dismissed_at: new Date() } },
    );
    return { dismissed: true };
  }

  /**
   * The store's shop address. A store made before addresses existed gets one
   * here on first look, so the vendor never sees an empty field.
   */
  async getStoreAddress(businessId: string) {
    const business = await this.businessModel
      .findById(businessId)
      .select('business_name slug previous_slugs')
      .lean();
    if (!business) throw new NotFoundException('Business not found');
    const slug = await ensureStoreSlug(this.businessModel.collection, business);
    return { slug, previous_slugs: business.previous_slugs ?? [] };
  }

  /** Whether this store could take an address, and a free one if not. */
  async checkStoreSlug(businessId: string, raw: unknown) {
    const slug = normalizeSlug(raw);
    const problem = slugProblem(slug);
    if (problem) return { slug, available: false, reason: problem };

    const owner = await this.businessModel
      .findOne(slugOwnerFilter(slug))
      .select('_id')
      .lean();
    if (!owner || String(owner._id) === String(businessId)) {
      return { slug, available: true, reason: null };
    }
    const suggestion = await freeSlugFor(slug, async (s) =>
      !!(await this.businessModel.exists(slugOwnerFilter(s))),
    );
    return {
      slug,
      available: false,
      reason: 'Another store has that address.',
      suggestion,
    };
  }

  /**
   * Change the store's address. The old one keeps redirecting (up to
   * PREVIOUS_SLUGS_KEPT of them), so links the vendor already shared work.
   */
  async updateStoreSlug(businessId: string, raw: unknown) {
    const slug = normalizeSlug(raw);
    const problem = slugProblem(slug);
    if (problem) throw new BadRequestException(problem);

    const business = await this.businessModel
      .findById(businessId)
      .select('slug previous_slugs')
      .lean();
    if (!business) throw new NotFoundException('Business not found');
    if (business.slug === slug) {
      return { slug, previous_slugs: business.previous_slugs ?? [] };
    }

    const owner = await this.businessModel
      .findOne(slugOwnerFilter(slug))
      .select('_id')
      .lean();
    if (owner && String(owner._id) !== String(businessId)) {
      throw new ConflictException('Another store has that address.');
    }

    // Going back to an old address takes it off the old list.
    const previous_slugs = [
      ...(business.slug ? [business.slug] : []),
      ...(business.previous_slugs ?? []),
    ]
      .filter((s, i, all) => s && s !== slug && all.indexOf(s) === i)
      .slice(0, PREVIOUS_SLUGS_KEPT);

    try {
      await this.businessModel.updateOne(
        { _id: business._id },
        { $set: { slug, previous_slugs } },
      );
    } catch (err: any) {
      if (err?.code === 11000) {
        throw new ConflictException('Another store has that address.');
      }
      throw err;
    }
    return { slug, previous_slugs };
  }

  /**
   * A vendor's top-selling products, aggregated from order items (products
   * carry no sold counter, so sales rank has to come from orders). Revenue
   * statuses only — cancelled/rejected orders don't count as sales.
   */
  async getBusinessTopProducts(businessId: string, limit = 10, days?: number) {
    const bid = new Types.ObjectId(businessId);
    const capped = Math.min(Math.max(Number(limit) || 10, 1), 50);
    // Optional window on when the order was placed; absent or 0 = all time.
    const window = Math.min(Math.max(Math.floor(Number(days) || 0), 0), 3650);
    const since = window ? new Date(Date.now() - window * 86_400_000) : null;
    const REVENUE_STATUSES = [
      'in_review',
      'processing',
      'in_transit',
      'completed',
    ];

    const rows = await this.orderModel.aggregate([
      {
        $match: {
          status: { $in: REVENUE_STATUSES },
          ...(since ? { createdAt: { $gte: since } } : {}),
        },
      },
      { $unwind: '$items' },
      { $match: { 'items.business': bid, 'items.product': { $ne: null } } },
      {
        $group: {
          _id: '$items.product',
          // Units live inside the selection arrays; each is summed on its own
          // ($sum over array-valued expressions yields 0). An item whose
          // selections carry no quantities (bespoke, claims) counts as 1 unit.
          units_sold: {
            $sum: {
              $max: [
                {
                  $add: [
                    { $sum: '$items.color_variant_selections.quantity' },
                    { $sum: '$items.fabric_selections.quantity' },
                    { $sum: '$items.accessory_selections.quantity' },
                  ],
                },
                1,
              ],
            },
          },
          revenue: { $sum: { $ifNull: ['$items.total_price', 0] } },
          orders: { $sum: 1 },
        },
      },
      { $sort: { revenue: -1 } },
      { $limit: capped },
      {
        $lookup: {
          from: 'products',
          localField: '_id',
          foreignField: '_id',
          as: 'p',
        },
      },
      { $unwind: { path: '$p', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          units_sold: 1,
          revenue: 1,
          orders: 1,
          kind: '$p.kind',
          status: '$p.status',
          base_price: '$p.base_price',
          discounted_price: '$p.discounted_price',
          name: {
            $ifNull: [
              '$p.clothing.name',
              {
                $ifNull: [
                  '$p.fabric.name',
                  { $ifNull: ['$p.accessory.name', '$p.name'] },
                ],
              },
            ],
          },
          image: {
            $ifNull: [
              { $arrayElemAt: ['$p.clothing.images.url', 0] },
              {
                $ifNull: [
                  { $arrayElemAt: ['$p.fabric.images.url', 0] },
                  { $arrayElemAt: ['$p.accessory.images.url', 0] },
                ],
              },
            ],
          },
        },
      },
    ]);

    return { message: 'Top products', data: rows };
  }

  async updateBusinessStatus(
    businessId: string,
    // Exactly the schema's enum. It used to also list 'unverified', which
    // the schema has never accepted — so a caller could pass it, typecheck
    // cleanly, and get a ValidationError at save time.
    status: BusinessStatus,
  ) {
    const business = await this.businessModel.findById(businessId);
    if (!business) throw new NotFoundException('Business not found');

    const wasLive = ['approved', 'verified'].includes(business.status);
    business.status = status;
    await business.save();

    // Vendor signup token reward — paid once, on the first transition into an
    // approved state. Fire-and-forget: a reward hiccup must never fail the
    // approval itself.
    const isLive = ['approved', 'verified'].includes(status);
    if (isLive && !wasLive) {
      this.grantVendorSignupReward(businessId).catch((e: any) =>
        this.logger.error(
          `Vendor signup token reward failed for business ${businessId}: ${e?.message}`,
        ),
      );
    }

    return {
      message: `Business ${status} successfully`,
      data: business,
    };
  }

  /**
   * The admin's decision on a vendor awaiting review.
   *
   * Moves two fields that mean different things and must not drift: the
   * trading status the catalogue and checkout gate on, and the verification
   * state the vendor's dashboard reads. It routes the trading half through
   * updateBusinessStatus rather than writing `status` directly, so the
   * one-time signup reward still fires on the first transition into a live
   * state.
   *
   * ACTION_REQUIRED is the decision this whole state machine exists for. It
   * grants exactly one more provider attempt — each run costs real money, so
   * the allowance moves deliberately — and it REQUIRES a message, because a
   * vendor who is told "action required" with no action named is simply
   * rejected with extra steps.
   */
  async decideVerification(
    businessId: string,
    decision: 'approved' | 'action_required' | 'rejected',
    message?: string,
    manual?: {
      checks?: Record<string, boolean> | null;
      note?: string | null;
      admin_id?: string | null;
    },
  ) {
    const business = await this.businessModel.findById(businessId);
    if (!business) throw new NotFoundException('Business not found');

    const reason = (message ?? '').trim();
    if (decision !== 'approved' && !reason) {
      throw new BadRequestException(
        'Say what the vendor needs to fix — they only ever see this message.',
      );
    }

    const update: Record<string, any> = {
      verification_state: decision,
      verification_message: decision === 'approved' ? null : reason,
      verification_decided_at: new Date(),
    };

    // A manual submission is approved only once the reviewer has ticked
    // every check (qoreid/manual-verification.ts). The ticks are kept, with
    // who ticked them, whatever the decision.
    const method = (business as any).verification_method;
    if (method === 'manual') {
      const checks = { ...((business as any).verification?.manual?.checks ?? {}), ...(manual?.checks ?? {}) };
      if (decision === 'approved') {
        const missing = missingManualChecks(checks);
        if (missing.length) {
          throw new BadRequestException(
            'Tick every check before approving: ' +
              missing.map((m) => MANUAL_CHECK_LABELS[m]).join('; ') + '.',
          );
        }
      }
      update['verification.manual.checks'] = checks;
      update['verification.manual.note'] = (manual?.note ?? '').trim() || null;
      update['verification.manual.checked_by'] = manual?.admin_id ?? null;
      update['verification.manual.checked_at'] = new Date();
      // Approved by hand while QoreID is already back: the clock to finish
      // the full checks starts now.
      if (decision === 'approved') {
        const settings = await this.platformSettingsModel.findOne().lean();
        if (verificationMode(settings as any) === 'qoreid') {
          update.full_verification_due_at = fullCheckDueAt(new Date(), graceDays(settings as any));
        }
      }
    } else if (decision === 'approved') {
      update.verification_method = 'qoreid';
      update.full_verification_due_at = null;
    }

    if (decision === 'action_required') {
      // One more run, not unlimited: the allowance is what a retry costs.
      update.verification_attempts_allowed =
        (business.verification_attempts ?? 0) + 1;
    }

    await this.businessModel.updateOne({ _id: businessId }, { $set: update });

    // 'verified' rather than 'approved': the platform has now actually
    // verified this vendor's identity, which is what the badge means. Both
    // values are equally sellable, so nothing about trading changes.
    //
    // action_required goes back to PENDING — not sellable, and not sitting in
    // the review queue either, because the next move is the vendor's.
    //
    // A manual approval is APPROVED, not VERIFIED: just as sellable, but no
    // Verified badge until the identity checks pass (the webhook upgrades it).
    const tradingStatus: BusinessStatus =
      decision === 'approved'
        ? method === 'manual'
          ? BusinessStatus.APPROVED
          : BusinessStatus.VERIFIED
        : decision === 'rejected'
          ? BusinessStatus.REJECTED
          : BusinessStatus.PENDING;

    await this.updateBusinessStatus(businessId, tradingStatus);

    // Tell the owner. Before this the only sign of a decision was the
    // dashboard banner, so a vendor who did not log in never found out.
    void this.verificationNotifier?.notify(
      businessId,
      decision,
      update.verification_message,
    );

    return {
      message: `Verification ${decision.replace('_', ' ')}`,
      data: {
        verification_state: decision,
        verification_message: update.verification_message,
      },
    };
  }

  /**
   * The platform switched back to QoreID: every manually approved vendor
   * without a deadline gets one, and is told. Returns how many.
   */
  async startFullVerificationClock(): Promise<number> {
    const settings = await this.platformSettingsModel.findOne().lean();
    if (verificationMode(settings as any) !== 'qoreid') return 0;
    const due = fullCheckDueAt(new Date(), graceDays(settings as any));
    const pending = await this.businessModel
      .find({
        verification_method: 'manual',
        verification_state: 'approved',
        full_verification_due_at: null,
      })
      .select('_id')
      .lean();
    if (!pending.length) return 0;
    await this.businessModel.updateMany(
      { _id: { $in: pending.map((b: any) => b._id) } },
      { $set: { full_verification_due_at: due } },
    );
    const when = due.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    for (const b of pending) {
      void this.verificationNotifier?.notify(
        String((b as any)._id),
        'full_check_required',
        `Finish your identity checks on the Verification page by ${when}. ` +
          'You can keep selling until then; after that your products are hidden until you finish.',
      );
    }
    return pending.length;
  }

  /**
   * Once a day: a manually approved vendor past their deadline is paused
   * (listings hidden, no new orders) until they finish the checks and are
   * approved again. Orders already placed carry on.
   */
  @Cron(CronExpression.EVERY_DAY_AT_7AM, { timeZone: 'Africa/Lagos' })
  async pauseOverdueManualVendors(now = new Date()): Promise<number> {
    const overdue = await this.businessModel
      .find({
        verification_method: 'manual',
        verification_state: 'approved',
        full_verification_due_at: { $ne: null, $lte: now },
      })
      .select('_id verification_method verification_state full_verification_due_at verification_attempts verification_attempts_allowed')
      .lean();
    let paused = 0;
    for (const b of overdue as any[]) {
      if (!pastFullCheckDeadline(b, now)) continue;
      const used = Number(b.verification_attempts ?? 0);
      const claim = await this.businessModel.updateOne(
        { _id: b._id, verification_state: 'approved', verification_method: 'manual' },
        {
          $set: {
            verification_state: 'action_required',
            verification_message: DEADLINE_PASSED_MESSAGE,
            // From here they are a QoreID vendor: they come back by passing
            // the checks, not by another manual approval.
            verification_method: 'qoreid',
            // They need a run to finish; give one if none is left.
            verification_attempts_allowed: Math.max(Number(b.verification_attempts_allowed ?? 1), used + 1),
          },
        },
      );
      if (claim.modifiedCount !== 1) continue;
      await this.updateBusinessStatus(String(b._id), BusinessStatus.PENDING);
      void this.verificationNotifier?.notify(String(b._id), 'action_required', DEADLINE_PASSED_MESSAGE);
      paused++;
    }
    if (paused) this.logger.log(`Paused ${paused} vendors past their verification deadline`);
    return paused;
  }

  /**
   * Grant the admin-configured signup token reward to a newly approved
   * business. Idempotent: the wallet's `signup_reward_granted` flag is flipped
   * atomically with the credit, so approve → reject → approve pays only once.
   */
  private async grantVendorSignupReward(businessId: string) {
    const settings = await this.platformSettingsModel.findOne().lean();
    const reward = (settings as any)?.vendor_signup_token_reward ?? 0;
    if (!reward || reward <= 0) return;

    const businessObjectId = new Types.ObjectId(businessId);

    // Ensure the wallet exists (registration creates it, but old businesses
    // may predate that) — then apply the guarded, one-time credit.
    await this.tokenModel.updateOne(
      { business: businessObjectId },
      { $setOnInsert: { business: businessObjectId, tokens: 0 } },
      { upsert: true },
    );

    const granted = await this.tokenModel.findOneAndUpdate(
      { business: businessObjectId, signup_reward_granted: { $ne: true } },
      {
        $inc: { tokens: reward, lifetimeEarned: reward },
        $set: { signup_reward_granted: true },
      },
      { new: true },
    );
    if (!granted) return; // already rewarded on an earlier approval

    await this.tokenTransactionModel.create({
      token: granted._id,
      type: TokenTransactionType.EARN,
      amount: reward,
      feature: 'reward:vendor_signup',
    });
    this.logger.log(
      `Granted ${reward} signup tokens to business ${businessId} on approval`,
    );
  }
  async approveBusiness(businessId: string) {
    return this.updateBusinessStatus(businessId, BusinessStatus.APPROVED);
  }
  async verifyBusiness(businessId: string) {
    return this.updateBusinessStatus(businessId, BusinessStatus.VERIFIED);
  }
  async rejectBusiness(businessId: string) {
    return this.updateBusinessStatus(businessId, BusinessStatus.REJECTED);
  }
  async setInReview(businessId: string) {
    return this.updateBusinessStatus(businessId, BusinessStatus.IN_REVIEW);
  }
  async followBusiness(userId: string, businessId: string) {
    const session = await this.businessModel.startSession();
    session.startTransaction();

    try {
      const business = await this.businessModel
        .findById(businessId)
        .session(session);
      if (!business) throw new NotFoundException('Business not found');

      const user = await this.userModel.findById(userId).session(session);
      if (!user) throw new NotFoundException('User not found');

      if (business.followers?.includes(new Types.ObjectId(userId))) {
        return { message: 'Followed successfully' };
      }

      await this.businessModel.updateOne(
        { _id: businessId },
        { $addToSet: { followers: userId } },
        { session },
      );

      await this.userModel.updateOne(
        { _id: userId },
        { $addToSet: { following_businesses: businessId } },
        { session },
      );

      await session.commitTransaction();
      session.endSession();

      return { message: 'Followed successfully' };
    } catch (error) {
      await session.abortTransaction();
      session.endSession();
      throw error;
    }
  }

  async unfollowBusiness(userId: string, businessId: string) {
    const session = await this.businessModel.startSession();
    session.startTransaction();

    try {
      const business = await this.businessModel
        .findById(businessId)
        .session(session);
      if (!business) throw new NotFoundException('Business not found');

      await this.businessModel.updateOne(
        { _id: businessId },
        { $pull: { followers: userId } },
        { session },
      );

      await this.userModel.updateOne(
        { _id: userId },
        { $pull: { following_businesses: businessId } },
        { session },
      );

      await session.commitTransaction();
      session.endSession();

      return { message: 'Unfollowed successfully' };
    } catch (error) {
      await session.abortTransaction();
      session.endSession();
      throw error;
    }
  }
  async getFollowersCount(businessId: string) {
    const business = await this.businessModel.findById(businessId);

    if (!business) throw new NotFoundException('Business not found');

    return { followers: business.followers?.length };
  }
  async getUserFollowingBusinesses(userId: string, dto: PaginationQueryType) {
    const user = await this.userModel
      .findById(userId)
      .select('following_businesses')
      .lean();

    if (!user) throw new NotFoundException('User not found');

    // following_businesses is a plain ObjectId array on a lean() read, so the
    // entry IS the id — `b._id` was undefined for every row, which made this
    // endpoint permanently return an empty list. Tolerate populated shapes too.
    const followingIds = (user.following_businesses || [])
      .map((b: any) => b?._id ?? b)
      .filter(Boolean);

    const { take, skip } = await Utils.getPagination(
      Number(dto?.page),
      Number(dto?.size),
    );

    const [businesses, count] = await Promise.all([
      this.businessModel
        .find({ _id: { $in: followingIds } })
        .skip(skip)
        .limit(take)
        .lean(),
      this.businessModel.countDocuments({
        _id: { $in: followingIds },
      }),
    ]);

    /**
     * Deliberately not sanitizeBusiness: that carries business_email and
     * business_phone_number, which this endpoint was handing to any customer
     * who followed a vendor. Following happens while browsing, long before an
     * order exists, so there is no reason for contact details to travel with
     * it - unlike an order, where the customer has a live reason to call.
     *
     * The list only ever renders a name, a logo and a link.
     */
    const sanitizedBusinesses = businesses.map((business: any) => ({
      _id: business._id,
      business_name: business.business_name,
      slug: business.slug,
      business_logo_url: business.business_logo_url,
      display_picture_url: business.display_picture_url,
      cover_image_url: business.cover_image_url,
      status: business.status,
      city: business.city,
      state: business.state,
      country: business.country,
      is_active: business.is_active,
      following: true,
    }));

    return Utils.getPagingData(
      {
        count,
        rows: sanitizedBusinesses,
      },
      Number(dto?.page),
      Number(dto?.size),
    );
  }

  /**
   * Get a paginated, sorted list of all approved/verified vendors.
   * Called when page/limit query params are provided.
   */
  async getVendorsPaginated(user: string, page = 1, limit = 20) {
    const userObjectId = new Types.ObjectId(user);
    const skip = (page - 1) * limit;

    const matchStage = {
      $match: {
        status: { $in: [BusinessStatus.APPROVED, BusinessStatus.VERIFIED] },
      },
    };

    // Get total count for pagination metadata
    const [countResult] = await this.businessModel.aggregate([
      matchStage,
      { $count: 'total' },
    ]);
    const total = countResult?.total || 0;

    const vendors = await this.businessModel.aggregate([
      matchStage,
      { $sort: { total_items_sold: -1, createdAt: -1 } },
      { $skip: skip },
      { $limit: limit },

      /**
       * 🔹 LOOKUP: 3 sample products per vendor
       */
      {
        $lookup: {
          from: 'products',
          let: { businessId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$business', '$$businessId'] },
                status: 'active',
              },
            },
            { $sample: { size: 3 } },
            {
              $addFields: {
                images: {
                  $cond: [
                    { $eq: ['$kind', 'accessory'] },
                    { $ifNull: ['$accessory.images', []] },
                    {
                      $cond: [
                        { $eq: ['$kind', 'clothing'] },
                        { $ifNull: ['$clothing.images', []] },
                        {
                          $cond: [
                            { $eq: ['$kind', 'fabric'] },
                            { $ifNull: ['$fabric.images', []] },
                            [],
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
            {
              $project: {
                _id: 1,
                kind: 1,
                base_price: 1,
                // What the showcase price tag needs to match the product
                // page: sale price, default styles on custom outfits, and
                // the fabric's selling unit (shop getProductPrice).
                discounted_price: 1,
                default_styles_price: 1,
                'clothing.type': 1,
                'fabric.sold_by': 1,
                // Stock, for the Low stock / Sold out badge; read by
                // withShowcaseStock and dropped before the answer goes out.
                'clothing.color_variants.variants.stock': 1,
                'accessory.variants.stock': 1,
                'accessory.in_stock': 1,
                'fabric.yard_length': 1,
                'fabric.min_cut': 1,
                images: { $slice: ['$images', 1] },
                ratings: 1,
                average_rating: 1,
              },
            },
          ],
          as: 'products',
        },
      },

      /**
       * 🔹 COMPUTED METRICS
       */
      {
        $addFields: {
          total_products: { $size: '$products' },

          total_number_of_ratings: {
            $sum: {
              $map: {
                input: '$products',
                as: 'p',
                in: { $size: { $ifNull: ['$$p.ratings', []] } },
              },
            },
          },

          // True vendor rating = mean of ALL individual ratings (not an average
          // of product averages, which counted unrated products as 0).
          cumulative_rating: {
            $let: {
              vars: {
                rsum: {
                  $sum: {
                    $map: {
                      input: '$products',
                      as: 'p',
                      in: { $sum: '$$p.ratings.value' },
                    },
                  },
                },
                rcnt: {
                  $sum: {
                    $map: {
                      input: '$products',
                      as: 'p',
                      in: { $size: { $ifNull: ['$$p.ratings', []] } },
                    },
                  },
                },
              },
              in: {
                $cond: [
                  { $gt: ['$$rcnt', 0] },
                  { $round: [{ $divide: ['$$rsum', '$$rcnt'] }, 1] },
                  0,
                ],
              },
            },
          },

          following: {
            $in: [userObjectId, { $ifNull: ['$followers', []] }],
          },

          followers_count: {
            $size: { $ifNull: ['$followers', []] },
          },
        },
      },

      /**
       * 🔹 FINAL RESPONSE SHAPE
       */
      {
        $project: {
          _id: 1,
          business_name: 1,
          business_logo_url: 1,
          // The shop apps show the store's cover on its showcase card and
          // link to /s/<slug>; both were missing from this list.
          cover_image_url: 1,
          // The transparent PNG/SVG logo, laid over the cover when present.
          business_logo_svg_url: 1,
          // The store's colour: the phone app opens the store page in it.
          theme_color: 1,
          slug: 1,
          description: 1,
          city: 1,
          country: 1,

          total_items_sold: 1,
          cumulative_rating: 1,
          total_products: 1,
          total_number_of_ratings: 1,
          // Alias for the storefront (reads average_rating/total_ratings).
          average_rating: '$cumulative_rating',
          total_ratings: '$total_number_of_ratings',

          following: 1,
          followers_count: 1,
          products: {
            _id: 1,
            kind: 1,
            base_price: 1,
            discounted_price: 1,
            default_styles_price: 1,
            clothing: { type: 1, color_variants: { variants: { stock: 1 } } },
            accessory: { variants: { stock: 1 }, in_stock: 1 },
            fabric: { sold_by: 1, yard_length: 1, min_cut: 1 },
            images: 1,
          },
        },
      },
    ]);

    return {
      data: await this.withShowcaseStock(vendors),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Gives each showcase product its `availability` ({ state, in_stock,
   * low_stock }) for the Low stock / Sold out badge, worked out the same
   * way as product lists (products/product-availability.ts), then drops the
   * raw stock counts the lists fetched for it.
   */
  private async withShowcaseStock(vendors: any[]): Promise<any[]> {
    const s: any = await this.platformSettingsModel.findOne().lean().catch(() => null);
    const thresholds = {
      lowStock: s?.low_stock_threshold ?? 5,
      lowFabricYards: s?.low_fabric_yards ?? 0,
    };
    return (vendors ?? []).map((v) => ({
      ...v,
      products: (v.products ?? []).map((p: any) => {
        const a = computeAvailability(p, thresholds);
        const { accessory: _accessory, ...rest } = p;
        return {
          ...rest,
          clothing: p.clothing ? { type: p.clothing.type } : undefined,
          fabric: p.fabric ? { sold_by: p.fabric.sold_by } : undefined,
          availability: { state: a.state, in_stock: a.in_stock, low_stock: a.low_stock },
        };
      }),
    }));
  }

  /** `user` is null for a signed-out shopper (home showcase): following is false. */
  async getRandomBusinesses(user: string | null, limit = 5) {
    const userObjectId = user ? new Types.ObjectId(user) : null;

    const rows = await this.businessModel.aggregate([
      /**
       * 🔹 MATCH: Only approved/verified businesses
       */
      {
        $match: {
          status: { $in: [BusinessStatus.APPROVED, BusinessStatus.VERIFIED] },
        },
      },

      /**
       * 🔹 RANDOM SAMPLE: Reliable random selection via MongoDB $sample
       * Fetch more than needed because we filter out businesses with no products later
       */
      { $sample: { size: limit * 3 } },

      /**
       * 🔹 RANDOM + MINIMAL PRODUCTS
       */
      {
        $lookup: {
          from: 'products',
          let: { businessId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$business', '$$businessId'] },
                status: 'active',
              },
            },

            { $sample: { size: 3 } },

            {
              $addFields: {
                images: {
                  $cond: [
                    { $eq: ['$kind', 'accessory'] },
                    { $ifNull: ['$accessory.images', []] },
                    {
                      $cond: [
                        { $eq: ['$kind', 'clothing'] },
                        { $ifNull: ['$clothing.images', []] },
                        {
                          $cond: [
                            { $eq: ['$kind', 'fabric'] },
                            { $ifNull: ['$fabric.images', []] },
                            [],
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },

            {
              $project: {
                _id: 1,
                kind: 1,
                base_price: 1,
                // What the showcase price tag needs to match the product
                // page: sale price, default styles on custom outfits, and
                // the fabric's selling unit (shop getProductPrice).
                discounted_price: 1,
                default_styles_price: 1,
                'clothing.type': 1,
                'fabric.sold_by': 1,
                // Stock, for the Low stock / Sold out badge; read by
                // withShowcaseStock and dropped before the answer goes out.
                'clothing.color_variants.variants.stock': 1,
                'accessory.variants.stock': 1,
                'accessory.in_stock': 1,
                'fabric.yard_length': 1,
                'fabric.min_cut': 1,
                images: { $slice: ['$images', 1] },

                ratings: 1,
                average_rating: 1,
              },
            },
          ],
          as: 'products',
        },
      },

      /**
       * 🔹 FILTER: ONLY BUSINESSES WITH PRODUCTS
       */
      {
        $match: {
          products: { $ne: [], $exists: true },
        },
      },

      /**
       * 🔹 TRIM TO REQUESTED LIMIT (after filtering)
       */
      { $limit: limit },

      /**
       * 🔹 COMPUTED METRICS
       */
      {
        $addFields: {
          total_products: { $size: '$products' },

          total_number_of_ratings: {
            $sum: {
              $map: {
                input: '$products',
                as: 'p',
                in: { $size: { $ifNull: ['$$p.ratings', []] } },
              },
            },
          },

          // True vendor rating = mean of ALL individual ratings (not an average
          // of product averages, which counted unrated products as 0).
          cumulative_rating: {
            $let: {
              vars: {
                rsum: {
                  $sum: {
                    $map: {
                      input: '$products',
                      as: 'p',
                      in: { $sum: '$$p.ratings.value' },
                    },
                  },
                },
                rcnt: {
                  $sum: {
                    $map: {
                      input: '$products',
                      as: 'p',
                      in: { $size: { $ifNull: ['$$p.ratings', []] } },
                    },
                  },
                },
              },
              in: {
                $cond: [
                  { $gt: ['$$rcnt', 0] },
                  { $round: [{ $divide: ['$$rsum', '$$rcnt'] }, 1] },
                  0,
                ],
              },
            },
          },

          following: userObjectId
            ? { $in: [userObjectId, { $ifNull: ['$followers', []] }] }
            : { $literal: false },

          followers_count: {
            $size: { $ifNull: ['$followers', []] },
          },
        },
      },

      /**
       * 🔹 FINAL RESPONSE SHAPE
       */
      {
        $project: {
          _id: 1,
          business_name: 1,
          business_logo_url: 1,
          // The shop apps show the store's cover on its showcase card and
          // link to /s/<slug>; both were missing from this list.
          cover_image_url: 1,
          // The transparent PNG/SVG logo, laid over the cover when present.
          business_logo_svg_url: 1,
          // The store's colour: the phone app opens the store page in it.
          theme_color: 1,
          slug: 1,
          description: 1,
          city: 1,
          country: 1,

          total_items_sold: 1,
          cumulative_rating: 1,
          total_products: 1,
          total_number_of_ratings: 1,
          // Alias for the storefront (reads average_rating/total_ratings).
          average_rating: '$cumulative_rating',
          total_ratings: '$total_number_of_ratings',

          following: 1,
          followers_count: 1,
          products: {
            _id: 1,
            kind: 1,
            base_price: 1,
            discounted_price: 1,
            default_styles_price: 1,
            clothing: { type: 1, color_variants: { variants: { stock: 1 } } },
            accessory: { variants: { stock: 1 }, in_stock: 1 },
            fabric: { sold_by: 1, yard_length: 1, min_cut: 1 },
            images: 1,
          },
        },
      },
    ]);
    return this.withShowcaseStock(rows);
  }
  async getSingleBusiness(userId: string, businessId: string) {
    const userObjectId = new Types.ObjectId(userId);
    const businessObjectId = new Types.ObjectId(businessId);
    const result = await this.businessModel.aggregate([
      /**
       * 1️⃣ Match business
       */
      {
        $match: {
          _id: businessObjectId,
          status: { $in: [BusinessStatus.APPROVED, BusinessStatus.VERIFIED] },
        },
      },

      /**
       * 2️⃣ Lookup products (for computation only)
       */
      {
        $lookup: {
          from: 'products',
          let: { businessId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$business', '$$businessId'] },
                // Only active products count toward the vendor's public rating.
                status: 'active',
              },
            },
            {
              $project: {
                average_rating: 1,
                ratings: 1,
                total_items_sold: 1,
              },
            },
          ],
          as: 'products',
        },
      },

      /**
       * 3️⃣ Ensure vendor has products
       */
      {
        $match: {
          'products.0': { $exists: true },
        },
      },

      /**
       * 4️⃣ Computed fields
       */
      {
        $addFields: {
          total_products: { $size: '$products' },

          total_items_sold: {
            $sum: {
              $map: {
                input: '$products',
                as: 'p',
                in: { $ifNull: ['$$p.total_items_sold', 0] },
              },
            },
          },

          total_number_of_ratings: {
            $sum: {
              $map: {
                input: '$products',
                as: 'p',
                in: { $size: { $ifNull: ['$$p.ratings', []] } },
              },
            },
          },

          // True vendor rating = mean of ALL individual ratings (not an average
          // of product averages, which counted unrated products as 0).
          cumulative_rating: {
            $let: {
              vars: {
                rsum: {
                  $sum: {
                    $map: {
                      input: '$products',
                      as: 'p',
                      in: { $sum: '$$p.ratings.value' },
                    },
                  },
                },
                rcnt: {
                  $sum: {
                    $map: {
                      input: '$products',
                      as: 'p',
                      in: { $size: { $ifNull: ['$$p.ratings', []] } },
                    },
                  },
                },
              },
              in: {
                $cond: [
                  { $gt: ['$$rcnt', 0] },
                  { $round: [{ $divide: ['$$rsum', '$$rcnt'] }, 1] },
                  0,
                ],
              },
            },
          },

          following: {
            $in: [userObjectId, { $ifNull: ['$followers', []] }],
          },

          followers_count: {
            $size: { $ifNull: ['$followers', []] },
          },
        },
      },
      {
        $project: {
          _id: 1,
          business_name: 1,
          business_logo_url: 1,
          description: 1,
          city: 1,
          country: 1,
          total_items_sold: 1,
          cumulative_rating: 1,
          total_products: 1,
          total_number_of_ratings: 1,
          // Alias for the storefront (reads average_rating/total_ratings).
          average_rating: '$cumulative_rating',
          total_ratings: '$total_number_of_ratings',

          following: 1,
          followers_count: 1,
        },
      },
    ]);

    return result[0] || null;
  }

  // in product.service.ts or a dedicated service like business-earnings.service.ts
  /**
   * The customer paid a bespoke balance. Exactly once per order (an atomic
   * claim on the plan): raise the tailor's item and the order total to the
   * full quote, give the tailor at least a few days to ship from now, approve
   * the pending pre-ship photos (paying is the approval), and record the
   * tailor's balance earning on the normal fixed schedule.
   *
   * Returns false when nothing was settled: the balance was already paid, or
   * the order was closed (forfeited / cancelled) before the money landed.
   */
  async settleBespokeBalance(
    orderId: Types.ObjectId | string,
    reference: string,
  ): Promise<boolean> {
    const order: any = await this.orderModel.findById(orderId).lean();
    const plan = order?.payment_plan;
    if (!plan || plan.kind !== 'deposit') return false;
    const balance = Number(plan.balance_amount) || 0;
    const now = new Date();
    const shipBy = balanceDueAt(now, SHIP_AFTER_BALANCE_DAYS);
    const tailor = String(plan.tailor);

    const claim = await this.orderModel.updateOne(
      {
        _id: order._id,
        status: { $ne: 'cancelled' },
        'payment_plan.status': { $in: ['deposit_paid', 'awaiting_balance'] },
      },
      {
        $set: {
          'payment_plan.status': 'paid',
          'payment_plan.balance_paid_at': now,
          'payment_plan.balance_reference': reference,
          'payment_plan.balance_due_at': null,
        },
        $inc: {
          total: balance,
          subtotal: balance,
          'items.$[t].total_price': balance,
        },
        $max: { 'shipments.$[s].fulfillment_deadline': shipBy },
      },
      {
        arrayFilters: [
          { 't.business': { $in: [new Types.ObjectId(tailor), tailor] } },
          {
            's.business': { $in: [new Types.ObjectId(tailor), tailor] },
            's.shipment_type': 'vendor_to_customer',
          },
        ],
      },
    );
    if (claim.modifiedCount !== 1) {
      // The same payment arriving again (a webhook retry): the order is already
      // settled by it, so only make sure the tailor's earning exists.
      if (plan.balance_reference === reference) {
        await this.recordBespokeBalanceEarningsSafely(order, tailor, balance);
      }
      return false;
    }

    // From here the payment counts: the order is paid. Nothing below may
    // undo that or make the caller think it failed (a wallet payment would be
    // refunded while the order stays paid). A missed earning is recorded by
    // repairBespokeBalances within the hour.
    await this.orderModel
      .updateOne(
        { _id: order._id, 'preship.status': 'pending_review' },
        { $set: { 'preship.status': 'approved', 'preship.reviewed_at': now } },
      )
      .catch((e: any) =>
        this.logger.error(
          `[Bespoke] Could not approve the photos on ${order.reference} after the balance: ${e?.message}`,
        ),
      );
    await this.recordBespokeBalanceEarningsSafely(order, tailor, balance);
    this.logger.log(
      `[Bespoke] Balance ₦${balance} paid on order ${order.reference} (${reference})`,
    );
    return true;
  }

  private async recordBespokeBalanceEarningsSafely(
    order: any,
    tailor: string,
    balance: number,
  ) {
    try {
      await this.recordBespokeBalanceEarnings(order._id, tailor, balance);
    } catch (e: any) {
      this.logger.error(
        `[Bespoke] Balance on ${order.reference} is paid but the tailor's earning was not recorded (repair job will retry): ${e?.message}`,
      );
    }
  }

  /**
   * Hourly repair for bespoke balances left half-done (an error after the
   * order was marked paid). For each paid balance with no tailor earning:
   * - the payment went through → record the earning;
   * - the payment failed or was refunded (a wallet payment is refunded when
   *   settling throws) → reopen the balance so the customer can pay again,
   *   with a fresh payment window and the photos back to awaiting review.
   * Pending payments are left alone.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async repairBespokeBalances(): Promise<{ recorded: number; reopened: number }> {
    const result = { recorded: 0, reopened: 0 };
    try {
      const paid: any[] = await this.orderModel
        .find({
          'payment_plan.kind': 'deposit',
          'payment_plan.status': 'paid',
          'payment_plan.balance_reference': { $nin: [null, ''] },
          'payment_plan.balance_amount': { $gt: 0 },
        })
        .select('reference status payment_plan preship')
        .limit(500)
        .lean();
      if (!paid.length) return result;

      const withEarning = new Set(
        (
          await this.businessEarningsModel
            .find({ order: { $in: paid.map((o) => o._id) }, milestone: 'balance' })
            .select('order')
            .lean()
        ).map((e: any) => String(e.order)),
      );
      const settings: any = await this.platformSettingsModel.findOne().lean();

      for (const order of paid) {
        if (withEarning.has(String(order._id))) continue;
        const plan = order.payment_plan;
        const tailor = String(plan.tailor);
        const balance = Number(plan.balance_amount) || 0;
        const tx: any = await this.transactionModel
          .findOne({ reference: plan.balance_reference })
          .select('status')
          .lean();
        const status = tx?.status;

        if (status === TransactionStatus.SUCCESS) {
          await this.recordBespokeBalanceEarnings(order._id, tailor, balance);
          result.recorded++;
          this.logger.warn(
            `[Bespoke] Repaired: recorded the missing balance earning on ${order.reference}`,
          );
          continue;
        }
        if (status !== TransactionStatus.FAILED && status !== TransactionStatus.REVERSED) {
          continue; // still pending, or unknown: leave it for a person
        }
        if (order.status !== 'processing') {
          // Shipped or closed since: reopening would ask for money the
          // customer can no longer pay. A person has to decide.
          this.logger.error(
            `[Bespoke] ${order.reference}: balance payment failed but the order is ${order.status}; needs a manual decision`,
          );
          continue;
        }

        const reopened = await this.orderModel.updateOne(
          {
            _id: order._id,
            'payment_plan.status': 'paid',
            'payment_plan.balance_reference': plan.balance_reference,
          },
          {
            $set: {
              'payment_plan.status': order.preship ? 'awaiting_balance' : 'deposit_paid',
              'payment_plan.balance_paid_at': null,
              'payment_plan.balance_reference': null,
              'payment_plan.balance_due_at': order.preship
                ? balanceDueAt(new Date(), balanceDaysFrom(settings))
                : null,
            },
            $inc: {
              total: -balance,
              subtotal: -balance,
              'items.$[t].total_price': -balance,
            },
          },
          {
            arrayFilters: [
              { 't.business': { $in: [new Types.ObjectId(tailor), tailor] } },
            ],
          },
        );
        if (reopened.modifiedCount !== 1) continue;
        if (order.preship?.status === 'approved') {
          await this.orderModel.updateOne(
            { _id: order._id },
            { $set: { 'preship.status': 'pending_review', 'preship.reviewed_at': null } },
          );
        }
        result.reopened++;
        this.logger.warn(
          `[Bespoke] Repaired: balance payment on ${order.reference} had failed; balance reopened for the customer`,
        );
      }
    } catch (e: any) {
      this.logger.error(`[Bespoke] Balance repair failed: ${e?.message}`);
    }
    return result;
  }

  /** The tailor's earning for a paid balance (same commission rules as the deposit). */
  private async recordBespokeBalanceEarnings(
    orderId: Types.ObjectId,
    tailor: string,
    gross: number,
  ) {
    if (gross <= 0) return;
    const exists = await this.businessEarningsModel.exists({
      order: orderId,
      milestone: 'balance',
    });
    if (exists) return;
    const settings: any = await this.platformSettingsModel.findOne().lean();
    // A flat commission is per item and was taken on the deposit.
    const commission =
      (settings?.platform_commission_type ?? 'percent') === 'fixed'
        ? 0
        : gross * ((settings?.platform_commission_percent ?? 10) / 100);
    const net = gross - commission;
    const order: any = await this.orderModel
      .findById(orderId)
      .select('items')
      .lean();
    const item = (order?.items ?? []).find(
      (i: any) => String(i.business) === tailor,
    );
    const split = await this.appliedSplitFor(orderId, true);
    if (split) {
      await this.writeSplitEarning(split, {
        business: new Types.ObjectId(tailor),
        order: orderId,
        item: item?._id,
        gross,
        commission,
        net,
        milestone: 'balance',
      });
    } else {
      await this.businessEarningsModel.create({
        business: new Types.ObjectId(tailor),
        order: orderId,
        item: item?._id,
        amount: gross,
        commission,
        net_amount: net,
        released: false,
        release_date: settlementDate(),
        milestone: 'balance',
      });
      await this.walletModel.findOneAndUpdate(
        { business: new Types.ObjectId(tailor) },
        { $inc: { pending_balance: net } },
        { upsert: true },
      );
    }
    await this.orderModel.updateOne(
      { _id: orderId },
      { $inc: { vendor_earnings: net, platform_commission: commission } },
    );
  }

  /**
   * The split a paid order's payment carried, if the provider applied it:
   * what each store had held back (the part the split couldn't carry), by
   * store id. Null when the payment wasn't split (split mode off, wallet
   * payment, or the provider didn't apply it): then earnings go through the
   * wallet as before, so the store is always paid one way or the other.
   */
  private async appliedSplitFor(
    orderId: Types.ObjectId | string,
    bespokeBalance: boolean,
  ): Promise<Map<string, number> | null> {
    const ids = [String(orderId)];
    if (Types.ObjectId.isValid(String(orderId))) ids.push(new Types.ObjectId(String(orderId)) as any);
    const tx: any = await this.transactionModel
      .findOne({
        order: { $in: ids },
        status: TransactionStatus.SUCCESS,
        'metadata.split.applied': true,
        'metadata.bespoke_balance': bespokeBalance ? true : { $ne: true },
      })
      .select('metadata.split')
      .lean();
    const shares: any[] = tx?.metadata?.split?.shares ?? [];
    if (!tx || !shares.length) return null;
    // Each store's held-back amount, used up row by row as earnings are written.
    return new Map(shares.map((s) => [String(s.business), Number(s.held_back) || 0]));
  }

  /**
   * One earning paid by a split payment: released at once (the money is
   * already on its way to the store's bank) and never added to the wallet.
   * If part of the store's share was held back, that part becomes a normal
   * wallet earning, released the same day by the release cron, so the store
   * still gets every naira of its net.
   */
  private async writeSplitEarning(
    heldBack: Map<string, number>,
    row: {
      business: any;
      order: any;
      item: any;
      gross: number;
      commission: number;
      net: number;
      milestone: string;
    },
  ) {
    const now = new Date();
    const key = String(row.business?._id ?? row.business);
    const left = heldBack.get(key) ?? 0;
    const held = Math.min(left, Math.max(0, row.net));
    heldBack.set(key, left - held);
    const f = row.net > 0 ? held / row.net : 0;

    if (row.net - held > 0 || held === 0) {
      await this.businessEarningsModel.create({
        business: row.business,
        order: row.order,
        item: row.item,
        amount: row.gross * (1 - f),
        commission: row.commission * (1 - f),
        net_amount: row.net - held,
        released: true,
        released_at: now,
        release_date: now,
        milestone: row.milestone,
        settlement: 'split',
      });
    }
    if (held > 0) {
      await this.businessEarningsModel.create({
        business: row.business,
        order: row.order,
        item: row.item,
        amount: row.gross * f,
        commission: row.commission * f,
        net_amount: held,
        released: false,
        release_date: now,
        milestone: row.milestone,
        settlement: 'wallet',
      });
      await this.walletModel.findOneAndUpdate(
        { business: row.business },
        { $inc: { pending_balance: held } },
        { upsert: true },
      );
    }
  }

  async recordBusinessEarnings(orderId: Types.ObjectId) {
    this.logger.log(`Recording business earnings for order: ${orderId}`);

    // Idempotency: never record earnings twice for the same order, or a retried
    // webhook / concurrent call (webhook + order creation + bespoke accept all
    // fire recordBusinessEarnings) creates duplicate BusinessEarning docs and
    // duplicate payouts. ATOMICALLY claim the order — the previous exists()
    // check was check-then-act and lost this race (the reported triple payout).
    const claim = await this.orderModel.updateOne(
      { _id: orderId, earnings_recorded: { $ne: true } },
      { $set: { earnings_recorded: true } },
    );
    if (claim.modifiedCount !== 1) {
      this.logger.warn(
        `Earnings already recorded/claimed for order ${orderId} — skipping to avoid double credit.`,
      );
      return;
    }

    // Secondary guard for legacy orders that already have earnings but predate
    // the earnings_recorded flag: the claim above would succeed for them, so
    // bail if earnings already exist rather than duplicating.
    const alreadyRecorded = await this.businessEarningsModel.exists({
      order: orderId,
    });
    if (alreadyRecorded) {
      this.logger.warn(
        `Earnings already exist for order ${orderId} (legacy/unflagged) — skipping.`,
      );
      return;
    }

    const order = await this.orderModel.findById(orderId);
    if (!order?.items || order.items.length === 0) {
      this.logger.warn(`Order ${orderId} has no items. Skipping earnings.`);
      return;
    }

    const platformSettings = await this.platformSettingsModel.findOne().lean();
    const commissionType =
      (platformSettings as any)?.platform_commission_type ?? 'percent';
    const commissionPercent =
      platformSettings?.platform_commission_percent ?? 10;
    const commissionFlat =
      (platformSettings as any)?.platform_commission_flat ?? 0;
    this.logger.log(
      `Using platform commission: ${commissionType === 'fixed' ? `₦${commissionFlat} flat` : `${commissionPercent}%`}`,
    );

    let totalOrderNet = 0;
    let totalOrderCommission = 0;

    // Split payments: if the provider sent each store its share, the
    // earnings are written down as already paid (see writeSplitEarning).
    const split = await this.appliedSplitFor(order._id, false);

    for (const item of order.items) {
      const businessId = item.business;
      this.logger.log(`Processing item for business: ${businessId}`);

      // item.total_price is pre-computed by calculateItemTotal() during checkout
      // and already includes: base_price + color variants + styles + fabrics
      //                      + accessories + addons (the full item cost).
      const gross = item.total_price || 0;
      // Commission: a flat ₦ amount or a percentage of the item price
      // (never more than the item itself).
      const commission =
        commissionType === 'fixed'
          ? Math.min(commissionFlat, gross)
          : gross * (commissionPercent / 100);
      const net = gross - commission;

      this.logger.log(
        `Item totals for business ${businessId}: gross=${gross}, commission=${commission}, net=${net}`,
      );

      // Custom/tailored work qualifies for the upfront + completion milestone
      // split: custom clothing items, and every bespoke order (the tailor fronts
      // fabric + labour, so they get part on confirmation, the rest on delivery).
      // Every earning from this payment becomes withdrawable on the same
      // fixed date (see settlement.ts), never on delivery.
      const releaseDate = settlementDate();

      const isCustom =
        (order as any).type === 'bespoke' ||
        (item as any).clothing_type === 'customize';
      const upfrontPercent = (platformSettings as any)?.tailored_order_upfront_percent ?? 0;

      if (split) {
        if (gross > 0) {
          await this.writeSplitEarning(split, {
            business: businessId,
            order: order._id,
            item: (item as any)._id,
            gross,
            commission,
            net,
            milestone: 'completion',
          });
        }
      } else if (isCustom && upfrontPercent > 0) {
        // Split earnings: upfront (released on vendor confirm) + completion (released after delivery)
        const upfrontNet = net * (upfrontPercent / 100);
        const completionNet = net - upfrontNet;

        await this.businessEarningsModel.create({
          business: businessId,
          order: order._id,
          item: (item as any)._id,
          amount: gross * (upfrontPercent / 100),
          commission: commission * (upfrontPercent / 100),
          net_amount: upfrontNet,
          released: false,
          release_date: releaseDate,
          milestone: 'upfront',
        });

        await this.businessEarningsModel.create({
          business: businessId,
          order: order._id,
          item: (item as any)._id,
          amount: gross * ((100 - upfrontPercent) / 100),
          commission: commission * ((100 - upfrontPercent) / 100),
          net_amount: completionNet,
          released: false,
          release_date: releaseDate,
          milestone: 'completion',
        });

        this.logger.log(
          `Milestone split for custom order: upfront=₦${upfrontNet}, completion=₦${completionNet}`,
        );
      } else {
        // Standard single earning (ready-to-wear, fabric, accessory, or 0% upfront)
        await this.businessEarningsModel.create({
          business: businessId,
          order: order._id,
          item: (item as any)._id,
          amount: gross,
          commission,
          net_amount: net,
          released: false,
          release_date: releaseDate,
          milestone: 'completion',
        });
      }

      // Increment pending_balance on the vendor's wallet (a split payment
      // already paid the store, apart from any held-back part).
      if (!split) {
        await this.walletModel.findOneAndUpdate(
          { business: businessId },
          { $inc: { pending_balance: net } },
          { upsert: true },
        );
      }

      this.logger.log(`Business earnings recorded for business ${businessId} (pending_balance +₦${net})`);

      totalOrderNet += net;
      totalOrderCommission += commission;

      // ── Fabric-vendor payout for a customer-supplied external fabric ──
      // The applied fabric is the FABRIC vendor's product, so its revenue
      // (recorded on the item as pricing.external_fabric, deliberately kept OUT
      // of the tailor's total_price above) is a SEPARATE earning credited to the
      // fabric vendor — released on payment like a normal fabric sale, with the
      // same platform commission. Runs in the same idempotent pass, so no
      // double-credit on a retried webhook.
      const externalFabric = (item as any).pricing?.external_fabric || 0;
      const appliedFabricId = (item as any).applied_fabric;
      if (externalFabric > 0 && appliedFabricId) {
        try {
          const fabricProduct = await this.productService.findById(
            String(appliedFabricId),
          );
          const fabricVendorId =
            (fabricProduct?.business as any)?._id ?? fabricProduct?.business;
          if (fabricVendorId) {
            const fabricCommission =
              commissionType === 'fixed'
                ? Math.min(commissionFlat, externalFabric)
                : externalFabric * (commissionPercent / 100);
            const fabricNet = externalFabric - fabricCommission;
            if (split) {
              await this.writeSplitEarning(split, {
                business: fabricVendorId,
                order: order._id,
                item: (item as any)._id,
                gross: externalFabric,
                commission: fabricCommission,
                net: fabricNet,
                milestone: 'completion',
              });
            } else {
              await this.businessEarningsModel.create({
                business: fabricVendorId,
                order: order._id,
                // Linked to the TAILOR's item that applied this fabric, so
                // rejecting that item reverses the fabric vendor's earning too.
                item: (item as any)._id,
                amount: externalFabric,
                commission: fabricCommission,
                net_amount: fabricNet,
                released: false,
                release_date: releaseDate,
                milestone: 'completion',
              });
              await this.walletModel.findOneAndUpdate(
                { business: fabricVendorId },
                { $inc: { pending_balance: fabricNet } },
                { upsert: true },
              );
            }
            totalOrderNet += fabricNet;
            totalOrderCommission += fabricCommission;
            this.logger.log(
              `Fabric-vendor earning: business ${fabricVendorId} +₦${fabricNet} (external fabric) on order ${order._id}`,
            );
          }
        } catch (e: any) {
          this.logger.warn(
            `Could not record fabric-vendor earning for order ${order._id}: ${e?.message}`,
          );
        }
      }
    }

    // Write the totals back to the order so the vendor can see per-order earnings
    await this.orderModel.updateOne(
      { _id: order._id },
      {
        $set: {
          vendor_earnings: totalOrderNet,
          platform_commission: totalOrderCommission,
        },
      },
    );

    this.logger.log(`Finished recording earnings for order: ${orderId}`);
  }

  /**
   * One-time repair: record BusinessEarning rows for every PAID order that is
   * missing them (e.g. orders whose Paystack success webhook never reached this
   * environment, or orders created before earnings recording existed). Safe to
   * run repeatedly — recordBusinessEarnings is idempotent (it skips any order
   * that already has earnings), so this never double-credits.
   */
  async backfillBusinessEarnings(): Promise<{
    scanned: number;
    recorded: number;
    skipped: number;
    failed: number;
  }> {
    // Paid = payment completed. `in_review` is the first post-payment status;
    // exclude pending (unpaid) and cancelled/returned (refunded).
    const PAID_STATUSES = [
      'in_review',
      'processing',
      'in_transit',
      'completed',
    ];

    const orders = await this.orderModel
      .find({ status: { $in: PAID_STATUSES } })
      .select('_id')
      .lean();

    let recorded = 0;
    let skipped = 0;
    let failed = 0;

    for (const o of orders) {
      const orderId = o._id as Types.ObjectId;
      try {
        const already = await this.businessEarningsModel.exists({
          order: orderId,
        });
        if (already) {
          skipped++;
          continue;
        }
        await this.recordBusinessEarnings(orderId);
        // recordBusinessEarnings itself skips orders with no items, so confirm
        // rows were actually written before counting it as recorded.
        const nowExists = await this.businessEarningsModel.exists({
          order: orderId,
        });
        if (nowExists) recorded++;
        else skipped++;
      } catch (e: any) {
        failed++;
        this.logger.error(
          `[EarningsBackfill] Order ${orderId} failed: ${e?.message}`,
        );
      }
    }

    this.logger.log(
      `[EarningsBackfill] scanned=${orders.length} recorded=${recorded} skipped=${skipped} failed=${failed}`,
    );
    return { scanned: orders.length, recorded, skipped, failed };
  }

  /**
   * One-time repair: for every ALREADY-RELEASED earning that predates the vendor
   * ledger, write the matching CREDIT transaction so the vendor's transaction
   * history reflects their income (before this, only the customer's order-payment
   * debit was surfaced). Idempotent — keyed on the earning id, so re-runs never
   * double-credit. Clawed-back earnings (net_amount = 0) are skipped.
   */
  async backfillEarningTransactions(): Promise<{
    scanned: number;
    created: number;
    skipped: number;
    failed: number;
  }> {
    const released = await this.businessEarningsModel
      .find({ released: true, net_amount: { $gt: 0 } })
      .lean();

    let created = 0;
    let skipped = 0;
    let failed = 0;

    // Cache one wallet lookup per business across the run.
    const walletByBusiness = new Map<string, any>();

    for (const earning of released) {
      const earningId = (earning._id as any).toString();
      try {
        const exists = await this.transactionModel.exists({
          'metadata.earning_id': earningId,
          type: TransactionType.CREDIT,
        });
        if (exists) {
          skipped++;
          continue;
        }

        const businessKey = (earning.business as any)?.toString();
        let wallet = walletByBusiness.get(businessKey);
        if (wallet === undefined) {
          wallet = await this.walletModel.findOne(
            ObjectIdUtils.refMatch('business', earning.business as any),
          );
          walletByBusiness.set(businessKey, wallet ?? null);
        }
        if (!wallet) {
          skipped++;
          continue;
        }

        const reference = await generateUniqueQlozetReference(
          this.transactionModel,
          'TRX',
        );

        await this.transactionModel.create({
          wallet: wallet._id,
          order: earning.order,
          type: TransactionType.CREDIT,
          amount: earning.net_amount,
          reference,
          status: TransactionStatus.SUCCESS,
          channel: 'earning',
          payment_method: 'wallet',
          description: `Earnings released for order`,
          metadata: {
            earning_id: earningId,
            business_id: businessKey,
            milestone: earning.milestone,
            backfilled: true,
          },
        });
        created++;
      } catch (e: any) {
        failed++;
        this.logger.error(
          `[EarningTxBackfill] earning ${earningId} failed: ${e?.message}`,
        );
      }
    }

    this.logger.log(
      `[EarningTxBackfill] scanned=${released.length} created=${created} skipped=${skipped} failed=${failed}`,
    );
    return { scanned: released.length, created, skipped, failed };
  }

  async getFeed(
    user: string,
    page: number = 1,
    size: number = 10,
    business_limit: number = 5,
  ) {
    const [businesses, products] = await Promise.all([
      this.getRandomBusinesses(user, business_limit),
      this.productService.getLatestProducts(page, size),
    ]);

    return {
      businesses,
      latest_products: products,
    };
  }

  async getTopVendorsOfWeek(userId: string) {
    const userObjectId = new Types.ObjectId(userId);

    const vendors = await this.businessModel
      .find(
        {
          createdAt: { $lte: new Date() },
          is_active: true,
          status: { $in: ['approved', 'verified'] },
        },
        {
          business_name: 1,
          business_logo_url: 1,
          total_items_sold: 1,
          earnings: 1,
          success_rate: 1,
          createdAt: 1,
          followers: 1, // 👈 needed
        },
      )
      .sort({ total_items_sold: -1 })
      .limit(10)
      .lean()
      .exec();

    return vendors.map((v) => ({
      id: v._id,
      business_name: v.business_name,
      business_logo_url: v.business_logo_url,
      total_items_sold: v.total_items_sold,
      earnings: v.earnings,
      success_rate: v.success_rate,
      createdAt: v.createdAt,

      // ✅ FOLLOWING FLAG
      following: (v.followers || []).some(
        (f) => f.toString() === userObjectId.toString(),
      ),

      // optional but useful
      followers_count: v.followers?.length || 0,
    }));
  }

  async getNewVendorsOfWeek(userId: string) {
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const userObjectId = new Types.ObjectId(userId);

    const vendors = await this.businessModel
      .find(
        {
          createdAt: { $gte: sevenDaysAgo },
          is_active: true,
          status: { $in: ['approved', 'verified'] },
        },
        {
          business_name: 1,
          business_logo_url: 1,
          total_items_sold: 1,
          earnings: 1,
          success_rate: 1,
          createdAt: 1,
          followers: 1, // 👈 needed
        },
      )
      .sort({ createdAt: -1 })
      .lean()
      .exec();

    return vendors.map((v) => ({
      id: v._id,
      business_name: v.business_name,
      business_logo_url: v.business_logo_url,
      total_items_sold: v.total_items_sold,
      earnings: v.earnings,
      success_rate: v.success_rate,
      createdAt: v.createdAt,

      // ✅ FOLLOWING FLAG
      following: (v.followers || []).some(
        (f) => f.toString() === userObjectId.toString(),
      ),

      followers_count: v.followers?.length || 0,
    }));
  }

  async cancelPendingEarnings(orderId: Types.ObjectId) {
    await this.businessEarningsModel.updateMany(
      { order: orderId, released: false },
      { released: true, net_amount: 0, released_at: new Date() },
    );
  }
  async getUpcomingEarnings(
    businessId: string,
    query?: { page?: number; size?: number },
  ) {
    const page = Math.max(1, Number(query?.page) || 1);
    const size = Math.min(50, Math.max(1, Number(query?.size) || 10));
    const { take, skip } = await Utils.getPagination(page, size);

    // Money still on its way to the vendor's wallet, soonest first. Rows a
    // refund or penalty took to zero are not payouts.
    const filter = {
      business: new Types.ObjectId(businessId),
      released: false,
      net_amount: { $gt: 0 },
    };

    const [earnings, totalCount, totals] = await Promise.all([
      this.businessEarningsModel
        .find(filter)
        .select('net_amount release_date order milestone')
        .sort({ release_date: 1, _id: 1 })
        .skip(skip)
        .limit(take)
        .populate({ path: 'order', select: 'reference type' })
        .lean()
        .exec(),
      this.businessEarningsModel.countDocuments(filter),
      this.businessEarningsModel.aggregate([
        { $match: filter },
        { $group: { _id: null, total: { $sum: '$net_amount' } } },
      ]),
    ]);

    // Frontend-friendly aliases (amount/date/label/order_reference) alongside
    // the raw fields so the vendor app can render the list without a mapping.
    const rows = earnings.map((e: any) => {
      const order = e.order && typeof e.order === 'object' ? e.order : null;
      return {
        ...e,
        order: order ? order._id : e.order,
        order_reference: order?.reference ?? null,
        order_type: order?.type ?? null,
        amount: e.net_amount,
        date: e.release_date,
        label: e.release_date
          ? new Date(e.release_date).toISOString().slice(0, 10)
          : null,
      };
    });

    const paged: any = await Utils.getPagingData(
      { count: totalCount, rows },
      page,
      size,
    );
    // Sum of every upcoming row, not just this page.
    paged.total_amount = Math.round((totals[0]?.total ?? 0) * 100) / 100;
    return paged;
  }
  /**
   * Net earnings per bucket over the dashboard window (`rangeKey`: 7d, 30d,
   * 12w, 12m), zero-filled. Released and pending both count, so the chart is
   * not blank during the release hold. Same window as /orders/chart, so the
   * two charts on the page agree.
   */
  async getEarningsChart(businessId: string, rangeKey?: string): Promise<any> {
    const range = resolveDashboardRange(rangeKey);
    const rows = await this.businessEarningsModel.aggregate([
      {
        $match: {
          business: new Types.ObjectId(businessId),
          createdAt: { $gte: range.start, $lt: range.end },
        },
      },
      { $project: { _id: 0, at: '$createdAt', value: { $ifNull: ['$net_amount', 0] } } },
    ]);

    return {
      data: {
        chartType: 'bar',
        title: 'Earnings',
        unit: range.unit,
        range: describeRange(range),
        series: [
          {
            key: 'earnings',
            name: 'Earnings',
            color: '#c4b5a0',
            data: bucketSeries(range, rows as { at: Date; value: number }[]),
          },
        ],
      },
    };
  }

  async getVendorCustomers(
    businessId: string,
    page: number = 1,
    limit: number = 20,
    ordersLimit: number = 5,
  ) {
    const skip = (page - 1) * limit;
    const businessObjectId = new Types.ObjectId(businessId);

    const pipeline: any[] = [
      // 1. Match orders that contain items from this vendor
      {
        $match: {
          'items.business': businessObjectId,
        },
      },
      // 2. Sort by newest orders first so the pushed array is ordered
      {
        $sort: { createdAt: -1 },
      },
      // 3. Group by customer to get their orders and count
      {
        $group: {
          _id: '$customer',
          total_orders: { $sum: 1 },
          // Whether this vendor has ever made something to this customer's
          // measurements (a bespoke order, or a made-to-order piece of
          // theirs). Only then do they see the measurements here.
          tailored: {
            $max: {
              $cond: [
                {
                  $or: [
                    { $eq: ['$type', 'bespoke'] },
                    {
                      $gt: [
                        {
                          $size: {
                            $filter: {
                              input: { $ifNull: ['$items', []] },
                              as: 'i',
                              cond: {
                                $and: [
                                  { $eq: ['$$i.business', businessObjectId] },
                                  { $eq: ['$$i.clothing_type', 'customize'] },
                                ],
                              },
                            },
                          },
                        },
                        0,
                      ],
                    },
                  ],
                },
                1,
                0,
              ],
            },
          },
          orders: {
            $push: {
              _id: '$_id',
              reference: '$reference',
              total: '$total',
              status: '$status',
              createdAt: '$createdAt',
            },
          },
        },
      },
      // 4. Lookup the customer details from users collection
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'customer_info',
        },
      },
      {
        $unwind: '$customer_info',
      },
      // 5. Project the needed fields
      {
        $project: {
          _id: 1,
          username: '$customer_info.username',
          // No email or phone (see common/utils/customer-privacy.ts); the
          // name is shortened below.
          full_name: '$customer_info.full_name',
          firstName: '$customer_info.firstName',
          lastName: '$customer_info.lastName',
          profile_picture: '$customer_info.profile_picture',
          status: '$customer_info.status',
          gender: '$customer_info.gender',
          body_type_classification: '$customer_info.body_type_classification',
          total_orders: 1,
          tailored: 1,
          // Limit the orders array to ordersLimit
          orders: { $slice: ['$orders', ordersLimit] },
          // Get the default active measurement (first one that is active, or just the first)
          default_measurement: {
            $let: {
              vars: {
                activeMeasurements: {
                  $filter: {
                    input: { $ifNull: ['$customer_info.measurementSets', []] },
                    as: 'm',
                    cond: { $eq: ['$$m.active', true] },
                  },
                },
              },
              in: {
                $cond: {
                  if: { $gt: [{ $size: '$$activeMeasurements' }, 0] },
                  then: { $arrayElemAt: ['$$activeMeasurements', 0] },
                  else: null,
                },
              },
            },
          },
        },
      },
      // 6. Sort by total orders (or can sort by newest first depending on preference, here total_orders)
      {
        $sort: { total_orders: -1 as const },
      },
      // 7. Facet for pagination
      {
        $facet: {
          metadata: [{ $count: 'total' }],
          data: [{ $skip: skip }, { $limit: limit }],
        },
      },
    ];

    const result = await this.orderModel.aggregate(pipeline);
    const total = result[0]?.metadata[0]?.total || 0;
    const rows: any[] = result[0]?.data || [];
    const data = rows.map(({ body_type_classification, tailored, ...row }) => {
      // Measurements are for making to fit: a customer who only bought stock
      // pieces or fabric from this vendor keeps them private. Weight and the
      // other estimate inputs never leave the customer's profile.
      const set = tailored ? row.default_measurement : null;
      const default_measurement = set
        ? {
            name: set.name,
            unit: set.unit,
            measurements: set.measurements,
            tailoring_meta: set.tailoring_meta ?? null,
            method: setMethod(set),
            createdAt: set.createdAt ?? null,
            updated_at: set.updated_at ?? set.createdAt ?? null,
            active: set.active,
          }
        : null;
      const { firstName, lastName, username, ...rest } = row;
      const who = customerForVendor({
        _id: row._id,
        full_name: row.full_name,
        firstName,
        lastName,
        username,
      });
      return {
        ...rest,
        full_name: who.full_name ?? '',
        ...(who.username && { username: who.username }),
        default_measurement,
        body_type: tailored
          ? vendorBodyType(body_type_classification, set, row.gender)
          : null,
      };
    });

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  // Single customer's order stats with THIS vendor — avoids paging the whole
  // /business/customers list just to show "N orders with you" on an order.
  async getVendorCustomerStats(businessId: string, customerId: string) {
    const businessObjectId = new Types.ObjectId(businessId);
    const customerObjectId = new Types.ObjectId(customerId);

    const [row] = await this.orderModel.aggregate([
      {
        $match: {
          customer: customerObjectId,
          'items.business': businessObjectId,
        },
      },
      {
        $group: {
          _id: '$customer',
          total_orders: { $sum: 1 },
          total_spent: { $sum: { $ifNull: ['$total', 0] } },
          last_order_at: { $max: '$createdAt' },
        },
      },
    ]);

    return {
      data: {
        customer: customerId,
        total_orders: row?.total_orders ?? 0,
        total_spent: row?.total_spent ?? 0,
        last_order_at: row?.last_order_at ?? null,
      },
    };
  }

  async getVendorCustomerWishlist(businessId: string, customerId: string) {
    const customer = await this.userModel.findById(customerId).select('wishlist').populate({
      path: 'wishlist',
      match: { business: new Types.ObjectId(businessId) }
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    // Filter out nulls (products that didn't match the business filter)
    return (customer.wishlist || []).filter(item => item !== null);
  }

  /**
   * Get customer demographics for a vendor:
   * - Top customer locations (from shipping addresses)
   * - Gender / wears_preference distribution
   * - Total unique customers
   */
  async getCustomerDemographics(businessId: string) {
    const businessObjectId = new Types.ObjectId(businessId);

    // 1. Get unique customer IDs who have ordered from this vendor
    const customerAgg = await this.orderModel.aggregate([
      { $match: { 'items.business': businessObjectId } },
      { $group: { _id: '$customer' } },
    ]);

    const customerIds = customerAgg.map((c) => c._id);
    const totalCustomers = customerIds.length;

    if (totalCustomers === 0) {
      return {
        totalCustomers: 0,
        repeatCustomers: 0,
        favoriteProduct: null,
        topLocations: [],
        genderDistribution: [],
        wearsDistribution: [],
        ageGenderDistribution: [],
      };
    }

    // 2. Lookup customer details for gender/wears/dob
    const users = await this.userModel
      .find({ _id: { $in: customerIds } })
      .select('gender wears_preference dob')
      .lean();

    // Both fields are stored as-entered ('Male', 'man', 'WOMEN'...), so raw
    // grouping splits one intent across several chart segments. Normalise to
    // canonical labels; anything unrecognised keeps its own (lowercased)
    // label rather than being hidden.
    const normalizeGender = (raw: unknown): string => {
      const v = String(raw ?? '').trim().toLowerCase();
      if (!v) return 'unspecified';
      if (/^(m|male|man|men)$/.test(v)) return 'male';
      if (/^(f|female|woman|women)$/.test(v)) return 'female';
      return v;
    };
    const normalizeWears = (raw: unknown): string => {
      const v = String(raw ?? '').trim().toLowerCase();
      if (!v) return 'unspecified';
      if (/^(m|male|man|men|mens|men's|menswear|men's wear)$/.test(v)) {
        return "men's wear";
      }
      if (/^(f|female|woman|women|womens|women's|womenswear|women's wear)$/.test(v)) {
        return "women's wear";
      }
      if (/^(both|unisex|all|everything)$/.test(v)) return 'both';
      return v;
    };

    // Gender distribution
    const genderMap: Record<string, number> = {};
    for (const user of users) {
      const gender = normalizeGender((user as any).gender);
      genderMap[gender] = (genderMap[gender] || 0) + 1;
    }
    const genderDistribution = Object.entries(genderMap).map(([label, value]) => ({
      label,
      value,
    }));

    // Wears preference distribution
    const wearsMap: Record<string, number> = {};
    for (const user of users) {
      const pref = normalizeWears((user as any).wears_preference);
      wearsMap[pref] = (wearsMap[pref] || 0) + 1;
    }
    const wearsDistribution = Object.entries(wearsMap).map(([label, value]) => ({
      label,
      value,
    }));

    // 3. Top locations from shipping addresses on orders
    const locationAgg = await this.orderModel.aggregate([
      { $match: { 'items.business': businessObjectId } },
      {
        $project: {
          state: '$address.state',
          city: '$address.city',
          customer: 1,
        },
      },
      // Group by customer to avoid counting repeat orders
      {
        $group: {
          _id: '$customer',
          state: { $first: '$state' },
          city: { $first: '$city' },
        },
      },
      // Now group by state to count unique customers per location
      {
        $group: {
          _id: { $ifNull: ['$state', 'Unknown'] },
          customerCount: { $sum: 1 },
        },
      },
      { $sort: { customerCount: -1 } },
      { $limit: 10 },
    ]);

    const topLocations = locationAgg.map((loc) => ({
      location: loc._id,
      customerCount: loc.customerCount,
      percentage: Math.round((loc.customerCount / totalCustomers) * 100),
    }));

    // 4. Age × Gender distribution (for the demographics bar chart)
    const AGE_BUCKETS = [
      { label: '0 - 5', min: 0, max: 5 },
      { label: '6 - 12', min: 6, max: 12 },
      { label: '13 - 18', min: 13, max: 18 },
      { label: '19 - 23', min: 19, max: 23 },
      { label: '24 - 28', min: 24, max: 28 },
      { label: '29 - 33', min: 29, max: 33 },
      { label: '34 - 39', min: 34, max: 39 },
      { label: '40 - 45', min: 40, max: 45 },
      { label: '46 - 50', min: 46, max: 50 },
      { label: '51 - 55', min: 51, max: 55 },
      { label: '56 - 60', min: 56, max: 60 },
      { label: '60 - 70+', min: 61, max: 200 },
    ];

    const ageGenderDistribution = AGE_BUCKETS.map((bucket) => ({
      age: bucket.label,
      male: 0,
      female: 0,
    }));

    const now = new Date();
    for (const user of users) {
      const dob = (user as any).dob;
      if (!dob) continue;
      const birthDate = new Date(dob);
      const age = Math.floor((now.getTime() - birthDate.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
      const gender = ((user as any).gender || '').toLowerCase();

      const bucketIdx = AGE_BUCKETS.findIndex((b) => age >= b.min && age <= b.max);
      if (bucketIdx === -1) continue;

      if (gender === 'male') {
        ageGenderDistribution[bucketIdx].male++;
      } else if (gender === 'female') {
        ageGenderDistribution[bucketIdx].female++;
      }
    }

    // 5. Repeat customers and the customer favourite, from real orders only
    // (the vendorOrderScope rule: paid, not a fabric reservation), so an
    // abandoned checkout never makes someone a "repeat" customer.
    const paidScope = {
      'items.business': businessObjectId,
      type: { $ne: 'reservation' },
      payment_status: { $ne: 'unpaid' },
    };
    const [repeatAgg, favouriteAgg] = await Promise.all([
      this.orderModel.aggregate([
        { $match: paidScope },
        { $group: { _id: '$customer', orders: { $sum: 1 } } },
        { $match: { orders: { $gt: 1 } } },
        { $count: 'n' },
      ]),
      // The product in the most orders (an item rejected by the vendor doesn't count).
      this.orderModel.aggregate([
        { $match: paidScope },
        { $unwind: '$items' },
        {
          $match: {
            'items.business': businessObjectId,
            'items.product': { $ne: null },
            'items.rejected': { $ne: true },
          },
        },
        { $group: { _id: '$items.product', orders: { $addToSet: '$_id' } } },
        { $project: { orders: { $size: '$orders' } } },
        { $sort: { orders: -1 } },
        { $limit: 1 },
        { $lookup: { from: 'products', localField: '_id', foreignField: '_id', as: 'product' } },
        { $unwind: '$product' },
        {
          $project: {
            orders: 1,
            name: { $ifNull: ['$product.clothing.name', { $ifNull: ['$product.fabric.name', '$product.accessory.name'] }] },
          },
        },
      ]),
    ]);
    const repeatCustomers: number = repeatAgg[0]?.n ?? 0;
    const fav = favouriteAgg[0];
    const favoriteProduct = fav?.name ? { name: String(fav.name), orders: fav.orders as number } : null;

    return {
      totalCustomers,
      repeatCustomers,
      favoriteProduct,
      topLocations,
      genderDistribution,
      wearsDistribution,
      ageGenderDistribution,
    };
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The contact Shipbubble gets when it checks a store address: the store's
 * email and phone, else the owner's. A missing or malformed email made the
 * check fail with "valid email" on a new store's first save.
 */
export function addressContact(
  business: { business_email?: string; business_phone_number?: string },
  owner?: { email?: string; phone_number?: string },
): { email?: string; phone: string } {
  const valid = (e?: string) => {
    const v = (e ?? '').trim();
    return EMAIL_RE.test(v) ? v : undefined;
  };
  const phone = (business.business_phone_number || owner?.phone_number || '').trim();
  return {
    email: valid(business.business_email) ?? valid(owner?.email),
    phone,
  };
}
