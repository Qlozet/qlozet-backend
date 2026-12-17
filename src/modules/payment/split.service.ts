import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import {
  Business,
  BusinessDocument,
} from '../business/schemas/business.schema';
import { PlatformService } from '../platform/platform.service';
import {
  SplitLine,
  SplitPlan,
  balanceCommissionOn,
  buildSplitPlan,
  commissionOn,
  commissionRuleFrom,
  flutterwaveSubaccounts,
  paystackSplit,
} from './split';

export type SplitProvider = 'flutterwave' | 'paystack';

/**
 * Works out, for a payment that is about to start, how much goes straight to
 * each store (docs/split-payments-plan.md, phase 2). Only when the admin
 * setting `settlement_mode` is 'split'; otherwise payments work as before.
 */
@Injectable()
export class SplitService {
  private readonly logger = new Logger(SplitService.name);

  constructor(
    private readonly platformService: PlatformService,
    @InjectModel(Business.name)
    private readonly businessModel: Model<BusinessDocument>,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  async splitModeOn(): Promise<boolean> {
    try {
      const s: any = await this.platformService.getSettings();
      return s?.settlement_mode === 'split';
    } catch {
      return false;
    }
  }

  /**
   * The split for a ledger transaction, or null when it pays no store:
   * split mode off, a wallet top-up, a reservation fee, anything without an
   * order. A bespoke balance pays only the tailor.
   */
  async planFor(tx: any): Promise<SplitPlan | null> {
    if (!tx?.order) return null;
    if (tx.wallet) return null; // a wallet top-up
    if (tx.metadata?.channel === 'reservation' || tx.channel === 'reservation')
      return null;
    if (!(await this.splitModeOn())) return null;

    const Order = this.connection.models['Order'];
    if (!Order) return null;
    const order: any = await Order.findById(tx.order).lean();
    if (!order) return null;
    if (order.type === 'reservation') return null;

    const settings: any = await this.platformService.getSettings();
    const rule = commissionRuleFrom(settings);
    const lines: SplitLine[] = [];

    if (tx.metadata?.bespoke_balance) {
      const gross = Number(order.payment_plan?.balance_amount) || 0;
      const tailor = order.payment_plan?.tailor
        ? String(order.payment_plan.tailor)
        : '';
      lines.push({
        business: tailor,
        gross,
        commission: balanceCommissionOn(gross, rule),
      });
    } else {
      for (const item of order.items ?? []) {
        const gross = Number(item.total_price) || 0;
        lines.push({
          business: item.business ? String(item.business) : '',
          gross,
          commission: commissionOn(gross, rule),
        });
        // A fabric from another shop, applied to a tailor's item: that shop
        // is paid for it separately (recordBusinessEarnings does the same).
        const fabric = Number(item.pricing?.external_fabric) || 0;
        if (fabric > 0 && item.applied_fabric) {
          const shop = await this.fabricShopOf(item.applied_fabric);
          if (shop)
            lines.push({
              business: shop,
              gross: fabric,
              commission: commissionOn(fabric, rule),
            });
        }
      }
    }

    const plan = buildSplitPlan(Number(tx.amount) || 0, lines);
    return plan.shares.length ? plan : null;
  }

  private async fabricShopOf(productId: any): Promise<string | null> {
    const Product = this.connection.models['Product'];
    if (!Product || !Types.ObjectId.isValid(String(productId))) return null;
    const p: any = await Product.findById(productId).select('business').lean();
    const b = p?.business?._id ?? p?.business;
    return b ? String(b) : null;
  }

  /**
   * Which providers can carry this split: every store in it needs a
   * subaccount there, for its current bank. A provider that can't is skipped,
   * never used without the split.
   */
  async readiness(plan: SplitPlan): Promise<{
    flutterwave: ((b: string) => string | null) | null;
    paystack: ((b: string) => string | null) | null;
    notReady: string[];
  }> {
    const ids = plan.shares
      .filter((s) => s.amount_kobo > 0)
      .map((s) => s.business);
    const stores: any[] = await this.businessModel
      .find({ _id: { $in: ids.filter((i) => Types.ObjectId.isValid(i)) } })
      .select(
        'business_name split_ready split_backup_ready flutterwave_subaccount_id paystack_subaccount_code',
      )
      .lean();
    const byId = new Map(stores.map((b) => [String(b._id), b]));
    const flw = ids.every(
      (i) => byId.get(i)?.split_ready && byId.get(i)?.flutterwave_subaccount_id,
    );
    const ps = ids.every(
      (i) =>
        byId.get(i)?.split_backup_ready &&
        byId.get(i)?.paystack_subaccount_code,
    );
    const notReady = ids
      .filter((i) => !byId.get(i)?.split_ready)
      .map((i) => byId.get(i)?.business_name || i);
    return {
      flutterwave: flw
        ? (b) => byId.get(b)?.flutterwave_subaccount_id ?? null
        : null,
      paystack: ps
        ? (b) => byId.get(b)?.paystack_subaccount_code ?? null
        : null,
      notReady,
    };
  }

  /** The provider-specific split to send with the payment. */
  format(
    provider: SplitProvider,
    plan: SplitPlan,
    subaccountOf: (b: string) => string | null,
  ) {
    return provider === 'flutterwave'
      ? flutterwaveSubaccounts(plan, subaccountOf)
      : paystackSplit(plan, subaccountOf);
  }

  /**
   * Did Paystack apply the split we sent? Its verify response and webhook
   * carry the split it used. Without one, the whole payment landed with
   * Qlozet, and the stores are paid the old way instead.
   */
  static paystackApplied(data: any): boolean {
    return !!(
      (Array.isArray(data?.split?.shares?.subaccounts) &&
        data.split.shares.subaccounts.length) ||
      data?.split?.id ||
      data?.subaccount?.subaccount_code
    );
  }
}
