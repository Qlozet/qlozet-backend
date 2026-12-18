import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Wallet, WalletDocument } from './schema/wallet.schema';
import { TransactionService } from '../transactions/transactions.service';
import { TransactionType, TransactionStatus } from '../transactions/schema/transaction.schema';
import { PaymentService } from '../payment/payment.service';
import { NairaGatewayService } from '../payment/naira-gateway.service';
import { Business, BusinessDocument } from '../business/schemas/business.schema';
import { Return, ReturnDocument, ReturnStatus } from '../returns/schemas/return.schema';
import {
  BusinessEarning,
  BusinessEarningDocument,
} from '../business/schemas/business-earnings.schema';
import {
  PlatformSettings,
  PlatformSettingsDocument,
} from '../platform/schema/platformSettings.schema';
import { ObjectIdUtils } from '../../common/utils/objectId.utils';
import { StripeProvider } from '../payment-providers/stripe.provider';
import { buildStatementLines, statementTotals } from '../business/earnings-statement';

/** What refundToCard did; null from it means the order was not paid by a card we refund to. */
export interface CardRefundOutcome {
  /** Minor units sent back to the card (cents for USD, kobo for NGN). */
  refunded_minor: number;
  /** The charge's currency, e.g. USD or NGN. */
  currency: string;
  /** Naira still owed after the card refund: Stripe refused, or the charge ran out. The caller puts it in the wallet. */
  remaining: number;
  /**
   * Naira a split-paid card could not take, held for admin to pay by bank
   * transfer (a pending REFUND row, refund_type bank_transfer). Never put in
   * the wallet: split orders' money never sits with Qlozet.
   */
  manual?: number;
  /** The provider's error when it refused. */
  error?: string;
}

@Injectable()
export class WalletsService {
  private readonly logger = new Logger(WalletsService.name);

  constructor(
    @InjectModel(Wallet.name)
    private readonly walletModel: Model<WalletDocument>,
    @InjectModel(Business.name)
    private readonly businessModel: Model<BusinessDocument>,
    @InjectModel(PlatformSettings.name)
    private readonly platformSettingsModel: Model<PlatformSettingsDocument>,
    @InjectModel(Return.name)
    private readonly returnModel: Model<ReturnDocument>,
    @InjectModel(BusinessEarning.name)
    private readonly businessEarningsModel: Model<BusinessEarningDocument>,
    private readonly transactionService: TransactionService,
    private readonly paymentService: PaymentService,
    private readonly nairaGateway: NairaGatewayService,
    private readonly stripeProvider: StripeProvider,
  ) {}

  async getOrCreateWallet(opts: { business?: string; customer?: string }) {
    const { business, customer } = opts;
    if (!business && !customer) {
      throw new BadRequestException('business or customer is required');
    }

    // 1️⃣ Search wallet by business first
    let wallet: any | null = null;

    if (business) {
      // Match whether the wallet's business ref is an ObjectId or a legacy
      // string — otherwise an existing wallet is missed and a duplicate gets
      // created below (splitting the vendor's balance across two wallets).
      wallet = await this.walletModel.findOne(
        ObjectIdUtils.refMatch('business', business),
      );
    }

    // 2️⃣ If not found and customer is provided, search by customer
    if (!wallet && customer) {
      wallet = await this.walletModel.findOne(
        ObjectIdUtils.refMatch('customer', customer),
      );
    }

    // 3️⃣ Return if found
    if (wallet) {
      return wallet;
    }

    // 4️⃣ Create wallet
    // Cast the refs to ObjectIds — the lookups above query with
    // `new Types.ObjectId(...)`, so persisting the raw string ids here would
    // make this freshly-created wallet un-findable and spawn duplicates.
    wallet = new this.walletModel({
      business: ObjectIdUtils.toObjectId(business) ?? null,
      customer: ObjectIdUtils.toObjectId(customer) ?? null,
      balance: 0,
      pending_balance: 0,
      currency: 'NGN',
    });

    await wallet.save();
    return wallet;
  }

  // Fund wallet
  async fundWallet(
    amount: number,
    email: string,
    customerId?: string,
    businessId?: string,
  ) {
    // Split payments: shoppers pay each order by card and refunds go back to
    // the card, so there is nothing to top up for (and money waiting in a
    // wallet to pay stores is what we may not hold). Stores still top up, to
    // pay what they owe.
    if (!businessId && (await this.splitModeOn())) {
      throw new BadRequestException(
        'Adding money to your wallet is no longer available. Pay by card at checkout, and buy tokens by card from the token packs.',
      );
    }
    const wallet = await this.getOrCreateWallet({ business: businessId, customer: customerId });

    const transaction = await this.transactionService.create({
      initiator: wallet.customer,
      wallet: wallet.id,
      amount,
      type: TransactionType.FUND,
      channel: 'wallet_topup',
      description: `Funding wallet`,
    });

    const result = await this.nairaGateway.initialize(
      transaction.reference,
      email,
      // Vendors return to their own wallet page, not the shop.
      { returnTo: businessId ? 'vendor' : 'shop' },
    );

    return {
      walletId: wallet._id,
      transactionId: transaction._id,
      ...result.data,
      authorization_url: result.data?.paymentUrl,
    };
  }

