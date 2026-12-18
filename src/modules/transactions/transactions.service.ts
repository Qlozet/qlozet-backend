import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, Types } from 'mongoose';
import {
  displayStatus,
  hideAbandonedCardPayments,
  TransactionAudience,
} from './transaction-visibility';
import {
  Transaction,
  TransactionDocument,
  TransactionStatus,
  TransactionType,
} from './schema/transaction.schema';
import { Utils } from '../../common/utils/pagination';
import { generateUniqueQlozetReference } from '../../common/utils/generateString';
import { ObjectIdUtils } from '../../common/utils/objectId.utils';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import * as crypto from 'crypto';
import { BusinessService } from '../business/business.service';

interface CreateTransactionDto {
  initiator?: Types.ObjectId;
  amount: number;
  type: TransactionType;
  status?: TransactionStatus;
  wallet?: Types.ObjectId;
  order?: Types.ObjectId;
  channel: string;
  description?: string;
  currency?: string;
  payment_method?: string;
  metadata?: Record<string, any>;
}

@Injectable()
export class TransactionService {
  constructor(
    @InjectModel(Transaction.name)
    private readonly transactionModel: Model<TransactionDocument>,
    private readonly httpService: HttpService,
    private readonly businessService: BusinessService,
    private readonly configService: ConfigService,
  ) {}

  // ✅ Create a new transaction
  async create(dto: CreateTransactionDto): Promise<TransactionDocument> {
    const reference = await generateUniqueQlozetReference(
      this.transactionModel,
      'TRX',
    );
    const transaction = new this.transactionModel({
      // Coerce ref ids to ObjectIds — callers pass string ids (e.g. `.id` off
      // saved docs / JWT), which would otherwise persist as BSON strings and be
      // missed by ObjectId-equality queries and populate().
      initiator: ObjectIdUtils.toObjectId(dto.initiator as any),
      wallet: ObjectIdUtils.toObjectId(dto.wallet as any),
      order: ObjectIdUtils.toObjectId(dto.order as any),
      type: dto.type,
      // The channel says what the money was for, and payment confirmation,
      // the top-up check, payout webhooks and refunds all route on it. It
      // used to be dropped here, so every row was saved as 'checkout'.
      channel: dto.channel ?? 'checkout',
      amount: dto.amount,
      reference,
      description: dto.description ?? '',
      currency: dto.currency ?? 'NGN',
      payment_method: dto.payment_method ?? 'paystack',
      metadata: dto.metadata ?? {},
      status: dto.status ?? TransactionStatus.PENDING,
    });

    return transaction.save();
  }

  // ✅ Initialize Paystack Payment

  // ✅ Update transaction status
  async updateStatus(
    reference: string,
    status: TransactionStatus,
  ): Promise<TransactionDocument> {
    const tx = await this.transactionModel.findOne({ reference });
    if (!tx) throw new NotFoundException('Transaction not found');

    tx.status = status;
    await tx.save();
    return tx;
  }

  async markSuccess(reference: string) {
    return this.updateStatus(reference, TransactionStatus.SUCCESS);
  }

  // Merge keys into a transaction's metadata without touching the rest of it
  // (e.g. stamping the Stripe Checkout Session id after the charge is
  // initialised, so verification can retrieve the session directly).
  async attachMetadata(reference: string, patch: Record<string, any>) {
    const set: Record<string, any> = {};
    for (const [key, value] of Object.entries(patch)) {
      set[`metadata.${key}`] = value;
    }
    await this.transactionModel.updateOne({ reference }, { $set: set });
  }

  /**
   * Mark a transaction successful exactly once. Returns the updated document,
   * or null when it was already successful (another request got there first).
   */
  async settleOnce(reference: string, set: Record<string, any> = {}) {
    return this.transactionModel.findOneAndUpdate(
      { reference, status: { $ne: TransactionStatus.SUCCESS } },
      { $set: { ...set, status: TransactionStatus.SUCCESS } },
      { new: true },
    );
  }

  /**
   * Set metadata[key] = true unless it is already set. Returns true only to
   * the one caller that flipped it, so a side effect guarded by it (crediting
   * a wallet, say) runs once even when a webhook and a redirect race.
   */
  async claimMetadataFlag(reference: string, key: string): Promise<boolean> {
    const res = await this.transactionModel.updateOne(
      { reference, [`metadata.${key}`]: { $ne: true } },
      { $set: { [`metadata.${key}`]: true } },
    );
    return res.modifiedCount === 1;
  }

