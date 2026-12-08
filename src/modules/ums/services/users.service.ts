import { readFitNotes } from '../../../common/utils/fit-notes';
import { ADMIN_COUNTED_ORDER, IS_ADMIN_COUNTED_ORDER } from '../../orders/admin-order-scope';
import {
  BadRequestException,
  Injectable,
  Inject,
  Logger,
  NotFoundException,
  ConflictException,
  HttpException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import {
  MeasurementCorrection,
  MeasurementCorrectionDocument,
} from '../../measurement/corrections/measurement-correction.schema';
import {
  CorrectionInput,
  CorrectionSource,
  correctionEntries,
  estimatedOnly,
} from '../../measurement/corrections/measurement-corrections';
import { Model, Types } from 'mongoose';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcrypt';
import { UserDocument, User, UserType } from '../schemas';
import { MailService } from '../../notifications/mail/mail.service';
import { Address, AddressDocument } from '../schemas/address.schema';
import {
  Business,
  BusinessDocument,
} from '../../business/schemas/business.schema';
import { AddressDto } from '../dto/address.dto';
import { LogisticsService } from 'src/modules/logistics/logistics.service';
import { Utils } from 'src/common/utils/pagination';
import { percentageChange } from 'src/common/utils/percentageChange';
import {
  type CustomerStatus,
} from '../dto/customer-status.dto';
import { Order, OrderDocument } from 'src/modules/orders/schemas/orders.schema';
import { Wallet, WalletDocument } from 'src/modules/wallets/schema/wallet.schema';
import { Token, TokenDocument } from 'src/modules/wallets/schema/token.schema';
import {
  Product,
  ProductDocument,
} from 'src/modules/products/schemas/product.schema';
import {
  FabricReservation,
  FabricReservationDocument,
} from 'src/modules/fabric-reservation/schemas/fabric-reservation.schema';
import type { AdminCustomerDetailDto } from 'src/modules/platform/dto/admin-customer-detail.dto';
import type { AdminCustomerMeasurementsDto } from 'src/modules/platform/dto/admin-customer-measurements.dto';
import type { AdminCustomerReviewsPageDto } from 'src/modules/platform/dto/admin-customer-reviews.dto';
import { AddMeasurementSetDto, UpdateMeasurementSetDto } from 'src/modules/measurement/dto/user-measurement.dto';
import { UpdateUserDto } from '../dto/users.dto';
import {
  FULL_ACCESS_ROLES,
  allConsolePermissionNames,
} from '../../../common/access/console-access';
import {
  isVendorOwner,
  vendorAreasFor,
} from '../../../common/access/vendor-access';
import { classifyBodyType, CLASSIFIER_VERSION } from 'src/common/utils/body-type-classifier';
import { SizeGuideService } from 'src/modules/size-guide/size-guide.service';
import { customerVisibleModeration } from '../../products/customer-visibility';

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Business.name)
    private readonly businessModel: Model<BusinessDocument>,
    @InjectModel(Address.name)
    private readonly addressModel: Model<AddressDocument>,
    // Read-only: the customers list joins each row's order count and last
    // order date, and the page's stat cards count buyers, locations and the
    // most-ordered product.
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    // Read-only, all four: the admin customer detail header reads a wallet
    // balance, a token balance, the reservations they organised and the
    // product ratings they authored. Nothing here writes to them.
    @InjectModel(Wallet.name)
    private readonly walletModel: Model<WalletDocument>,
    @InjectModel(Token.name)
    private readonly tokenModel: Model<TokenDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(FabricReservation.name)
    private readonly fabricReservationModel: Model<FabricReservationDocument>,
    private readonly mailService: MailService,
    private readonly logisticService: LogisticsService,
    @Inject(forwardRef(() => SizeGuideService))
    private readonly sizeGuideService: SizeGuideService,
    @Optional()
    @InjectModel(MeasurementCorrection.name)
    private readonly correctionModel?: Model<MeasurementCorrectionDocument>,
  ) {}

  /**
   * Keep the pairs where a number we had was replaced by a better one
   * (measurement/corrections). Profile edits keep only replaced estimates.
   * Never fails the caller: the log is for learning, not for the order.
   */
  async recordMeasurementCorrections(input: CorrectionInput): Promise<number> {
    if (!this.correctionModel) return 0;
    try {
      let entries = correctionEntries(input);
      if (input.source === 'profile_edit') entries = estimatedOnly(entries);
      if (!entries.length) return 0;
      await this.correctionModel.insertMany(
        entries.map((e) => ({
          ...e,
          user: new Types.ObjectId(e.user),
          order: e.order ? new Types.ObjectId(e.order) : null,
          business: e.business ? new Types.ObjectId(e.business) : null,
        })),
      );
      return entries.length;
    } catch (e: any) {
      this.logger.warn(`Recording measurement corrections failed: ${e?.message}`);
      return 0;
    }
  }

  async fetchCustomers(
    page = 1,
    size = 10,
    filters?: {
      search?: string;
      state?: string;
      city?: string;
      gender?: string;
      startDate?: string;
      endDate?: string;
      status?: string;
      businessId?: string;
    },
  ) {
    const query: any = { type: UserType.CUSTOMER };

    // "This vendor's customers" = whoever has actually bought from them, which
    // only the orders collection knows. Paid, non-cancelled orders only: an
    // abandoned checkout never made someone a customer.
    if (filters?.businessId && Types.ObjectId.isValid(filters.businessId)) {
      const buyerIds = await this.orderModel.distinct('customer', {
        'items.business': new Types.ObjectId(filters.businessId),
        payment_status: 'paid',
        status: { $ne: 'cancelled' },
      });
      query._id = { $in: buyerIds };
    }

    if (filters?.search) {
      // The User schema has `full_name`, `username` and `phone_number`. This
      // used to search first_name / last_name / phone — none of which exist on
      // the document — so a search by name or phone always came back empty and
      // only the email clause ever matched.
      //
      // Escaped: a phone search for "+234..." would otherwise be an invalid
      // pattern, and "." would match any character.
      const s = filters.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(s, 'i');
      query.$or = [
        { full_name: rx },
        { username: rx },
        { email: rx },
        { phone_number: rx },
      ];
    }

    if (filters?.state) {
      query['address.state'] = new RegExp(`^${filters.state}$`, 'i');
    }

    if (filters?.city) {
      query['address.city'] = new RegExp(`^${filters.city}$`, 'i');
    }

    if (filters?.gender) {
      query.gender = filters.gender;
    }

    if (filters?.status) {
      query.status = filters.status;
    }

    if (filters?.startDate || filters?.endDate) {
      query.createdAt = {};
      if (filters.startDate) {
        query.createdAt.$gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        query.createdAt.$lte = new Date(filters.endDate);
      }
    }

    const { take, skip } = await Utils.getPagination(page, size);

    const [rows, count, summary] = await Promise.all([
      // `.lean()`: the order stats below are attached to each row, and
      // properties set on a Mongoose document are not serialised.
      this.userModel
        .find(query)
        .skip(skip)
        .limit(take)
        .sort({ createdAt: -1 })
        .lean(),
      this.userModel.countDocuments(query),
      this.getCustomerSummary(),
    ]);

    const withOrders = await this.attachOrderStats(rows);
    const paging = await Utils.getPagingData(
      { count, rows: withOrders },
      page,
      size,
    );

    return { ...paging, summary };
  }

  /**
   * Order count and last-order date for the customers on this page.
   *
   * One aggregation over the page's ids, not one per row: the table shows both
   * columns for every customer and an N+1 here would be a query per row.
   */
  private async attachOrderStats<T extends { _id: unknown }>(
    rows: T[],
  ): Promise<(T & { total_orders: number; last_order_at: Date | null })[]> {
    if (!rows.length) return [];

    const ids = rows.map((row) => new Types.ObjectId(String(row._id)));
    const stats = await this.orderModel.aggregate<{
      _id: Types.ObjectId;
      total_orders: number;
      last_order_at: Date;
    }>([
      // Paid orders only (admin-order-scope.ts): an abandoned checkout is not an order.
      { $match: { ...ADMIN_COUNTED_ORDER, customer: { $in: ids } } },
      {
        $group: {
          _id: '$customer',
          total_orders: { $sum: 1 },
          last_order_at: { $max: '$createdAt' },
        },
      },
    ]);

    const byCustomer = new Map(
      stats.map((stat) => [String(stat._id), stat] as const),
    );

    return rows.map((row) => {
      const stat = byCustomer.get(String(row._id));
      // 0 and null, not undefined: a customer who has never ordered has zero
      // orders, which is a fact. The table would render undefined as a dash and
      // imply the figure is unknown.
      return {
        ...row,
        total_orders: stat?.total_orders ?? 0,
        last_order_at: stat?.last_order_at ?? null,
      };
    });
  }

  /**
   * Set a customer's account state (admin).
   *
   * Sign-in matches on `status: 'active'`, so this is what actually locks an
   * account out rather than a cosmetic flag.
   *
   * Scoped to customers on purpose: the same collection holds vendors and
   * platform staff, and an admin suspending themselves — or a vendor, through a
   * route the console never meant to reach — is a foot-gun worth closing here
   * rather than trusting the caller to avoid.
   */
  async setCustomerStatus(customerId: string, status: CustomerStatus) {
    if (!Types.ObjectId.isValid(customerId)) {
      throw new BadRequestException('Invalid customer id');
    }

    const updated = await this.userModel
      .findOneAndUpdate(
        { _id: customerId, type: UserType.CUSTOMER },
        { $set: { status } },
        { new: true },
      )
      .lean();

    if (!updated) throw new NotFoundException('Customer not found');
    return updated;
  }

  /**
   * Permanently remove a customer (admin).
   *
   * Refuses when the customer has orders. Their `customer` reference would
   * dangle, and the admin order list populates it — so every one of their past
   * orders would render an unattributable buyer, and the platform's revenue
   * history would lose the person it belongs to. Suspending achieves the same
   * lock-out without destroying that history, so the error says so.
   *
   * This is a hard delete, kept for what it is genuinely for: spam and test
   * accounts that never transacted.
   */
  async deleteCustomer(customerId: string) {
    if (!Types.ObjectId.isValid(customerId)) {
      throw new BadRequestException('Invalid customer id');
    }

    const customer = await this.userModel
      .findOne({ _id: customerId, type: UserType.CUSTOMER })
      .lean();
    if (!customer) throw new NotFoundException('Customer not found');

    const orders = await this.orderModel.countDocuments({
      customer: new Types.ObjectId(customerId),
    });
    if (orders > 0) {
      throw new ConflictException(
        `This customer has ${orders} order${orders === 1 ? '' : 's'}. Deleting them would leave those orders without a buyer — suspend the account instead.`,
      );
    }

    await this.userModel.deleteOne({ _id: customerId });
    return { deleted: true, id: customerId };
  }

  /**
   * Everything the admin console's customer detail header shows, for one
   * customer.
   *
   * snake_case keys throughout, matching every other endpoint here — the admin
   * app reads them verbatim.
   *
   * Counts and money are numbers, 0 included: "no orders yet" is a fact about
   * this person, and a null would make the console render a dash and claim the
   * figure is unknown. Only a genuinely absent value (a last name `full_name`
   * does not carry, a sign-in that predates `last_login_at`) is null.
   *
   * The eight reads below are independent, so they go out together rather than
   * turning one page load into eight sequential round trips.
   */
  async getCustomerDetail(customerId: string): Promise<AdminCustomerDetailDto> {
    // A 404 rather than a 400 for a malformed id: from the console's side an
    // id that does not resolve to a customer is the same situation either way,
    // and the alternative is a CastError 500 from inside the aggregation.
    if (!Types.ObjectId.isValid(customerId)) {
      throw new NotFoundException('Customer not found');
    }

    const _id = new Types.ObjectId(customerId);

    const customer = await this.userModel
      .findOne({ _id, type: UserType.CUSTOMER })
      .lean<
        (User & {
          _id: Types.ObjectId;
          createdAt?: Date;
          // Legacy: some documents predate the separate `addresses`
          // collection and carry the address inline.
          address?: { state?: string; city?: string };
        }) | null
      >();

    if (!customer) throw new NotFoundException('Customer not found');

    const [orderStats, address, wallet, token, reservations, reviews] =
      await Promise.all([
        // One pass over their orders for all four order-derived figures.
        this.orderModel.aggregate<{
          total_orders: number;
          last_order_at: Date | null;
          lifetime_spending: number;
          total_returns: number;
        }>([
          { $match: { customer: _id } },
          {
            $group: {
              _id: null,
              // Paid orders only; returns below still see every order.
              total_orders: { $sum: { $cond: [IS_ADMIN_COUNTED_ORDER, 1, 0] } },
              last_order_at: {
                $max: { $cond: [IS_ADMIN_COUNTED_ORDER, '$createdAt', null] },
              },
              // Spend is what they actually paid for: an abandoned unpaid
              // order must not inflate their lifetime value.
              lifetime_spending: {
                $sum: {
                  $cond: [
                    { $eq: ['$payment_status', 'paid'] },
                    { $ifNull: ['$total', 0] },
                    0,
                  ],
                },
              },
              // Orders carry a refund STATE but no refunded amount, so a
              // partial refund contributes its whole order total. Documented
              // on the DTO so the console does not read this as cash returned.
              total_returns: {
                $sum: {
                  $cond: [
                    { $in: ['$refund_status', ['partial', 'refunded']] },
                    { $ifNull: ['$total', 0] },
                    0,
                  ],
                },
              },
            },
          },
        ]),

        // Default address, falling back to the most recent — read-only, unlike
        // getDefaultAddress(), which promotes the fallback to default as a
        // side effect. An admin viewing a page should not mutate the record.
        this.addressModel
          .findOne(this.customerFilter(customerId))
          .sort({ is_default: -1, createdAt: -1 })
          .select('city state')
          .lean<{ city?: string; state?: string } | null>(),

        this.walletModel
          .findOne({ customer: _id })
          .select('balance pending_balance')
          .lean<{ balance?: number; pending_balance?: number } | null>(),

        this.tokenModel
          .findOne({ customer: _id })
          .select('tokens')
          .lean<{ tokens?: number } | null>(),

        this.fabricReservationModel.countDocuments({ organizer: _id }),

        // Ratings are embedded in products.ratings[], one entry per product
        // per user, so this counts the entries this customer authored rather
        // than the products that happen to carry one.
        this.productModel.aggregate<{ reviews_count: number }>([
          { $match: { 'ratings.user': _id } },
          {
            $project: {
              authored: {
                $size: {
                  $filter: {
                    input: { $ifNull: ['$ratings', []] },
                    as: 'rating',
                    cond: { $eq: ['$$rating.user', _id] },
                  },
                },
              },
            },
          },
          { $group: { _id: null, reviews_count: { $sum: '$authored' } } },
        ]),
      ]);

    const orders = orderStats[0];

    // The schema stores one name field. Split it rather than invent two.
    const nameParts = String(customer.full_name ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    const state = address?.state ?? customer.address?.state ?? null;
    const city = address?.city ?? customer.address?.city ?? null;
    const location = [city, state].filter(Boolean).join(', ') || null;

    return {
      _id: String(customer._id),
      full_name: customer.full_name,
      first_name: nameParts[0] ?? null,
      last_name: nameParts.length > 1 ? nameParts.slice(1).join(' ') : null,
      username: customer.username ?? null,
      email: customer.email,
      phone: customer.phone_number ?? null,
      gender: customer.gender ?? null,
      status: customer.status,
      profile_picture: customer.profile_picture ?? null,
      // Always an object, so the console can read `address.state` without
      // guarding every access; the members carry the nulls.
      address: { state, city },
      location,
      created_at: customer.createdAt ?? null,
      last_login_at: customer.last_login_at ?? null,
      total_orders: orders?.total_orders ?? 0,
      last_order_at: orders?.last_order_at ?? null,
      reviews_count: reviews[0]?.reviews_count ?? 0,
      followed_vendors: customer.following_businesses?.length ?? 0,
      reserved_fabrics: reservations,
      wallet_balance: UserService.money(wallet?.balance),
      pending_balance: UserService.money(wallet?.pending_balance),
      token_balance: token?.tokens ?? 0,
      total_returns: UserService.money(orders?.total_returns),
      lifetime_spending: UserService.money(orders?.lifetime_spending),
    };
  }

  /**
   * A customer's saved body measurements and body-type classification, for the
   * admin console's "Body Measurement" panel.
   *
   * The routes under /measurements are all `@Roles(CUSTOMER)` and read the
   * caller's id from the token, so an admin hitting them got their own (empty)
   * sets. This one takes the customer from the path.
   *
   * Read-only, unlike getBodyType(), which caches a freshly computed
   * classification back onto the user document. An admin opening a panel must
   * not write to the record they are reading, so an uncached classification is
   * computed here in memory and returned unsaved — `computed_at` is null to
   * say so.
   */
  async getCustomerMeasurements(
    customerId: string,
  ): Promise<AdminCustomerMeasurementsDto> {
    // A 404 rather than a 400 for a malformed id, matching getCustomerDetail:
    // from the console's side both are "no such customer", and the alternative
    // is a CastError surfacing as a 500.
    if (!Types.ObjectId.isValid(customerId)) {
      throw new NotFoundException('Customer not found');
    }

    const customer = await this.userModel
      .findOne({
        _id: new Types.ObjectId(customerId),
        type: UserType.CUSTOMER,
      })
      .select('full_name gender measurementSets body_type_classification')
      .lean<Pick<
        User,
        'full_name' | 'gender' | 'measurementSets' | 'body_type_classification'
      > | null>();

    if (!customer) throw new NotFoundException('Customer not found');

    // Active first, so the console can open on it without scanning. Ties keep
    // insertion order, which is oldest-saved first.
    const sets = (customer.measurementSets ?? [])
      .map((set) => ({
        name: set?.name ?? 'default',
        unit: (set?.unit === 'inch' ? 'inch' : 'cm') as 'cm' | 'inch',
        active: !!set?.active,
        created_at: set?.createdAt ?? null,
        measurements: UserService.plainMeasurements(set?.measurements),
      }))
      .sort((a, b) => Number(b.active) - Number(a.active));

    const activeSet = sets[0] ?? null;

    return {
      full_name: customer.full_name,
      gender: customer.gender ?? null,
      sets,
      active_set: activeSet,
      body_type: this.readBodyType(customer, activeSet),
    };
  }

  /**
   * The cached body-type classification, or one derived from the active set
   * for this response only. Null when there is nothing to derive it from.
   */
  private readBodyType(
    customer: Pick<User, 'gender' | 'body_type_classification'>,
    activeSet: { name: string; measurements: Record<string, number> } | null,
  ): AdminCustomerMeasurementsDto['body_type'] {
    const cached = customer.body_type_classification;
    if (cached?.bodyType && this.cacheIsCurrent(cached, activeSet)) {
      return {
        type: cached.bodyType,
        confidence: cached.confidence,
        flattering_fits: cached.flattering_fits ?? [],
        avoid_fits: cached.avoid_fits ?? [],
        style_advice: cached.style_advice ?? [],
        computed_at: cached.computed_at ?? null,
        from_set: cached.from_set ?? null,
      };
    }

    if (!activeSet || !Object.keys(activeSet.measurements).length) return null;

    const result = classifyBodyType(activeSet.measurements, customer.gender);
    return {
      type: result.bodyType,
      confidence: result.confidence,
      flattering_fits: result.flattering_fits,
      avoid_fits: result.avoid_fits,
      style_advice: result.styleAdvice,
      // Null because nothing was stored: this was worked out for this response.
      computed_at: null,
      from_set: activeSet.name,
    };
  }

  /**
   * The reviews this customer WROTE — what the `reviews_count` on their detail
   * header counts.
   *
   * Ratings are embedded in `products.ratings[]`, one entry per product per
   * user, so there is no reviews collection to page: this unwinds the array and
   * keeps only this customer's entries. The second $match is not redundant —
   * the first one selects PRODUCTS this customer rated, and without the second
   * every other reviewer's rating on those products would survive the unwind.
   *
   * The summary is over their whole history, not the page: the distribution
   * bars describe the customer, and would otherwise move as the reader pages.
   */
  async getCustomerReviews(
    customerId: string,
    page = 1,
    size = 20,
    sortBy: 'recent' | 'highest' | 'lowest' = 'recent',
  ): Promise<AdminCustomerReviewsPageDto> {
    if (!Types.ObjectId.isValid(customerId)) {
      throw new NotFoundException('Customer not found');
    }

    const _id = new Types.ObjectId(customerId);
    const currentPage = Math.max(1, Math.floor(Number(page) || 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(size) || 20)));

    // Ratings carry no timestamp, so "recent" sorts by the subdocument's
    // ObjectId — generated when the rating was pushed, which is the same thing.
    const sortStage: Record<string, 1 | -1> =
      sortBy === 'highest'
        ? { 'ratings.value': -1 }
        : sortBy === 'lowest'
          ? { 'ratings.value': 1 }
          : { 'ratings._id': -1 };

    // Whichever variant this product is. A product is exactly one of the three.
    const productName = {
      $ifNull: [
        '$clothing.name',
        { $ifNull: ['$fabric.name', '$accessory.name'] },
      ],
    };
    // `<array>.url` maps the field across the array, so this is the list of
    // urls; the projection below takes the first.
    const productImageUrls = {
      $ifNull: [
        '$clothing.images.url',
        {
          $ifNull: [
            '$fabric.images.url',
            { $ifNull: ['$accessory.images.url', []] },
          ],
        },
      ],
    };

    const [result] = await this.productModel.aggregate<{
      reviews: AdminCustomerReviewsPageDto['reviews'];
      summary: Record<string, number>[];
    }>([
      { $match: { 'ratings.user': _id } },
      { $unwind: '$ratings' },
      // Keeps THEIR ratings, not every rating on a product they happened to
      // review.
      { $match: { 'ratings.user': _id } },
      {
        $lookup: {
          from: 'businesses',
          localField: 'business',
          foreignField: '_id',
          as: 'business_info',
        },
      },
      {
        $unwind: { path: '$business_info', preserveNullAndEmptyArrays: true },
      },
      { $sort: sortStage },
      {
        $facet: {
          reviews: [
            { $skip: (currentPage - 1) * pageSize },
            { $limit: pageSize },
            {
              $project: {
                _id: 0,
                product_id: { $toString: '$_id' },
                product_name: productName,
                product_kind: '$kind',
                // `images.url` on an array yields the urls; first one or null.
                product_image: {
                  $ifNull: [{ $arrayElemAt: [productImageUrls, 0] }, null],
                },
                vendor_name: { $ifNull: ['$business_info.business_name', null] },
                rating: '$ratings.value',
                comment: { $ifNull: ['$ratings.comment', null] },
                // Legacy entries saved before subdocument ids get null rather
                // than a $toDate failure on the whole pipeline.
                created_at: {
                  $cond: [
                    { $eq: [{ $type: '$ratings._id' }, 'objectId'] },
                    { $toDate: '$ratings._id' },
                    null,
                  ],
                },
              },
            },
          ],
          summary: [
            {
              $group: {
                _id: null,
                total_reviews: { $sum: 1 },
                average_rating: { $avg: '$ratings.value' },
                five_star: {
                  $sum: { $cond: [{ $eq: ['$ratings.value', 5] }, 1, 0] },
                },
                four_star: {
                  $sum: { $cond: [{ $eq: ['$ratings.value', 4] }, 1, 0] },
                },
                three_star: {
                  $sum: { $cond: [{ $eq: ['$ratings.value', 3] }, 1, 0] },
                },
                two_star: {
                  $sum: { $cond: [{ $eq: ['$ratings.value', 2] }, 1, 0] },
                },
                one_star: {
                  $sum: { $cond: [{ $eq: ['$ratings.value', 1] }, 1, 0] },
                },
              },
            },
          ],
        },
      },
    ]);

    const raw = (result?.summary as unknown as Record<string, number>[])?.[0];
    const summary = {
      total_reviews: raw?.total_reviews ?? 0,
      // One decimal, like every other average this backend prints.
      average_rating: Math.round((raw?.average_rating ?? 0) * 10) / 10,
      five_star: raw?.five_star ?? 0,
      four_star: raw?.four_star ?? 0,
      three_star: raw?.three_star ?? 0,
      two_star: raw?.two_star ?? 0,
      one_star: raw?.one_star ?? 0,
    };

    return {
      summary,
      reviews: result?.reviews ?? [],
      pagination: {
        page: currentPage,
        size: pageSize,
        total: summary.total_reviews,
        pages: Math.ceil(summary.total_reviews / pageSize),
      },
    };
  }

  /**
   * Measurements are a Mongoose Map. `.lean()` hands one back as a real Map on
   * some driver versions and as a plain object on others, so normalise both
   * and drop anything that is not a usable number.
   */
  private static plainMeasurements(
    measurements: unknown,
  ): Record<string, number> {
    const entries =
      measurements instanceof Map
        ? Array.from(measurements.entries())
        : Object.entries((measurements ?? {}) as Record<string, unknown>);

    return entries.reduce<Record<string, number>>((acc, [key, value]) => {
      const n = Number(value);
      if (Number.isFinite(n)) acc[key] = n;
      return acc;
    }, {});
  }

  /**
   * A money figure the console can print: never null, never a float artefact
   * of summing kobo-precision totals.
   */
  private static money(value: number | null | undefined): number {
    return Math.round((Number(value) || 0) * 100) / 100;
  }

  /** How far back the customer stat cards' percentage badges compare. */
  private static readonly CUSTOMER_TREND_DAYS = 30;

  /**
   * Whole-collection figures for the customers page's four stat cards.
   *
   * Unfiltered on purpose: the cards describe the customer base, so they must
   * not move as the reader searches or pages the table.
   */
  private async getCustomerSummary() {
    const days = UserService.CUSTOMER_TREND_DAYS;
    const now = Date.now();
    const current = { $gte: new Date(now - days * 86_400_000) };
    const previous = {
      $gte: new Date(now - 2 * days * 86_400_000),
      $lt: new Date(now - days * 86_400_000),
    };
    const isCustomer = { type: UserType.CUSTOMER };

    const [
      totalCustomers,
      totalCurrent,
      totalPrevious,
      buyers,
      buyersCurrent,
      buyersPrevious,
      topLocation,
      favourite,
    ] = await Promise.all([
      this.userModel.countDocuments(isCustomer),
      this.userModel.countDocuments({ ...isCustomer, createdAt: current }),
      this.userModel.countDocuments({ ...isCustomer, createdAt: previous }),
      // "Unique" customers are the ones who have actually bought something, as
      // opposed to the registered accounts counted above.
      // Paid orders only (admin-order-scope.ts): an abandoned checkout is not a purchase.
      this.orderModel.distinct('customer', ADMIN_COUNTED_ORDER),
      this.orderModel.distinct('customer', { ...ADMIN_COUNTED_ORDER, createdAt: current }),
      this.orderModel.distinct('customer', { ...ADMIN_COUNTED_ORDER, createdAt: previous }),
      // Location comes from the ORDER's shipping state: a user's profile
      // address is almost always unset. Counts distinct customers per state, so
      // one customer ordering ten times does not make their state the busiest.
      this.orderModel.aggregate<{ _id: string; count: number }>([
        { $match: ADMIN_COUNTED_ORDER },
        {
          $group: {
            _id: {
              $let: {
                vars: {
                  s: { $trim: { input: { $ifNull: ['$address.state', ''] } } },
                },
                in: { $cond: [{ $eq: ['$$s', ''] }, null, '$$s'] },
              },
            },
            customers: { $addToSet: '$customer' },
          },
        },
        { $match: { _id: { $ne: null } } },
        { $project: { count: { $size: '$customers' } } },
        { $sort: { count: -1 } },
        { $limit: 1 },
      ]),
      // The product customers order most, by units.
      this.orderModel.aggregate<{ name: string | null; totalOrdered: number }>([
        { $match: ADMIN_COUNTED_ORDER },
        { $unwind: '$items' },
        {
          $group: {
            _id: '$items.product',
            totalOrdered: {
              $sum: {
                $add: [
                  { $sum: '$items.color_variant_selections.quantity' },
                  { $sum: '$items.fabric_selections.quantity' },
                  { $sum: '$items.accessory_selections.quantity' },
                ],
              },
            },
          },
        },
        { $sort: { totalOrdered: -1 } },
        { $limit: 1 },
        {
          $lookup: {
            from: 'products',
            localField: '_id',
            foreignField: '_id',
            as: 'product',
          },
        },
        { $unwind: '$product' },
        {
          $project: {
            _id: 0,
            totalOrdered: 1,
            // Products are polymorphic on `kind`; the name lives under the
            // kind-specific subdocument, never at the top level.
            name: {
              $ifNull: [
                '$product.clothing.name',
                {
                  $ifNull: [
                    '$product.accessory.name',
                    { $ifNull: ['$product.fabric.name', null] },
                  ],
                },
              ],
            },
          },
        },
      ]),
    ]);

    const location = topLocation[0];
    const top = favourite[0];

    return {
      total_customers: totalCustomers,
      unique_customers: buyers.length,
      top_location: location
        ? { label: location._id, customers: location.count }
        : null,
      // Null rather than a placeholder name when nothing has been ordered.
      favourite_product:
        top && top.totalOrdered > 0
          ? { name: top.name, units: top.totalOrdered }
          : null,
      changes: {
        period_days: days,
        total_customers: percentageChange(totalCurrent, totalPrevious),
        unique_customers: percentageChange(
          buyersCurrent.length,
          buyersPrevious.length,
        ),
      },
    };
  }

  /**
   * Find user by ID
   */
  async findById(userId: string): Promise<UserDocument> {
    const user = await this.userModel
      .findById(userId)
      // .populate('role')
      .populate('business');

    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  /**
   * Find user by email
   */
  async findByEmail(email: string): Promise<UserDocument | null> {
    return this.userModel
      .findOne({ email })
      .populate('role')
      .populate('business');
  }

  /**
   * Find user by phone number
   */
  async findByPhoneNumber(phoneNumber: string): Promise<UserDocument | null> {
    return this.userModel.findOne({ phoneNumber });
  }

  /**
   * Find user by email verification token
   */
  async findByEmailVerificationToken(token: string): Promise<UserDocument> {
    const user = await this.userModel.findOne({
      emailVerificationToken: token,
      emailVerificationExpires: { $gt: new Date() },
    });

    if (!user) {
      throw new BadRequestException('Invalid or expired verification token');
    }
    return user;
  }

  /**
   * Check if email exists
   */
  async emailExists(email: string): Promise<boolean> {
    const user = await this.userModel.findOne({ email });
    return !!user;
  }

  /**
   * Check if phone number exists
   */
  async phoneNumberExists(phoneNumber: string): Promise<boolean> {
    const user = await this.userModel.findOne({ phoneNumber });
    return !!user;
  }

  /**
   * Create user
   */
  async create(userData: User): Promise<UserDocument> {
    try {
      const user = new this.userModel(userData);
      return await user.save();
    } catch (error: any) {
      this.logger.error('User creation failed', error.stack);
      if (error.code === 11000) {
        throw new ConflictException(
          'User with this email or phone already exists',
        );
      }
      throw new ConflictException('User creation failed');
    }
  }

  /**
   * Update user
   */
  async update(
    userId: string,
    updateData: Partial<User>,
  ): Promise<UserDocument> {
    const user = await this.userModel
      .findByIdAndUpdate(userId, { $set: updateData }, { new: true })
      .populate('role')
      .populate('business');

    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  /**
   * Update user with MongoDB operators
   */
  async updateWithOperators(
    userId: string,
    updateData: any,
  ): Promise<UserDocument> {
    const user = await this.userModel
      .findByIdAndUpdate(userId, updateData, { new: true })
      .populate('role')
      .populate('business');

    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  /**
   * Update email verification token
   */
  async updateVerificationToken(
    userId: string,
    token: string,
    expires: Date,
  ): Promise<UserDocument> {
    return this.updateWithOperators(userId, {
      $set: {
        emailVerificationToken: token,
        emailVerificationExpires: expires,
        lastVerificationEmailSent: new Date(),
      },
      $inc: { verificationEmailAttempts: 1 },
    });
  }

  async deleteUser(userId: string) {
    return this.userModel.findByIdAndDelete(userId);
  }

  /**
   * Update user profile
   */
  async updateProfile(userId: string, dto: UpdateUserDto) {
    try {
      const data = await this.userModel.findByIdAndUpdate(
        userId,
        { $set: dto },
        { new: true },
      );
      // The body type depends on gender as much as on the tape: the same
      // numbers read "athletic" on a man and "inverted triangle" on a woman.
      if (data && dto.gender !== undefined) {
        const activeSet = (data.measurementSets || []).find((s) => s.active);
        if (activeSet) {
          await this.recomputeBodyType(data, {
            name: activeSet.name,
            measurements: this.plainMeasurements(activeSet.measurements),
          });
          await data.save();
        }
      }
      return data?.toJSON();
    } catch (error) {
      // MongoDB duplicate key error (E11000) — username already taken
      if (error?.code === 11000 && error?.keyPattern?.username) {
        throw new HttpException('Username already taken', 409);
      }
      throw error;
    }
  }

  /**
   * Change password
   */
  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const user = await this.userModel
      .findById(userId)
      .select('+hashed_password');

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.hashed_password) {
      // Provider-only account: there is no current password to verify, and
      // no password to change. Setting a first one is a separate flow.
      throw new BadRequestException(
        'This account signs in with Google and has no password to change.',
      );
    }

    const validCurrentPassword = await bcrypt.compare(
      currentPassword,
      user.hashed_password,
    );
    if (!validCurrentPassword) {
      throw new BadRequestException('Current password is incorrect');
    }

    user.hashed_password = await bcrypt.hash(newPassword, 10);
    await user.save();

    // Send notification email
    try {
      await this.mailService.sendPasswordUpdatedEmail(
        user.email,
        user.full_name,
      );
    } catch (error) {
      this.logger.error('Failed to send password updated email:', error);
    }
  }

  /**
   * Set password reset token
   */
  async setPasswordResetToken(
    email: string,
    resetToken: string,
    expireAt: Date,
  ): Promise<UserDocument | null> {
    return this.userModel.findOneAndUpdate(
      { email },
      {
        $set: {
          passwordResetCode: {
            pin: resetToken,
            expireAt,
          },
        },
      },
      { new: true },
    );
  }

  /**
   * Reset password with token
   */
  async resetPassword(token: string, newPassword: string): Promise<void> {
    const user = await this.userModel.findOne({
      'passwordResetCode.pin': token,
      'passwordResetCode.expireAt': { $gt: new Date() },
    });

    if (!user) {
      throw new BadRequestException('Invalid or expired reset token');
    }

    user.hashed_password = await bcrypt.hash(newPassword, 10);
    user.password_reset_code = undefined;
    await user.save();

    // Send success email
    try {
      await this.mailService.sendPasswordResetSuccessEmail(
        user.email,
        user.full_name,
      );
    } catch (error) {
      this.logger.error('Failed to send password reset success email:', error);
    }
  }

  /**
   * Update email verification status
   */
  async verifyEmail(userId: string): Promise<UserDocument> {
    return this.update(userId, {
      email_verified: true,
      email_verification_token: undefined,
      email_verification_expires: undefined,
      status: 'active',
      email_verified_at: new Date(),
    });
  }

  /**
   * Validate user credentials
   */
  async validateCredentials(
    email: string,
    password: string,
  ): Promise<UserDocument | null> {
    try {
      const user = await this.userModel
        .findOne({ email, status: 'active' })
        .select('+hashed_password')
        .populate('role');

      if (!user) {
        return null;
      }

      // A provider account has no password to validate against. Guard before
      // comparing: bcrypt.compare throws on undefined rather than returning
      // false.
      if (!user.hashed_password) {
        return null;
      }

      const validPassword = await bcrypt.compare(
        password,
        user.hashed_password,
      );
      return validPassword ? user : null;
    } catch (error: any) {
      this.logger.error(
        `User validation failed: ${error.message}`,
        error.stack,
      );
      return null;
    }
  }

  /**
   * Wishlist management
   */
  async addToWishlist(userId: string, productId: string): Promise<void> {
    const user = await this.findById(userId);

    if (user.wishlist?.includes(new Types.ObjectId(productId))) {
      throw new BadRequestException('Product already in wishlist');
    }

    await this.userModel.findByIdAndUpdate(userId, {
      $addToSet: { wishlist: productId },
    });
  }

  async removeFromWishlist(userId: string, productId: string): Promise<void> {
    await this.userModel.findByIdAndUpdate(userId, {
      $pull: { wishlist: productId },
    });
  }

  /**
   * A customer's wishlist, filtered to what they can actually open.
   *
   * It used to populate and return everything. The PDP applies the approval
   * gate and this did not, so a product whose vendor has since been suspended
   * - or that the vendor unpublished - stayed in the list and 404'd with
   * "Product not found" when tapped. The worst kind of error: the app told
   * them it was there.
   *
   * Same rule as assertPubliclyVisible: active, not rejected by moderation,
   * and belonging to a vendor approved to sell.
   */
  async getWishlist(userId: string): Promise<any[]> {
    const user = await this.userModel
      .findById(userId)
      .populate({
        path: 'wishlist',
        match: {
          status: 'active',
          'moderation.status': customerVisibleModeration(),
        },
      })
      .select('wishlist');

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // populate's `match` leaves non-matching entries as null, so they are
    // dropped here rather than reaching the client as holes.
    const products = ((user.wishlist as any[]) ?? []).filter(Boolean);
    if (products.length === 0) return [];

    // One query for every wishlisted vendor, not one per item.
    const sellable = await this.businessModel
      .find({
        _id: {
          $in: products
            .map((item) => (item?.business as any)?._id ?? item?.business)
            .filter(Boolean),
        },
        status: { $in: ['approved', 'verified'] },
        is_active: { $ne: false },
      })
      .select('_id')
      .lean();

    const allowed = new Set(sellable.map((b) => String(b._id)));
    return products.filter((item) => {
      const businessId = (item?.business as any)?._id ?? item?.business;
      return businessId && allowed.has(String(businessId));
    });
  }

  /**
   * Sanitize user object - remove sensitive fields
   */
  sanitizeUser(user: UserDocument): any {
    const userObj = user.toObject();

    // Remove sensitive fields
    const sensitiveFields = [
      'hashed_password',
      'emailVerificationToken',
      'emailVerificationExpires',
      'refreshToken',
      'verification',
      'passwordResetCode',
    ];

    sensitiveFields.forEach((field) => {
      if (field in userObj) {
        delete userObj[field];
      }
    });

    return userObj;
  }

  /**
   * Get sanitized user by ID
   */
  async getSanitizedUser(userId: string): Promise<any> {
    const user = await this.findById(userId);
    return this.sanitizeUser(user);
  }
  // ════════════════════════════════════════════════════════════════
  //  ADDRESS BOOK
  // ════════════════════════════════════════════════════════════════

  private static readonly MAX_ADDRESSES = 5;

  private validateObjectId(id: string, label = 'ID') {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException(`Invalid ${label}: ${id}`);
    }
  }

  /**
   * Filter that matches an address's `customer` ref whether it's stored as an
   * ObjectId or a legacy string. Some address docs were persisted with a
   * string-typed customer (JWT ids come through as strings); an ObjectId
   * equality filter silently misses those, so compare on the stringified value.
   * Spread this into a query; combine with other fields (e.g. `_id`) as needed.
   */
  private customerFilter(
    userId: string | Types.ObjectId,
  ): Record<string, any> {
    return { $expr: { $eq: [{ $toString: '$customer' }, String(userId)] } };
  }

  /**
   * Add a new address to the customer's address book.
   * First address is auto-set as default. Max 5 per customer.
   */
  async addAddress(user: UserDocument, dto: AddressDto) {
    const count = await this.addressModel.countDocuments(
      this.customerFilter(user.id),
    );
    if (count >= UserService.MAX_ADDRESSES) {
      throw new BadRequestException(
        `You can save up to ${UserService.MAX_ADDRESSES} addresses. Please delete one first.`,
      );
    }

    // Validate via ShipBubble
    const validated = await this.logisticService.validateAddress({
      ...dto,
      name: dto.full_name || user.full_name,
      email: user.email,
      phone: dto.phone_number ?? user.phone_number ?? '',
      latitude: dto.latitude ?? 0,
      longitude: dto.longitude ?? 0,
    });

    const isFirst = count === 0;
    const shouldBeDefault = dto.is_default || isFirst;

    // If setting as default, unset any existing default
    if (shouldBeDefault) {
      await this.addressModel.updateMany(
        { ...this.customerFilter(user.id), is_default: true },
        { $set: { is_default: false } },
      );
    }

    const newAddress = new this.addressModel({
      full_name: dto.full_name || user.full_name,
      phone_number: dto.phone_number || user.phone_number,
      ...dto,
      // Store the owner as an ObjectId explicitly. `user.id` comes off the JWT
      // payload as a string; persisting it raw leaves a string-typed `customer`
      // that ObjectId-equality queries (e.g. populate, bespoke accept) silently
      // miss. Casting here keeps every new address consistently ObjectId-typed.
      customer: new Types.ObjectId(user.id),
      address: validated.formatted_address,
      address_code: validated.address_code,
      is_default: shouldBeDefault,
      label: dto.label || '',
    });

    return (await newAddress.save()).toJSON();
  }

  /**
   * List all addresses for a customer (default first).
   */
  async listAddresses(userId: string | Types.ObjectId) {
    return this.addressModel
      .find(this.customerFilter(userId))
      .sort({ is_default: -1, createdAt: -1 })
      .lean();
  }

  /**
   * Get the customer's default address.
   */
  async getDefaultAddress(userId: string | Types.ObjectId) {
    const address = await this.addressModel.findOne({
      ...this.customerFilter(userId),
      is_default: true,
    });
    if (!address) {
      // Fallback: get the most recent address
      const fallback = await this.addressModel
        .findOne(this.customerFilter(userId))
        .sort({ createdAt: -1 });
      if (!fallback) return null;
      // Auto-set it as default
      fallback.is_default = true;
      await fallback.save();
      return fallback;
    }
    return address;
  }

  /**
   * Get a specific address by ID (verify ownership).
   */
  async getAddressById(userId: string | Types.ObjectId, addressId: string) {
    this.validateObjectId(addressId, 'address ID');
    const address = await this.addressModel.findOne({
      _id: addressId,
      ...this.customerFilter(userId),
    });
    if (!address) {
      throw new NotFoundException('Address not found');
    }
    return address;
  }

  /**
   * Update an existing address. Re-validates via ShipBubble if address fields changed.
   */
  async updateAddress(userId: string | Types.ObjectId, addressId: string, dto: any) {
    this.validateObjectId(addressId, 'address ID');
    const address = await this.addressModel.findOne({
      _id: addressId,
      ...this.customerFilter(userId),
    });
    if (!address) {
      throw new NotFoundException('Address not found');
    }

    // Check if any physical address fields changed (require re-validation)
    const addressFields = ['address', 'city', 'state', 'country', 'postal_code'];
    const needsRevalidation = addressFields.some(
      (field) => dto[field] !== undefined && dto[field] !== address[field],
    );

    if (needsRevalidation) {
      const mergedAddress = {
        address: dto.address ?? address.address,
        city: dto.city ?? address.city,
        state: dto.state ?? address.state,
        country: dto.country ?? address.country,
        postal_code: dto.postal_code ?? address.postal_code,
      };

      const validated = await this.logisticService.validateAddress({
        ...mergedAddress,
        name: dto.full_name || address.full_name,
        email: '',
        phone: dto.phone_number || address.phone_number,
        latitude: dto.latitude ?? 0,
        longitude: dto.longitude ?? 0,
      });

      dto.address = validated.formatted_address;
      dto.address_code = validated.address_code;
    }

    // Apply updates
    Object.keys(dto).forEach((key) => {
      if (dto[key] !== undefined) {
        address[key] = dto[key];
      }
    });

    await address.save();
    return address.toJSON();
  }

  /**
   * Delete an address. Cannot delete the default if other addresses exist
   * (must set a new default first).
   */
  async deleteAddress(userId: string | Types.ObjectId, addressId: string) {
    this.validateObjectId(addressId, 'address ID');
    const address = await this.addressModel.findOne({
      _id: addressId,
      ...this.customerFilter(userId),
    });
    if (!address) {
      throw new NotFoundException('Address not found');
    }

    const totalCount = await this.addressModel.countDocuments(
      this.customerFilter(userId),
    );

    if (address.is_default && totalCount > 1) {
      // Auto-reassign default to the next most recent address
      const next = await this.addressModel
        .findOne({ ...this.customerFilter(userId), _id: { $ne: addressId } })
        .sort({ createdAt: -1 });
      if (next) {
        next.is_default = true;
        await next.save();
      }
    }

    await this.addressModel.deleteOne({ _id: addressId });
    return { message: 'Address deleted successfully' };
  }

  /**
   * Set a specific address as the default.
   */
  async setDefaultAddress(userId: string | Types.ObjectId, addressId: string) {
    this.validateObjectId(addressId, 'address ID');
    const address = await this.addressModel.findOne({
      _id: addressId,
      ...this.customerFilter(userId),
    });
    if (!address) {
      throw new NotFoundException('Address not found');
    }

    // Unset all defaults for this customer
    await this.addressModel.updateMany(
      { ...this.customerFilter(userId), is_default: true },
      { $set: { is_default: false } },
    );

    address.is_default = true;
    await address.save();
    return address.toJSON();
  }

  // ── Backward compatibility (deprecated) ──────────────────────

  /** @deprecated Use addAddress / updateAddress instead */
  async upsertUserAddress(user: UserDocument, dto: AddressDto) {
    try {
      const existing = await this.addressModel.findOne(
        this.customerFilter(user.id),
      );
      if (existing) {
        return this.updateAddress(user.id, (existing._id as Types.ObjectId).toString(), dto);
      }
      return this.addAddress(user, dto);
    } catch (err: any) {
      throw new HttpException(
        err?.message || err?.response?.data || 'Unable to update address',
        err?.response?.status || 500,
      );
    }
  }

  /** @deprecated Use getDefaultAddress instead */
  async getUserAddress(userId: Types.ObjectId) {
    const address = await this.getDefaultAddress(userId);
    if (!address) throw new NotFoundException('No address found for this user');
    return address;
  }

  async getActiveMeasurementSet(userId: string) {
    const user = await this.userModel
      .findById(userId)
      .select('full_name email phone_number measurementSets')
      .lean();
    if (!user) throw new NotFoundException('User not found');

    if (!user.measurementSets || user.measurementSets.length === 0) {
      throw new BadRequestException('User has no measurement sets');
    }

    const activeSet = user.measurementSets.find((set) => set.active);

    if (!activeSet) {
      throw new BadRequestException('No active measurement set found');
    }

    return {
      full_name: user.full_name,
      email: user.email,
      phone_number: user.phone_number,
      ...activeSet,
    };
  }
  async setActiveMeasurementSet(userId: string, setName: string) {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    if (!user.measurementSets || user.measurementSets.length === 0)
      throw new BadRequestException('User has no measurement sets');

    let found = false;

    user.measurementSets.forEach((set) => {
      if (set.name === setName) {
        set.active = true;
        found = true;
      } else {
        set.active = false;
      }
    });

    if (!found)
      throw new BadRequestException(`Measurement set "${setName}" not found`);

    // The body type Ask and the tailor read belongs to the default set.
    // Switching sets must not leave the previous set's shape cached.
    const nowActive = user.measurementSets.find((s) => s.active);
    if (nowActive) {
      await this.recomputeBodyType(user, {
        name: nowActive.name,
        measurements: this.plainMeasurements(nowActive.measurements),
      });
      this.recomputeFittingProducts(userId).catch((e) =>
        this.logger.warn('Background fitting products cache refresh failed', e),
      );
    }

    await user.save();

    return user.measurementSets.find((s) => s.active);
  }
  async addMeasurementSet(userId: string, dto: AddMeasurementSetDto) {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    user.measurementSets = user.measurementSets || [];
    if (user.measurementSets.some((set) => set.name === dto.name)) {
      throw new BadRequestException(
        `Measurement set name "${dto.name}" already exists`,
      );
    }
    const isFirstSet =
      !user.measurementSets || user.measurementSets.length === 0;

    const newSet = {
      name: dto.name || `set-${Date.now()}`,
      createdAt: new Date(),
      active: isFirstSet,
      unit: dto.unit,
      measurements: { ...dto.measurements },
      inputs: dto.inputs ?? null,
      tailoring_meta: dto.tailoring_meta ?? null,
      // Told by the shop; otherwise an estimate leaves its inputs behind.
      method:
        dto.method ??
        (dto.inputs || dto.tailoring_meta ? 'estimate' : 'manual'),
      updated_at: new Date(),
    } as any;

    user.measurementSets = user.measurementSets || [];
    user.measurementSets.push(newSet);

    // Auto-classify body type from the new measurements
    if (isFirstSet || newSet.active) {
      await this.recomputeBodyType(user, newSet);
      // Fire-and-forget: refresh fitting products cache in the background
      this.recomputeFittingProducts(userId).catch((e) =>
        this.logger.warn('Background fitting products cache refresh failed', e),
      );
    }

    await user.save();
    return newSet;
  }

  async updateMeasurementSet(
    userId: string,
    setName: string,
    dto: UpdateMeasurementSetDto,
    // Who changed it, for the correction log. null: the caller logs it
    // (a tailor-question answer copied into the profile).
    opts: { correctionSource?: CorrectionSource | null } = {},
  ) {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    if (!user.measurementSets || user.measurementSets.length === 0) {
      throw new BadRequestException('User has no measurement sets');
    }

    const set = user.measurementSets.find((s) => s.name === setName);
    if (!set) {
      throw new NotFoundException(`Measurement set "${setName}" not found`);
    }

    if (dto.unit) set.unit = dto.unit;
    const changed: string[] = [];
    const previousMeta: Record<string, any> = { ...((set.tailoring_meta as any) ?? {}) };
    const previousMethod =
      (set as any).method ??
      (set.inputs || Object.keys(previousMeta).length ? 'estimate' : null);
    const previousUnit = set.unit;
    const replaced: { part: string; before: number; after: number }[] = [];
    if (dto.measurements) {
      // measurements is a Mongoose Map — use .set() for each key
      for (const [key, value] of Object.entries(dto.measurements)) {
        if (value === undefined || value === null) continue;
        const before = (set.measurements as any).get?.(key) ?? (set.measurements as any)[key];
        if (Number(before) !== Number(value)) {
          changed.push(key);
          replaced.push({ part: key, before: Number(before), after: Number(value) });
        }
        (set.measurements as any).set(key, value);
      }
    }
    // A new estimate replacing the old one isn't a correction, nor is a
    // switch of unit (every number changes, none was wrong).
    const freshEstimate = Boolean(dto.inputs);
    const unitSwitched = Boolean(dto.unit && dto.unit !== previousUnit);
    if (dto.inputs) set.inputs = dto.inputs;
    if (dto.tailoring_meta) {
      set.tailoring_meta = {
        ...(set.tailoring_meta ?? {}),
        ...dto.tailoring_meta,
      };
      user.markModified('measurementSets');
    }
    if (changed.length) {
      // A value the customer typed over an estimate is now theirs: drop the
      // estimate's tier for it, so the tailor isn't told to verify a number
      // the customer measured (or told it's measured when it's a guess).
      // The shop resends the old notes with a hand edit, so a note that
      // came back unchanged for a changed value is stale; a new prediction
      // sends new notes and keeps them.
      if (set.tailoring_meta) {
        const meta = { ...(set.tailoring_meta as any) };
        const sent = (dto.tailoring_meta as any) ?? {};
        for (const key of changed) {
          const fresh =
            sent[key] && JSON.stringify(sent[key]) !== JSON.stringify(previousMeta[key]);
          if (!fresh) {
            meta[key] = { tier: 'measured', mae_cm: null, method: 'customer_edit' };
          }
        }
        set.tailoring_meta = meta;
      }
      const was =
        (set as any).method ??
        (set.inputs || Object.keys(previousMeta).length ? 'estimate' : null);
      if (dto.method) (set as any).method = dto.method;
      else if (was === 'estimate') (set as any).method = 'mixed';
      else if (!was) (set as any).method = 'manual';
      (set as any).updated_at = new Date();
      user.markModified('measurementSets');
    } else if (dto.method) {
      (set as any).method = dto.method;
      user.markModified('measurementSets');
    }

    // Re-classify body type if this is the active set
    if (set.active) {
      const plainMeasurements: Record<string, number> = {};
      if (set.measurements instanceof Map) {
        (set.measurements as any).forEach((v: number, k: string) => { plainMeasurements[k] = v; });
      } else {
        Object.assign(plainMeasurements, set.measurements);
      }
      await this.recomputeBodyType(user, { ...set, measurements: plainMeasurements });
      // Fire-and-forget: refresh fitting products cache in the background
      this.recomputeFittingProducts(userId).catch((e) =>
        this.logger.warn('Background fitting products cache refresh failed', e),
      );
    }

    await user.save();

    const source = opts.correctionSource === undefined ? 'profile_edit' : opts.correctionSource;
    if (source && replaced.length && !freshEstimate && !unitSwitched) {
      // Only values the shop didn't send fresh notes for were typed over.
      const sent = (dto.tailoring_meta as any) ?? {};
      const typed = replaced.filter(
        (r) => !(sent[r.part] && JSON.stringify(sent[r.part]) !== JSON.stringify(previousMeta[r.part])),
      );
      void this.recordMeasurementCorrections({
        source,
        user: String(userId),
        set_name: set.name,
        unit: previousUnit,
        set_method: previousMethod,
        meta: previousMeta,
        inputs: (set.inputs as any) ?? null,
        changes: typed,
      });
    }
    return set;
  }

  async getAllMeasurementSets(userId: string) {
    const user = await this.userModel
      .findById(userId)
      .select('full_name email phone_number measurementSets')
      .lean();
    if (!user) throw new NotFoundException('User not found');

    return {
      full_name: user.full_name,
      email: user.email,
      phone_number: user.phone_number,
      total: user.measurementSets?.length ?? 0,
      sets: user.measurementSets ?? [],
    };
  }

  async getMeasurementSetByName(userId: string, setName: string) {
    const user = await this.userModel
      .findById(userId)
      .select('full_name email phone_number measurementSets')
      .lean();
    if (!user) throw new NotFoundException('User not found');

    const set = user.measurementSets?.find((s) => s.name === setName);
    if (!set)
      throw new NotFoundException(`Measurement set "${setName}" not found`);

    return {
      full_name: user.full_name,
      email: user.email,
      phone_number: user.phone_number,
      ...set,
    };
  }

  /** Drops one fit note (by area) from a set; the rest stay. */
  async removeFitNote(userId: string, setName: string, area: string) {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    const set: any = user.measurementSets?.find((s) => s.name === setName);
    if (!set)
      throw new NotFoundException(`Measurement set "${setName}" not found`);
    const before = readFitNotes(set.fit_notes);
    const after = before.filter((n) => n.area !== area);
    if (after.length === before.length)
      throw new NotFoundException('That fit note is not on this set.');
    set.fit_notes = after;
    user.markModified('measurementSets');
    await user.save();
    return { set_name: set.name, fit_notes: after };
  }

  async deleteMeasurementSet(userId: string, setName: string) {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    if (!user.measurementSets || user.measurementSets.length === 0)
      throw new BadRequestException('User has no measurement sets');

    const setIndex = user.measurementSets.findIndex((s) => s.name === setName);
    if (setIndex === -1)
      throw new NotFoundException(`Measurement set "${setName}" not found`);

    const wasActive = user.measurementSets[setIndex].active;
    user.measurementSets.splice(setIndex, 1);

    // If the deleted set was active and there are remaining sets, activate the first one
    if (wasActive && user.measurementSets.length > 0) {
      user.measurementSets[0].active = true;
      const promoted = user.measurementSets[0];
      await this.recomputeBodyType(user, {
        name: promoted.name,
        measurements: this.plainMeasurements(promoted.measurements),
      });
    } else if (wasActive) {
      // Nothing left to read a shape from.
      (user as any).body_type_classification = null;
    }

    await user.save();

    return {
      message: `Measurement set "${setName}" deleted successfully`,
      remaining: user.measurementSets.length,
    };
  }

  /* ═══════════════════════════════════════════════════════
   *  BODY TYPE CLASSIFICATION
   * ═══════════════════════════════════════════════════════ */

  /**
   * Recompute body type classification from measurements and cache on user.
   */
  private async recomputeBodyType(
    user: any,
    measurementSet: { name: string; measurements: Record<string, number> },
  ) {
    try {
      const result = classifyBodyType(measurementSet.measurements, user.gender);
      user.body_type_classification = {
        bodyType: result.bodyType,
        confidence: result.confidence,
        flattering_fits: result.flattering_fits,
        avoid_fits: result.avoid_fits,
        style_advice: result.styleAdvice,
        computed_at: new Date(),
        from_set: measurementSet.name,
        classifier_version: CLASSIFIER_VERSION,
      };
      this.logger.log(
        `Body type classified for user ${user._id}: ${result.bodyType} (${result.confidence})`,
      );
    } catch (error) {
      this.logger.error(`Body type classification failed for user ${user._id}`, error);
    }
  }

  /** Mongoose stores measurements as a Map; the classifier wants a plain object. */
  private plainMeasurements(m: unknown): Record<string, number> {
    const out: Record<string, number> = {};
    if (m instanceof Map) {
      m.forEach((v: number, k: string) => {
        out[k] = v;
      });
    } else if (m && typeof m === 'object') {
      Object.assign(out, m as Record<string, number>);
    }
    return out;
  }

  /**
   * A cached classification answers for the set it was computed from. Once a
   * different set is the default (activate, delete) it is stale and must be
   * recomputed; a cache that never recorded its set is trusted. A cache
   * from an older classifier is stale regardless of its set.
   */
  private cacheIsCurrent(
    cached: { from_set?: string | null; classifier_version?: number | null } | null | undefined,
    activeSet: { name: string } | null | undefined,
  ): boolean {
    if (!cached) return false;
    if ((cached.classifier_version ?? 1) !== CLASSIFIER_VERSION) return false;
    if (!activeSet || !cached.from_set) return true;
    return cached.from_set === activeSet.name;
  }

  /**
   * The signed-in account's console access: role, grid permissions as names,
   * and whether a temporary password is still in use. Full-access roles get
   * every grid name so the client can gate on names alone.
   */
  async getMyAccess(userId: string) {
    const user: any = await this.userModel
      .findById(userId)
      .select('type status role business must_change_password')
      .populate({
        path: 'role',
        select: 'name description type permissions',
        populate: { path: 'permissions', select: 'name' },
      })
      .lean();
    if (!user) throw new NotFoundException('User not found');

    const role = user.role ?? null;
    const roleName = String(role?.name ?? '').toLowerCase();
    const fullAccess = user.type === UserType.PLATFORM && FULL_ACCESS_ROLES.has(roleName);
    const granted: string[] = (role?.permissions ?? [])
      .map((p: any) => p?.name)
      .filter(Boolean);

    // A vendor's role is per store: the team member record on the store they
    // have open, read exactly as the roles guard reads it (no fallbacks the
    // guard doesn't have), so the app never shows what the server refuses.
    let vendor: {
      business_id: string;
      role: string | null;
      is_owner: boolean;
      is_active: boolean;
      areas: string[];
    } | null = null;
    if (user.type === UserType.VENDOR && user.business) {
      const biz: any = await this.businessModel
        .findById(user.business)
        .select('team_members')
        .populate({
          path: 'team_members',
          select: 'user role is_owner is_active',
          populate: { path: 'role', select: 'name' },
        })
        .lean();
      const member = (biz?.team_members ?? []).find(
        (tm: any) => String(tm?.user) === String(user._id),
      );
      const memberRole: string | null = member?.role?.name?.toLowerCase() ?? null;
      const owner = Boolean(member) && isVendorOwner(memberRole, Boolean(member?.is_owner));
      // Not on the team, or switched off: no areas at all.
      const active = Boolean(member) && (owner || member?.is_active !== false);
      vendor = {
        business_id: String(user.business),
        role: memberRole,
        is_owner: owner,
        is_active: active,
        areas: active ? vendorAreasFor(memberRole, owner) : [],
      };
    }

    return {
      type: user.type,
      status: user.status ?? null,
      role: role
        ? { _id: String(role._id), name: role.name, description: role.description ?? null, type: role.type }
        : null,
      is_super_admin: roleName === 'super_admin',
      full_access: fullAccess,
      permissions: fullAccess ? allConsolePermissionNames() : granted,
      must_change_password: Boolean(user.must_change_password),
      vendor,
    };
  }

  /**
   * Get body type classification for a user. Returns cached version or computes fresh.
   */
  async getBodyType(userId: string) {
    const user = await this.userModel
      .findById(userId)
      .select('gender body_type_classification measurementSets body_fit')
      .lean();
    if (!user) throw new NotFoundException('User not found');

    const activeSet = (user.measurementSets || []).find((s) => s.active);

    // Cached, and still about the set that is the default now.
    const cached = user.body_type_classification;
    if (cached?.bodyType && this.cacheIsCurrent(cached, activeSet)) {
      return {
        ...cached,
        body_fit_preferences: user.body_fit || [],
      };
    }

    // Try to classify from active measurement set
    if (!activeSet) {
      return {
        bodyType: 'unclassified',
        confidence: 'low',
        flattering_fits: [],
        avoid_fits: [],
        style_advice: ['Save your measurements to get body type classification'],
        body_fit_preferences: user.body_fit || [],
      };
    }

    // Classify and cache
    const measurements =
      activeSet.measurements instanceof Map
        ? Object.fromEntries(activeSet.measurements)
        : (activeSet.measurements as Record<string, number>);

    const result = classifyBodyType(measurements, user.gender);

    await this.userModel.updateOne(
      { _id: userId },
      {
        body_type_classification: {
          bodyType: result.bodyType,
          confidence: result.confidence,
          flattering_fits: result.flattering_fits,
          avoid_fits: result.avoid_fits,
          style_advice: result.styleAdvice,
          computed_at: new Date(),
          from_set: activeSet.name,
          classifier_version: CLASSIFIER_VERSION,
        },
      },
    );

    return {
      ...result,
      body_fit_preferences: user.body_fit || [],
      computed_at: new Date(),
      from_set: activeSet.name,
    };
  }

  /**
   * Force recalculate body type from current active measurement set.
   */
  async recalculateBodyType(userId: string) {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    const activeSet = (user.measurementSets || []).find((s) => s.active);
    if (!activeSet) {
      throw new BadRequestException('No active measurement set. Save measurements first.');
    }

    const measurements =
      activeSet.measurements instanceof Map
        ? Object.fromEntries(activeSet.measurements)
        : (activeSet.measurements as Record<string, number>);

    await this.recomputeBodyType(user, {
      name: activeSet.name,
      measurements,
    });
    await user.save();

    return user.body_type_classification;
  }

  /* ═══════════════════════════════════════════════════════
   *  FITTING PRODUCTS CACHE
   * ═══════════════════════════════════════════════════════ */

  /**
   * Recompute fitting products and cache the result on the user document.
   * Called as fire-and-forget after measurement changes.
   */
  async recomputeFittingProducts(userId: string) {
    try {
      const fits = await this.sizeGuideService.findProductsThatFit(userId, { limit: 200 });
      const productIds = fits.map((f) => String(f.product._id));

      const user = await this.userModel.findById(userId).select('measurementSets');
      const activeSet = (user?.measurementSets || []).find((s) => s.active);

      await this.userModel.updateOne(
        { _id: userId },
        {
          fitting_products_cache: {
            product_ids: productIds,
            computed_at: new Date(),
            from_set: activeSet?.name || 'unknown',
          },
        },
      );

      this.logger.log(
        `Fitting products cache updated for user ${userId}: ${productIds.length} products`,
      );
    } catch (error) {
      this.logger.error(`Fitting products cache refresh failed for user ${userId}`, error);
    }
  }
}