  private async splitModeOn(): Promise<boolean> {
    try {
      const s: any = await this.platformSettingsModel.findOne().select('settlement_mode').lean();
      return s?.settlement_mode === 'split';
    } catch {
      return false;
    }
  }

  /**
   * A shopper's refunds, newest first, with where each one went: back to the
   * card, to the wallet, or waiting to be paid by bank transfer.
   */
  async customerRefunds(customerId: string, page = 1, size = 20) {
    const take = Math.min(Math.max(1, Number(size) || 20), 50);
    const skip = (Math.max(1, Number(page) || 1) - 1) * take;
    const { rows, total } = await this.transactionService.refundsForCustomer(customerId, skip, take);
    const destination = (r: any): 'card' | 'wallet' | 'bank_transfer' => {
      const t = r.metadata?.refund_type;
      if (t === 'naira_card' || t === 'stripe_card') return 'card';
      if (t === 'bank_transfer') return 'bank_transfer';
      return 'wallet';
    };
    const items = rows.map((r: any) => ({
      reference: r.reference,
      order_reference: r.metadata?.order_reference ?? null,
      amount: r.amount,
      currency: 'NGN',
      destination: destination(r),
      status:
        destination(r) === 'bank_transfer' && r.status === TransactionStatus.PENDING
          ? 'waiting_for_transfer'
          : r.status === TransactionStatus.SUCCESS
            ? 'refunded'
            : r.status,
      // Stripe refunds: what came back to the card in the paid currency.
      card_amount:
        r.metadata?.refund_type === 'stripe_card'
          ? { currency: r.metadata?.charge_currency, minor: r.metadata?.refund_amount_minor }
          : null,
      reason: r.metadata?.reason ?? null,
      description: r.description ?? null,
      created_at: r.createdAt,
    }));
    return { items, total, page: Math.max(1, Number(page) || 1), size: take };
  }

  /**
   * A store's earnings statement for a period (default the last 30 days, at
   * most 92): each sale and how it was paid, and everything taken back or
   * paid out, with what the store owes now.
   */
  async vendorStatement(businessId: string, opts: { from?: string; to?: string } = {}) {
    const DAY = 86_400_000;
    const to = opts.to ? new Date(opts.to) : new Date();
    if (opts.to && /^\d{4}-\d{2}-\d{2}$/.test(opts.to)) to.setUTCHours(23, 59, 59, 999);
    let from = opts.from ? new Date(opts.from) : new Date(to.getTime() - 30 * DAY);
    if (isNaN(to.getTime()) || isNaN(from.getTime())) {
      throw new BadRequestException('Dates must look like 2026-12-01.');
    }
    if (to.getTime() - from.getTime() > 92 * DAY) from = new Date(to.getTime() - 92 * DAY);
    const range = { $gte: from, $lte: to };

    const wallet: any = await this.walletModel
      .findOne(ObjectIdUtils.refMatch('business', businessId))
      .lean();
    const [earnings, txs, settings] = await Promise.all([
      this.businessEarningsModel
        .find({ ...ObjectIdUtils.refMatch('business', businessId), createdAt: range })
        .sort({ createdAt: -1 })
        .limit(1000)
        .lean(),
      wallet
        ? this.transactionService.walletHistoryBetween(String(wallet._id), from, to)
        : Promise.resolve([] as any[]),
      this.platformSettingsModel.findOne().select('settlement_mode split_debt_limit').lean(),
    ]);

    const orderIds = [...new Set((earnings as any[]).map((e) => String(e.order)).filter(Boolean))];
    const Order = (this.walletModel as any).db?.models?.['Order'];
    const orders: any[] =
      Order && orderIds.length
        ? await Order.find({ _id: { $in: orderIds } }).select('reference').lean()
        : [];
    const refs = new Map(orders.map((o) => [String(o._id), o.reference]));

    const lines = buildStatementLines(earnings as any[], txs as any[], refs);
    const owed = Number(wallet?.owed_balance) || 0;
    const reserved = Number(wallet?.owed_reserved) || 0;
    return {
      period: { from: from.toISOString(), to: to.toISOString() },
      settlement_mode: (settings as any)?.settlement_mode ?? 'wallet',
      totals: statementTotals(lines),
      wallet: {
        // Held by Qlozet: part of a sale the split couldn't carry, or a sale
        // paid the old way. Paid out as before.
        balance: Number(wallet?.balance) || 0,
        pending_balance: Number(wallet?.pending_balance) || 0,
      },
      owed: {
        amount: Math.round((owed + reserved) * 100) / 100,
        // Already set aside from a payment that is going through now.
        being_recovered: reserved,
        limit: Number((settings as any)?.split_debt_limit ?? 50000),
      },
      lines,
    };
  }