  async markFailed(reference: string) {
    return this.updateStatus(reference, TransactionStatus.FAILED);
  }

  /**
   * `audience`: 'owner' (the vendor) leaves out abandoned card payments;
   * 'admin' (the console's vendor activity log) sees every row. Each row
   * carries display_status (see transaction-visibility.ts).
   */
  async findByBusiness(
    business: Types.ObjectId,
    page = 1,
    size = 10,
    status?: string,
    audience: TransactionAudience = 'owner',
  ) {
    const { take, skip } = await Utils.getPagination(page, size);

    const businessId =
      typeof business === 'string' ? new Types.ObjectId(business) : business;
    // Compare on the stringified id so the ledger still matches wallets /
    // transactions whose `business` / `initiator` ref was persisted as a
    // (legacy) string instead of an ObjectId — those would otherwise be
    // silently filtered out (e.g. released-earnings and payout rows vanishing).
    const businessIdStr = businessId.toString();

    const now = new Date();
    const matchStage: any = audience === 'owner' ? hideAbandonedCardPayments(now) : {};
    if (status && status !== 'all') {
      matchStage.status = status.toLowerCase();
    }

    const basePipeline: any[] = [
      { $match: matchStage },

      {
        $lookup: {
          from: 'orders',
          localField: 'order',
          foreignField: '_id',
          as: 'order',
        },
      },
      { $unwind: { path: '$order', preserveNullAndEmptyArrays: true } },

      {
        $lookup: {
          from: 'wallets',
          localField: 'wallet',
          foreignField: '_id',
          as: 'walletDoc',
        },
      },
      { $unwind: { path: '$walletDoc', preserveNullAndEmptyArrays: true } },

      // Show the vendor's OWN wallet ledger: credits for released earnings,
      // debits for payouts/claw-backs. These transactions are already written
      // from the vendor's perspective (correct type + exact net amount linked to
      // their wallet), so we no longer surface the customer's order-payment rows
      // — those carried the customer's direction and the full order amount.
      {
        $addFields: {
          isWalletRelated: {
            $eq: [{ $toString: '$walletDoc.business' }, businessIdStr],
          },
          isInitiatorRelated: {
            $eq: [{ $toString: '$initiator' }, businessIdStr],
          },
        },
      },

      {
        $match: {
          $or: [{ isWalletRelated: true }, { isInitiatorRelated: true }],
        },
      },

      // project only minimal order object
      {
        $project: {
          __v: 0,
          metadata: 0,
          'order.items': 0, // remove full items
          'order.address': 0,
          'order.subtotal': 0,
          'order.shipping_fee': 0,
          'order.total': 0,
          'order.vendor_earnings': 0,
          'order.platform_commission': 0,
          'order.payout_eligible_at': 0,
          'order.payout_status': 0,
          'order.createdAt': 0,
          'order.updatedAt': 0,
          walletDoc: 0,
          isWalletRelated: 0,
          isInitiatorRelated: 0,
        },
      },
    ];

    const dataPipeline = [
      ...basePipeline,
      { $sort: { createdAt: -1 } },
      { $skip: skip },
      { $limit: take },
    ];

    const countPipeline = [...basePipeline, { $count: 'total' }];

    const [rows, count] = await Promise.all([
      this.transactionModel.aggregate(dataPipeline),
      this.transactionModel.aggregate(countPipeline),
    ]);

    const total = count[0]?.total || 0;
    for (const r of rows as any[]) r.display_status = displayStatus(r, audience, now);

    return Utils.getPagingData({ count: total, rows }, page, size);
  }