  // Credit wallet after successful funding
  async creditWallet(walletId: string, amount: number) {
    // Atomic $inc — NOT read-modify-write. Refunds are frequently issued
    // concurrently (e.g. the auto-reject cron fires many at once, often for the
    // same customer), and `balance += amount; save()` loses all but the last
    // write — so recorded refunds never reach the balance. $inc is race-safe.
    const wallet = await this.walletModel.findByIdAndUpdate(
      walletId,
      { $inc: { balance: amount }, $set: { last_transaction_at: new Date() } },
      { new: true },
    );
    if (!wallet) throw new NotFoundException('Wallet not found');
    // A store's money pays what it owes first (reconcileBusinessWallet does
    // the same). This is also how a store pays its debt: it tops up.
    if (wallet.business && (wallet.owed_balance || 0) > 0) {
      await this.settleOwed(wallet.business as any).catch((err: any) =>
        this.logger.warn(`[Wallet] Could not settle owed for ${wallet.business}: ${err?.message}`),
      );
    }
    return wallet;
  }

  // Debit wallet
  async debitWallet(walletId: string, amount: number) {
    // Atomic conditional debit: only applies when the balance actually covers
    // it, so concurrent debits can neither overdraw nor lose updates.
    const wallet = await this.walletModel.findOneAndUpdate(
      { _id: walletId, balance: { $gte: amount } },
      { $inc: { balance: -amount }, $set: { last_transaction_at: new Date() } },
      { new: true },
    );
    if (!wallet) {
      // Disambiguate: missing wallet vs insufficient funds.
      const exists = await this.walletModel.exists({ _id: walletId });
      if (!exists) throw new NotFoundException('Wallet not found');
      throw new BadRequestException('Insufficient balance');
    }
    return wallet;
  }

  /**
   * Adjust a business wallet's ledger buckets by signed deltas.
   * Used to reverse vendor earnings on cancellations, rejections and returns
   * so the wallet stays in sync with the BusinessEarning records.
   * Buckets are clamped at 0 (consistent with earnings/penalty handling elsewhere).
   */
  async reconcileBusinessWallet(
    businessId: string | Types.ObjectId,
    deltas: { pending?: number; balance?: number },
    // When money is taken from the spendable balance, write the matching
    // REFUND entry to the vendor's history (only what actually left the
    // balance; a shortfall is booked when it is recovered). Without it the
    // history stops adding up to the balance.
    ledger?: { order?: any; description: string; metadata?: Record<string, any> },
  ) {
    const pendingDelta = deltas.pending ?? 0;
    const balanceDelta = deltas.balance ?? 0;
    if (pendingDelta === 0 && balanceDelta === 0) return null;

    const wallet = await this.walletModel.findOne(
      ObjectIdUtils.refMatch('business', businessId),
    );
    if (!wallet) {
      this.logger.warn(
        `[WalletReconcile] No wallet for business ${businessId}; skipping (pending=${pendingDelta}, balance=${balanceDelta})`,
      );
      return null;
    }

    // Pending is bookkeeping (it mirrors the unreleased earning rows), so a
    // shortfall there is drift, not money: floor it and say so.
    const newPending = (wallet.pending_balance || 0) + pendingDelta;
    if (newPending < 0) {
      this.logger.warn(
        `[WalletReconcile] business=${businessId} pending would go to ${newPending}; flooring at 0 (earning rows and pending_balance have drifted)`,
      );
    }
    wallet.pending_balance = Math.max(0, newPending);

    // Spendable balance is real money. Taking more than it holds means the
    // vendor already withdrew it: book the difference as owed, so the next
    // release pays it back and withdrawals stay blocked until it is cleared.
    // Crediting pays owed money down first, for the same reason.
    let shortfall = 0;
    let recovered = 0;
    const before = wallet.balance || 0;
    if (balanceDelta < 0) {
      const take = Math.min(before, -balanceDelta);
      shortfall = -balanceDelta - take;
      wallet.balance = before - take;
      if (shortfall > 0) {
        wallet.owed_balance = (wallet.owed_balance || 0) + shortfall;
        this.logger.warn(
          `[WalletReconcile] business=${businessId} owed ₦${-balanceDelta} but held ₦${before}; ₦${shortfall} booked as owed (now ₦${wallet.owed_balance})`,
        );
      }
    } else if (balanceDelta > 0) {
      wallet.balance = before + balanceDelta;
      recovered = Math.min(wallet.balance, wallet.owed_balance || 0);
      if (recovered > 0) {
        wallet.balance -= recovered;
        wallet.owed_balance = (wallet.owed_balance || 0) - recovered;
      }
    }
    wallet.last_transaction_at = new Date();
    await wallet.save();
    if (recovered > 0) {
      await this.recordDebtRecovery(wallet, recovered);
    }
    const taken = balanceDelta < 0 ? -balanceDelta - shortfall : 0;
    if (ledger && taken > 0) {
      try {
        await this.transactionService.create({
          wallet: wallet._id as any,
          order: ledger.order ?? undefined,
          type: TransactionType.REFUND,
          amount: taken,
          status: TransactionStatus.SUCCESS,
          channel: 'refund',
          payment_method: 'wallet',
          description: ledger.description,
          metadata: {
            business_id: wallet.business?.toString(),
            clawback: true,
            ...(ledger.metadata ?? {}),
          },
        } as any);
      } catch (err: any) {
        this.logger.warn(`[WalletReconcile] Could not record clawback entry: ${err.message}`);
      }
    }

    this.logger.log(
      `[WalletReconcile] business=${businessId} pending${pendingDelta >= 0 ? '+' : ''}${pendingDelta} balance${balanceDelta >= 0 ? '+' : ''}${balanceDelta} → pending=${wallet.pending_balance} balance=${wallet.balance} owed=${wallet.owed_balance || 0}`,
    );

    // Callers that mirror the claw-back in the vendor's ledger book only what
    // actually left the balance; the rest is booked when it is recovered.
    (wallet as any).shortfall = shortfall;
    return wallet;
  }

  /**
   * Pay down what the vendor owes from their spendable balance. Called before
   * a withdrawal and by the release cron after a credit lands, so owed money
   * is always settled before the vendor can take anything out.
   */
  async settleOwed(businessId: string | Types.ObjectId): Promise<number> {
    const wallet = await this.walletModel.findOne(
      ObjectIdUtils.refMatch('business', businessId),
    );
    if (!wallet) return 0;
    const owed = wallet.owed_balance || 0;
    const take = Math.min(owed, wallet.balance || 0);
    if (take <= 0) return 0;
    const updated = await this.walletModel.findOneAndUpdate(
      { _id: wallet._id, balance: { $gte: take }, owed_balance: { $gte: take } },
      { $inc: { balance: -take, owed_balance: -take }, $set: { last_transaction_at: new Date() } },
      { new: true },
    );
    if (!updated) return 0;
    await this.recordDebtRecovery(updated, take);
    this.logger.log(
      `[WalletReconcile] business=${businessId} recovered ₦${take} owed → balance=${updated.balance} owed=${updated.owed_balance}`,
    );
    return take;
  }

  private async recordDebtRecovery(wallet: WalletDocument, amount: number) {
    try {
      await this.transactionService.create({
        wallet: wallet._id as any,
        type: TransactionType.DEBIT,
        amount,
        status: TransactionStatus.SUCCESS,
        channel: 'debt_recovery',
        payment_method: 'wallet',
        description: 'Recovered money owed from a refunded order',
        metadata: {
          business_id: wallet.business?.toString(),
          debt_recovery: true,
        },
      });
    } catch (err: any) {
      this.logger.warn(`[WalletReconcile] Could not record debt recovery: ${err.message}`);
    }
  }

  /**
   * Refund a customer for (part of) an order, into their wallet: instant,
   * in-app and re-spendable, and no gateway refund API in the loop. Every
   * refund path (cancellation, return, dispute) lands here with the EXACT
   * amount; the gateway-side helper refunded the whole original charge, so a
   * one-item return on a multi-vendor card order sent the entire order back.
   */
  async refundToCustomerWallet(opts: {
    order: { _id: any; reference?: string; customer?: any };
    amount: number;
    reason: string;
    description?: string;
    metadata?: Record<string, any>;
  }): Promise<{ walletId: string | null; card?: CardRefundOutcome | null } | null> {
    const { order, amount, reason } = opts;
    if (!(amount > 0)) return null;
    const customerId = order.customer?.toString?.() ?? String(order.customer ?? '');
    if (!customerId) {
      this.logger.error(
        `[Refund] Order ${order.reference ?? order._id} has no customer; cannot refund ₦${amount}`,
      );
      return null;
    }
    // A dollar or split-paid card payment goes back to the card (see
    // refundToCard); only what a dollar card could not take lands in the wallet.
    const card = await this.refundToCard(opts);
    const toWallet = card ? card.remaining : amount;
    if (!(toWallet > 0)) return { walletId: null, card };
    const wallet = await this.getOrCreateWallet({ customer: customerId });
    const walletId = String((wallet as any)._id);
    await this.creditWallet(walletId, toWallet);
    await this.transactionService.create({
      initiator: new Types.ObjectId(customerId),
      order: order._id,
      wallet: (wallet as any)._id,
      type: TransactionType.REFUND,
      amount: toWallet,
      status: TransactionStatus.SUCCESS,
      description:
        opts.description ?? `Refund for order ${order.reference ?? ''}: ${reason}`,
      channel: 'refund',
      metadata: {
        order_reference: order.reference,
        refund_type: 'wallet',
        reason,
        ...(card?.error ? { card_refund_failed: card.error } : {}),
        ...(opts.metadata ?? {}),
      },
    });
    this.logger.log(
      `[Refund] ₦${toWallet} credited to customer ${customerId}'s wallet for order ${order.reference ?? order._id} (${reason})`,
    );
    return { walletId, card };
  }