  /**
   * Payouts to one vendor, by status. Withdrawals are linked to the vendor's
   * wallet; automatic payouts carry the business id as initiator. Both are
   * matched, as a string as well as an ObjectId (legacy rows stored strings).
   */
  async payoutSummary(
    businessId: string,
    walletId?: Types.ObjectId | string | null,
  ): Promise<{
    by_status: Record<string, { amount: number; count: number }>;
    last: {
      amount: number;
      status: string;
      reference: string;
      created_at: Date;
    } | null;
  }> {
    const or: Record<string, unknown>[] = [
      { $expr: { $eq: [{ $toString: '$initiator' }, String(businessId)] } },
    ];
    if (walletId) {
      or.push({ $expr: { $eq: [{ $toString: '$wallet' }, String(walletId)] } });
    }
    const match = { channel: 'payout', $or: or };

    const [groups, last] = await Promise.all([
      this.transactionModel.aggregate<{ _id: string; amount: number; count: number }>([
        { $match: match },
        { $group: { _id: '$status', amount: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      this.transactionModel
        .find(match)
        .sort({ createdAt: -1 })
        .limit(1)
        .select('amount status reference createdAt')
        .lean(),
    ]);

    const by_status: Record<string, { amount: number; count: number }> = {};
    for (const g of groups) by_status[String(g._id)] = { amount: g.amount, count: g.count };
    const l: any = last[0];
    return {
      by_status,
      last: l
        ? { amount: l.amount, status: l.status, reference: l.reference, created_at: l.createdAt }
        : null,
    };
  }

  /**
   * `audience`: 'owner' (the customer) leaves out abandoned card payments;
   * 'admin' (the console's customer page) sees every row. Each row carries
   * display_status (see transaction-visibility.ts).
   */
  async findByCustomer(
    customerId: string,
    page = 1,
    size = 10,
    status?: string,
    audience: TransactionAudience = 'owner',
  ) {
    const { take, skip } = await Utils.getPagination(page, size);

    const now = new Date();
    const filter: any = {
      initiator: customerId,
      ...(audience === 'owner' ? hideAbandonedCardPayments(now) : {}),
    };
    if (status) filter.status = status;

    const [transactions, total] = await Promise.all([
      this.transactionModel
        .find(filter)
        .select({
          _id: 1,
          type: 1,
          amount: 1,
          status: 1,
          reference: 1,
          description: 1,
          currency: 1,
          payment_method: 1,
          channel: 1,
          createdAt: 1,
        })
        .populate([
          {
            path: 'order',
            select: 'reference status total_price',
          },
          {
            path: 'wallet',
            select: 'balance type',
          },
        ])
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(take)
        .lean(),

      this.transactionModel.countDocuments(filter),
    ]);
    for (const t of transactions as any[]) t.display_status = displayStatus(t, audience, now);

    return Utils.getPagingData(
      { count: total, rows: transactions },
      page,
      size,
    );
  }

  async findByReference(reference: string) {
    const tx = await this.transactionModel.findOne({ reference });
    if (!tx) throw new NotFoundException('Transaction not found');
    return tx;
  }

  /**
   * A transaction for whoever is asking, never anyone else's ("not found",
   * so references can't be tried to read other people's payments):
   * - a store (vendor app) sees only transactions on ITS wallet, whoever on
   *   the team made them;
   * - a shopper sees ones they made or on their own wallet.
   * A person with both a shop and a store account (same email) has two
   * separate user ids and wallets, so the two never mix.
   */
  async findByReferenceFor(
    reference: string,
    who: { userId?: string; businessId?: string },
  ) {
    const tx = await this.transactionModel.findOne({ reference });
    if (!tx) throw new NotFoundException('Transaction not found');
    const same = (a: unknown, b?: string) => !!b && !!a && String(a) === String(b);
    if (!who.businessId && same(tx.initiator, who.userId)) return tx;
    if (tx.wallet) {
      const wallet: any = await this.transactionModel.db
        .collection('wallets')
        .findOne({ _id: new Types.ObjectId(String(tx.wallet)) });
      const mine = who.businessId
        ? same(wallet?.business, who.businessId)
        : same(wallet?.customer, who.userId);
      if (mine) {
        return tx;
      }
    }
    throw new NotFoundException('Transaction not found');
  }

  /**
   * Find the original payment transaction for an order.
   * Searches for successful checkout or wallet_checkout transactions.
   */
  async findByOrderId(orderId: string): Promise<TransactionDocument | null> {
    // Type-agnostic match on `order`: some legacy payment transactions persisted
    // the ref as a BSON string, which a strict ObjectId equality would miss —
    // leaving refunds unable to find the original charge. Narrowed by
    // status + channel so the $toString comparison stays cheap.
    return this.transactionModel.findOne({
      ...ObjectIdUtils.refMatch('order', orderId),
      status: TransactionStatus.SUCCESS,
      channel: { $in: ['checkout', 'wallet_checkout'] },
    });
  }

  /**
   * Everything the customer has paid on an order (a bespoke order is paid in
   * two parts: deposit, then balance).
   */
  async paidTotalForOrder(orderId: string): Promise<number> {
    const rows = await this.transactionModel
      .find({
        ...ObjectIdUtils.refMatch('order', orderId),
        status: TransactionStatus.SUCCESS,
        channel: { $in: ['checkout', 'wallet_checkout'] },
      })
      .select('amount')
      .lean();
    return rows.reduce((sum, r: any) => sum + (Number(r.amount) || 0), 0);
  }

  /**
   * The order's settled Stripe charges (a card payment in a currency other
   * than naira), oldest first. Each carries the dollar amount and the rate
   * locked at checkout in its metadata.
   */
  async stripeChargesForOrder(orderId: string): Promise<any[]> {
    return this.transactionModel
      .find({
        ...ObjectIdUtils.refMatch('order', orderId),
        type: TransactionType.DEBIT,
        status: TransactionStatus.SUCCESS,
        'metadata.payment_method': 'stripe',
      })
      .sort({ createdAt: 1 })
      .lean();
  }

  /**
   * The order's settled naira card charges that were split to the stores
   * (Flutterwave or Paystack), oldest first. Refunds on these go back to the
   * card: Qlozet never keeps shoppers' money in a wallet it pays stores from.
   */
  async splitChargesForOrder(orderId: string): Promise<any[]> {
    return this.transactionModel
      .find({
        ...ObjectIdUtils.refMatch('order', orderId),
        type: TransactionType.DEBIT,
        status: TransactionStatus.SUCCESS,
        channel: 'checkout',
        'metadata.split.applied': true,
      })
      .sort({ createdAt: 1 })
      .lean();
  }

  /**
   * Refunds a split-paid card could not take, held for admin to pay by bank
   * transfer. 'pending' are still to pay, oldest first; 'paid' newest first.
   */
  async manualRefunds(status: 'pending' | 'paid' = 'pending', limit = 100) {
    return this.transactionModel
      .find({
        type: TransactionType.REFUND,
        'metadata.refund_type': 'bank_transfer',
        status: status === 'paid' ? TransactionStatus.SUCCESS : TransactionStatus.PENDING,
      })
      .sort({ createdAt: status === 'paid' ? -1 : 1 })
      .limit(Math.min(Math.max(1, limit), 500))
      .populate('initiator', 'first_name last_name email phone_number')
      .lean();
  }

  /** Admin paid a held refund by bank transfer. Only a pending one changes. */
  async markManualRefundPaid(
    reference: string,
    by: { id?: string; name?: string },
    note?: string,
  ) {
    const updated = await this.transactionModel.findOneAndUpdate(
      {
        reference,
        type: TransactionType.REFUND,
        'metadata.refund_type': 'bank_transfer',
        status: TransactionStatus.PENDING,
      },
      {
        $set: {
          status: TransactionStatus.SUCCESS,
          'metadata.paid_by_transfer': {
            at: new Date().toISOString(),
            by_id: by.id ?? null,
            by_name: by.name ?? null,
            note: note ?? null,
          },
        },
      },
      { new: true },
    );
    if (!updated) {
      throw new NotFoundException('No refund waiting for a bank transfer has this reference.');
    }
    return updated;
  }

  /** Settled history of one wallet between two dates, newest first. */
  async walletHistoryBetween(walletId: string, from: Date, to: Date) {
    return this.transactionModel
      .find({
        ...ObjectIdUtils.refMatch('wallet', walletId),
        status: TransactionStatus.SUCCESS,
        createdAt: { $gte: from, $lte: to },
      })
      .sort({ createdAt: -1 })
      .limit(1000)
      .lean();
  }

  /** A shopper's REFUND rows (not stores' claw-backs), newest first. */
  async refundsForCustomer(customerId: string, skip: number, limit: number) {
    const filter = {
      ...ObjectIdUtils.refMatch('initiator', customerId),
      type: TransactionType.REFUND,
      status: { $in: [TransactionStatus.SUCCESS, TransactionStatus.PENDING] },
      'metadata.clawback': { $ne: true },
    };
    const [rows, total] = await Promise.all([
      this.transactionModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.transactionModel.countDocuments(filter),
    ]);
    return { rows, total };
  }

  /** Kobo already refunded to the card from one naira charge (sent or settled). */
  async nairaRefundedKobo(chargeReference: string): Promise<number> {
    const rows = await this.transactionModel
      .find({
        type: TransactionType.REFUND,
        status: { $in: [TransactionStatus.SUCCESS, TransactionStatus.PENDING] },
        'metadata.refund_type': 'naira_card',
        'metadata.original_transaction': chargeReference,
      })
      .select('metadata.refund_amount_kobo')
      .lean();
    return rows.reduce(
      (sum, r: any) => sum + (Number(r.metadata?.refund_amount_kobo) || 0),
      0,
    );
  }

  /** Minor units already refunded to the card from one Stripe charge. */
  async stripeRefundedMinor(chargeReference: string): Promise<number> {
    const rows = await this.transactionModel
      .find({
        type: TransactionType.REFUND,
        status: TransactionStatus.SUCCESS,
        'metadata.refund_type': 'stripe_card',
        'metadata.original_transaction': chargeReference,
      })
      .select('metadata.refund_amount_minor')
      .lean();
    return rows.reduce(
      (sum, r: any) => sum + (Number(r.metadata?.refund_amount_minor) || 0),
      0,
    );
  }

  /** Whether the customer has already been credited back anything on this order. */
  async hasSuccessfulRefund(orderId: string | Types.ObjectId): Promise<boolean> {
    // A refund held for a bank transfer counts: it is owed to the customer
    // already, and refunding again would pay them twice.
    const found = await this.transactionModel.exists({
      ...ObjectIdUtils.refMatch('order', String(orderId)),
      type: TransactionType.REFUND,
      $or: [
        { status: TransactionStatus.SUCCESS },
        { status: TransactionStatus.PENDING, 'metadata.refund_type': 'bank_transfer' },
      ],
    });
    return !!found;
  }

  async refundPaystackPayment(reference: string) {
    const transaction = await this.transactionModel.findOne({ reference });
    if (!transaction) throw new NotFoundException('Transaction not found');

    if (transaction.status !== TransactionStatus.SUCCESS) {
      throw new BadRequestException(
        'Only successful transactions can be refunded.',
      );
    }

    if (transaction.metadata?.refund?.status === 'success') {
      throw new BadRequestException(
        'This transaction has already been refunded.',
      );
    }

    const PAYSTACK_SECRET = this.configService.get<string>(
      'PAYSTACK_SECRET_KEY',
    );

    const payload: any = { transaction: reference };
    payload.amount = transaction.amount * 100; // convert to kobo

    const response: any = await firstValueFrom(
      this.httpService.post('https://api.paystack.co/refund', payload, {
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET}`,
        },
      }),
    );

    const refundData = response.data.data;

    transaction.metadata = {
      ...transaction.metadata,
      refund: {
        ...refundData,
        refunded_amount: transaction.amount,
        refunded_at: new Date().toISOString(),
      },
    };

    transaction.status = TransactionStatus.REVERSED;
    await transaction.save();

    return transaction?.metadata?.order_reference;
  }

  /**
   * Partial refund via Paystack.
   * Finds the original checkout transaction for the order, and refunds a specific amount.
   * Paystack supports partial refunds natively via the `amount` field (in kobo).
   */
  async partialRefundPaystack(
    orderId: string,
    refundAmount: number,
    reason?: string,
  ): Promise<{ success: boolean; refundData?: any; error?: string }> {
    // Find the original checkout transaction for this order
    const transaction = await this.transactionModel.findOne({
      order: new Types.ObjectId(orderId),
      status: TransactionStatus.SUCCESS,
      channel: { $in: ['checkout'] },
    });

    if (!transaction) {
      return { success: false, error: 'Original checkout transaction not found' };
    }

    // Guard: can't refund more than the original transaction
    const alreadyRefunded = transaction.metadata?.total_refunded || 0;
    const maxRefundable = transaction.amount - alreadyRefunded;

    if (refundAmount > maxRefundable) {
      return {
        success: false,
        error: `Refund amount ₦${refundAmount} exceeds remaining refundable ₦${maxRefundable}`,
      };
    }

    const PAYSTACK_SECRET = this.configService.get<string>(
      'PAYSTACK_SECRET_KEY',
    );

    try {
      const payload: any = {
        transaction: transaction.reference,
        amount: Math.round(refundAmount * 100), // convert to kobo
      };

      const response: any = await firstValueFrom(
        this.httpService.post('https://api.paystack.co/refund', payload, {
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET}`,
          },
        }),
      );

      const refundData = response.data.data;

      // Track cumulative partial refunds in metadata
      const partialRefunds = transaction.metadata?.partial_refunds || [];
      partialRefunds.push({
        amount: refundAmount,
        reason: reason || 'vendor_rejection',
        refunded_at: new Date().toISOString(),
        paystack_response: refundData,
      });

      transaction.metadata = {
        ...transaction.metadata,
        partial_refunds: partialRefunds,
        total_refunded: alreadyRefunded + refundAmount,
      };

      // If fully refunded, mark as reversed
      if (alreadyRefunded + refundAmount >= transaction.amount) {
        transaction.status = TransactionStatus.REVERSED;
      }

      await transaction.save();

      return { success: true, refundData };
    } catch (error: any) {
      return {
        success: false,
        error: error.response?.data?.message || error.message,
      };
    }
  }
}