  /**
   * Refund (part of) an order paid by card through Stripe back to that card,
   * in the currency the customer paid, at the rate locked at checkout. A
   * shopper abroad can't use naira anywhere but Qlozet and would lose on the
   * exchange, so dollar payments never go to the naira wallet.
   *
   * `amount` is naira, as every refund path works it out. It is converted
   * with the charge's own rate, so refunding a whole order gives back exactly
   * what was charged, and the refunds on a charge never exceed it.
   *
   * Returns null when the order wasn't paid through Stripe (refund to the
   * wallet as before). Otherwise `remaining` is the naira the card could not
   * take (Stripe refused, or the charge ran out): the caller puts that in the
   * wallet, so the customer is never left with nothing. Never throws.
   */
  async refundToStripeCard(opts: {
    order: { _id: any; reference?: string; customer?: any };
    amount: number;
    reason: string;
    description?: string;
    metadata?: Record<string, any>;
  }): Promise<CardRefundOutcome | null> {
    const { order, reason } = opts;
    if (!(opts.amount > 0)) return null;
    let charges: any[];
    try {
      charges = await this.transactionService.stripeChargesForOrder(String(order._id));
    } catch (err: any) {
      this.logger.error(
        `[Refund] Could not look up card charges for ${order.reference ?? order._id}: ${err?.message}`,
      );
      return null;
    }
    if (!charges?.length) return null;

    const round2 = (n: number) => Math.round(n * 100) / 100;
    let remaining = round2(opts.amount);
    let refundedMinor = 0;
    let currency = String(charges[0].metadata?.charge_currency ?? 'USD').toUpperCase();
    let error: string | undefined;

    for (const charge of charges) {
      if (remaining <= 0) break;
      const m = charge.metadata ?? {};
      const rate = Number(m.fx_rate);
      const chargeMinor = Number(m.charge_amount_minor);
      currency = String(m.charge_currency ?? currency).toUpperCase();
      if (!(rate > 0) || !(chargeMinor > 0)) {
        error = `charge ${charge.reference} has no locked rate`;
        break;
      }
      try {
        const already = await this.transactionService.stripeRefundedMinor(charge.reference);
        const left = chargeMinor - already;
        if (left <= 0) continue;
        const wanted = Math.round(remaining * rate * 100);
        // One cent either way is rounding between naira and cents: the
        // charge is then used up and the naira fully paid.
        const minor = Math.min(wanted, left);
        if (minor < 1) {
          remaining = 0;
          break;
        }
        const naira = wanted - minor <= 1 ? remaining : round2(minor / rate / 100);
        const result = await this.stripeProvider.partialRefund(charge.reference, minor, {
          // Same charge, same refunds so far, same amount: a retry after a
          // crash returns Stripe's first refund instead of making a second.
          idempotencyKey: `qlozet-refund:${charge.reference}:${already}:${minor}`,
        });
        await this.transactionService.create({
          initiator: order.customer ? new Types.ObjectId(String(order.customer)) : undefined,
          order: order._id,
          type: TransactionType.REFUND,
          amount: naira,
          status: TransactionStatus.SUCCESS,
          description:
            opts.description ?? `Refund for order ${order.reference ?? ''}: ${reason}`,
          channel: 'refund',
          metadata: {
            order_reference: order.reference,
            refund_type: 'stripe_card',
            reason,
            original_transaction: charge.reference,
            charge_currency: currency,
            refund_amount_minor: minor,
            fx_rate: rate,
            stripe_refund_id: (result?.raw as any)?.id,
            ...(opts.metadata ?? {}),
          },
        } as any);
        refundedMinor += minor;
        remaining = round2(remaining - naira);
        this.logger.log(
          `[Refund] ${currency} ${(minor / 100).toFixed(2)} (₦${naira}) refunded to the card for order ${order.reference ?? order._id} (${reason})`,
        );
      } catch (err: any) {
        error = err?.message ?? String(err);
        this.logger.error(
          `[Refund] Card refund failed for order ${order.reference ?? order._id} (${reason}): ${error}. ₦${remaining} goes to the wallet instead.`,
        );
        break;
      }
    }
    return { refunded_minor: refundedMinor, currency, remaining: Math.max(0, remaining), ...(error ? { error } : {}) };
  }

  /**
   * Send a refund back to the card that paid: a dollar (Stripe) charge, or a
   * naira charge that was split to the stores. Null when the order was paid
   * neither way (the caller refunds to the wallet as before).
   */
  async refundToCard(opts: {
    order: { _id: any; reference?: string; customer?: any };
    amount: number;
    reason: string;
    description?: string;
    metadata?: Record<string, any>;
    /** Refund this charge first (a bespoke balance paid after the order closed). */
    chargeReference?: string;
  }): Promise<CardRefundOutcome | null> {
    const stripe = await this.refundToStripeCard(opts);
    if (stripe) return stripe;
    return this.refundToSplitCard(opts);
  }

  /**
   * Refund (part of) an order paid by naira card with a split back to that
   * card, through the provider that took it (Flutterwave or Paystack). The
   * stores were paid at checkout, so the money can't come from a wallet: it
   * goes back to the card, and what the card can't take (refused, or more
   * than was charged) is held for admin to pay by bank transfer. Each
   * store's share of the refund is already in its owed balance (the earnings
   * reversal), which the next split recovers. Never throws.
   */
  async refundToSplitCard(opts: {
    order: { _id: any; reference?: string; customer?: any };
    amount: number;
    reason: string;
    description?: string;
    metadata?: Record<string, any>;
    chargeReference?: string;
  }): Promise<CardRefundOutcome | null> {
    const { order, reason } = opts;
    if (!(opts.amount > 0)) return null;
    let charges: any[];
    try {
      charges = await this.transactionService.splitChargesForOrder(String(order._id));
    } catch (err: any) {
      this.logger.error(
        `[Refund] Could not look up split charges for ${order.reference ?? order._id}: ${err?.message}`,
      );
      return null;
    }
    if (!charges?.length) return null;
    if (opts.chargeReference) {
      charges = [
        ...charges.filter((c) => c.reference === opts.chargeReference),
        ...charges.filter((c) => c.reference !== opts.chargeReference),
      ];
    }

    let remainingKobo = Math.round(opts.amount * 100);
    let refundedKobo = 0;
    let error: string | undefined;
    const description = opts.description ?? `Refund for order ${order.reference ?? ''}: ${reason}`;
    const initiator = order.customer ? new Types.ObjectId(String(order.customer)) : undefined;

    for (const charge of charges) {
      if (remainingKobo <= 0) break;
      try {
        const already = await this.transactionService.nairaRefundedKobo(charge.reference);
        const left = Math.round(Number(charge.amount) * 100) - already;
        if (left <= 0) continue;
        const kobo = Math.min(remainingKobo, left);
        const provider = charge.metadata?.split?.provider ?? charge.metadata?.payment_method;
        const raw = await this.nairaGateway.refundCard(charge.reference, kobo / 100);
        await this.transactionService.create({
          initiator,
          order: order._id,
          type: TransactionType.REFUND,
          amount: kobo / 100,
          // The provider has accepted it; the card shows it in a few days.
          status: TransactionStatus.SUCCESS,
          description,
          channel: 'refund',
          metadata: {
            order_reference: order.reference,
            refund_type: 'naira_card',
            reason,
            original_transaction: charge.reference,
            refund_amount_kobo: kobo,
            provider,
            provider_refund_id: (raw as any)?.id ?? null,
            ...(opts.metadata ?? {}),
          },
        } as any);
        refundedKobo += kobo;
        remainingKobo -= kobo;
        this.logger.log(
          `[Refund] ₦${kobo / 100} refunded to the card (${provider}) for order ${order.reference ?? order._id} (${reason})`,
        );
      } catch (err: any) {
        error = err?.message ?? String(err);
        this.logger.error(
          `[Refund] Card refund failed for order ${order.reference ?? order._id} (${reason}): ${error}. ₦${remainingKobo / 100} is held for a bank transfer.`,
        );
        break;
      }
    }

    let manual: number | undefined;
    if (remainingKobo > 0) {
      manual = remainingKobo / 100;
      try {
        await this.transactionService.create({
          initiator,
          order: order._id,
          type: TransactionType.REFUND,
          amount: manual,
          status: TransactionStatus.PENDING,
          description: `${description} (to be paid by bank transfer)`,
          channel: 'refund',
          metadata: {
            order_reference: order.reference,
            refund_type: 'bank_transfer',
            reason,
            original_transaction: charges[0].reference,
            ...(error ? { card_refund_failed: error } : { card_refund_failed: 'more than the card charge' }),
            ...(opts.metadata ?? {}),
          },
        } as any);
      } catch (err: any) {
        this.logger.error(
          `[Refund] Could not record the bank-transfer refund of ₦${manual} for ${order.reference ?? order._id}: ${err?.message}`,
        );
      }
    }
    return {
      refunded_minor: refundedKobo,
      currency: 'NGN',
      remaining: 0,
      ...(manual ? { manual } : {}),
      ...(error ? { error } : {}),
    };
  }

  /** Refunds held for admin to pay by bank transfer, oldest first. */
  async listManualRefunds(status: 'pending' | 'paid' = 'pending') {
    return this.transactionService.manualRefunds(status);
  }

  /**
   * Everything the admin console's vendor wallet panel shows, in one read.
   * Read-only on purpose: it never creates a wallet (getOrCreateWallet would)
   * and never settles debt, so looking at a vendor does not change them.
   * Money is a number including 0; only a genuinely absent value is null.
   */
  async getAdminVendorWallet(businessId: string) {
    if (!Types.ObjectId.isValid(businessId)) {
      throw new NotFoundException('Vendor not found');
    }
    const bid = new Types.ObjectId(businessId);
    const business: any = await this.businessModel
      .findById(bid)
      .select(
        'business_name payout_rail payout_bank_name payout_account_name payout_account_number transfer_recipient_code split_ready split_backup_ready subaccount_error subaccount_attempted_at',
      )
      .lean();
    if (!business) throw new NotFoundException('Vendor not found');

    const wallet: any = await this.walletModel
      .findOne(ObjectIdUtils.refMatch('business', businessId))
      .lean();
    const earningsMatch = ObjectIdUtils.refMatch('business', businessId);

    const [earnings, firstDue, settings, payouts] = await Promise.all([
      this.businessEarningsModel.aggregate<{
        _id: { released: boolean; scheduled: boolean };
        net: number;
        gross: number;
        commission: number;
        rows: number;
      }>([
        { $match: earningsMatch },
        {
          $group: {
            _id: {
              released: '$released',
              scheduled: { $ne: [{ $ifNull: ['$release_date', null] }, null] },
            },
            net: { $sum: '$net_amount' },
            gross: { $sum: '$amount' },
            commission: { $sum: '$commission' },
            rows: { $sum: 1 },
          },
        },
      ]),
      this.businessEarningsModel
        .find({ ...earningsMatch, released: false, release_date: { $ne: null } })
        .sort({ release_date: 1 })
        .limit(1)
        .select('release_date')
        .lean(),
      this.platformSettingsModel.findOne().select('minimum_payout').lean(),
      this.transactionService.payoutSummary(businessId, wallet?._id ?? null),
    ]);

    const sum = (pick: (g: (typeof earnings)[number]) => boolean, key: 'net' | 'gross' | 'commission') =>
      earnings.filter(pick).reduce((t, g) => t + (g[key] || 0), 0);
    const lifetimeNet = sum(() => true, 'net');
    const lifetimeGross = sum(() => true, 'gross');
    const lifetimeCommission = sum(() => true, 'commission');
    const releasedNet = sum((g) => g._id.released === true, 'net');
    const unreleasedNet = sum((g) => g._id.released !== true, 'net');
    const awaitingDelivery = sum((g) => g._id.released !== true && !g._id.scheduled, 'net');

    // The next release is every scheduled row due on the earliest due day.
    let nextRelease: { date: Date; amount: number } | null = null;
    const first: any = firstDue[0];
    if (first?.release_date) {
      const day = new Date(first.release_date);
      const end = new Date(day);
      end.setUTCHours(23, 59, 59, 999);
      const due = await this.businessEarningsModel.aggregate<{ amount: number }>([
        { $match: { ...earningsMatch, released: false, release_date: { $ne: null, $lte: end } } },
        { $group: { _id: null, amount: { $sum: '$net_amount' } } },
      ]);
      nextRelease = { date: day, amount: due[0]?.amount ?? 0 };
    }

    const balance = Number(wallet?.balance ?? 0);
    const pending = Number(wallet?.pending_balance ?? 0);
    const owed = Number(wallet?.owed_balance ?? 0);
    const paid = payouts.by_status;
    const accountNumber: string = business.payout_account_number || '';

    return {
      business_id: businessId,
      business_name: business.business_name ?? null,
      has_wallet: !!wallet,
      currency: wallet?.currency ?? 'NGN',
      status: wallet?.status ?? null,
      last_transaction_at: wallet?.last_transaction_at ?? null,

      balance,
      pending_balance: pending,
      owed_balance: owed,
      // Set aside from a split payment going through now (phase 3).
      owed_reserved: Number(wallet?.owed_reserved ?? 0),
      // Nothing is held back for open returns or disputes (Paystack: no
      // conditional holds, see business/settlement.ts). Kept at 0 for the
      // admin panel. Owed money is a debt, not a hold: it blocks withdrawals
      // until later earnings repay it.
      withdrawal_hold: 0,
      available_to_withdraw: owed > 0 ? 0 : Math.max(0, balance),
      minimum_payout: Number((settings as any)?.minimum_payout ?? 2000),

      lifetime: {
        gross: lifetimeGross,
        commission: lifetimeCommission,
        net: lifetimeNet,
        released: releasedNet,
      },
      unreleased_earnings: unreleasedNet,
      awaiting_delivery: awaitingDelivery,
      // pending_balance is a running total; the earnings rows are the truth.
      // A difference means the two drifted and is worth a look.
      pending_drift: Math.round((pending - unreleasedNet) * 100) / 100,
      next_release: nextRelease,

      payouts: {
        total_withdrawn: paid.success?.amount ?? 0,
        in_flight: paid.pending?.amount ?? 0,
        failed_count: (paid.failed?.count ?? 0) + (paid.reversed?.count ?? 0),
        count: Object.values(paid).reduce((t, g) => t + g.count, 0),
        last: payouts.last,
      },

      payout_account: {
        linked: !!business.transfer_recipient_code,
        rail: business.payout_rail ?? 'paystack',
        bank_name: business.payout_bank_name ?? null,
        account_name: business.payout_account_name ?? null,
        account_number: accountNumber ? `******${accountNumber.slice(-4)}` : null,
        // Split payments: can each provider pay this store directly?
        split: {
          flutterwave: business.split_ready === true,
          paystack: business.split_backup_ready === true,
          problem: business.subaccount_error ?? null,
          checked_at: business.subaccount_attempted_at ?? null,
        },
      },
    };
  }

  // Get wallet balance
  async getWallet(customerId?: string, businessId?: string) {
    const wallet = await this.getOrCreateWallet({ business: businessId, customer: customerId });
    return wallet;
  }

  /**
   * Vendor requests a withdrawal from their wallet balance.
   * Validates minimum payout, sufficient balance, and linked bank account.
   * Debits wallet immediately and queues a Paystack transfer.
   */
  async requestWithdrawal(businessId: string, amount: number) {
    const settings = await this.platformSettingsModel.findOne().lean();
    const minPayout = (settings as any)?.minimum_payout ?? 2000;

    if (amount < minPayout) {
      throw new BadRequestException(
        `Minimum withdrawal is ₦${minPayout.toLocaleString()}`,
      );
    }

    // Find vendor wallet
    const wallet = await this.walletModel.findOne(
      ObjectIdUtils.refMatch('business', businessId),
    );
    if (!wallet) {
      throw new NotFoundException('Vendor wallet not found');
    }

    // Owed money is settled before anything can leave. Nothing is held back
    // for an open return (see business/settlement.ts).
    const recovered = await this.settleOwed(businessId);
    if (recovered > 0) {
      wallet.balance = (wallet.balance || 0) - recovered;
      wallet.owed_balance = (wallet.owed_balance || 0) - recovered;
    }
    if ((wallet.owed_balance || 0) > 0) {
      throw new BadRequestException(
        `₦${(wallet.owed_balance || 0).toLocaleString()} from refunded orders is still owed; it is taken from your next earnings release before withdrawals reopen.`,
      );
    }
    const available = Math.max(0, wallet.balance || 0);
    if (available < amount) {
      throw new BadRequestException(
        `Insufficient wallet balance. Available: ₦${available.toLocaleString()}`,
      );
    }

    // Validate vendor has a bank account linked
    const business = await this.businessModel.findById(businessId);
    if (!business?.transfer_recipient_code) {
      throw new BadRequestException(
        'Please link a bank account before withdrawing. Go to Settings → Payout.',
      );
    }

    // Debit wallet immediately (prevents double-withdrawal)
    await this.debitWallet((wallet._id as any).toString(), amount);

    // Create a pending payout transaction. A withdrawal is money LEAVING the
    // vendor's wallet, so it must be a DEBIT (it was previously mistyped as
    // CREDIT). Link it to the wallet so it surfaces in the vendor's ledger.
    const transaction = await this.transactionService.create({
      initiator: business.created_by?.id,
      wallet: wallet._id as any,
      type: TransactionType.DEBIT,
      amount,
      status: TransactionStatus.PENDING,
      description: `Withdrawal request for ${business.business_name}`,
      channel: 'payout',
      metadata: {
        business_id: businessId,
        business_name: business.business_name,
        withdrawal: true,
      },
    });

    // Send payout via Paystack
    try {
      const payoutReference = await this.nairaGateway.payout(
        businessId,
        amount,
        `Withdrawal for ${business.business_name}`,
        // Reuse the DEBIT ledger entry created above — without this, sendPayout
        // creates a second transaction and the vendor sees a duplicate pair.
        transaction.reference,
      );

      this.logger.log(
        `[Withdrawal] ₦${amount.toLocaleString()} payout initiated for ${business.business_name} (ref: ${payoutReference})`,
      );
    } catch (err) {
      // If payout fails to even initiate, reverse the up-front wallet debit and
      // mark the pending payout transaction FAILED so it doesn't linger in the
      // vendor's ledger as a perpetually-pending debit.
      this.logger.error(
        `[Withdrawal] Payout failed for ${business.business_name}: ${err.message}. Reversing wallet debit.`,
      );
      await this.creditWallet((wallet._id as any).toString(), amount);
      try {
        await this.transactionService.updateStatus(
          transaction.reference,
          TransactionStatus.FAILED,
        );
      } catch (statusErr: any) {
        this.logger.error(
          `[Withdrawal] Could not mark transaction ${transaction.reference} FAILED: ${statusErr.message}`,
        );
      }
      // Surface the underlying reason (e.g. the Transfers-OTP guidance) so the
      // vendor knows what to fix, rather than a generic "try again later".
      const reason =
        err instanceof BadRequestException
          ? err.message
          : 'Please try again later.';
      throw new BadRequestException(
        `Withdrawal failed and your wallet has been restored. ${reason}`,
      );
    }

    return {
      message: `Withdrawal of ₦${amount.toLocaleString()} is being processed. You'll be notified when it lands in your bank.`,
      data: { reference: transaction.reference, amount },
    };
  }
}
