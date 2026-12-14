import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { TokenService } from '../wallets/token.service';
import {
  PlatformSettings,
  PlatformSettingsDocument,
} from '../platform/schema/platformSettings.schema';
import { ReturnStatus } from '../returns/schemas/return.schema';
import { DisputeStatus } from '../disputes/schemas/dispute.schema';
import { JobState } from '../../common/schemas/job-status.schema';
import { REWARD_LOOKBACK_DAYS, rewardBlock } from './order-token-reward';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Earlier code paid this at payment; an order rewarded then is never paid again. */
export const LEGACY_REWARD_FEATURE = 'reward:order_payment';
export const REWARD_FEATURE = 'reward:order_completed';
/** The AI tokens given back when a customer orders a design they made. */
export const DESIGN_REWARD_FEATURE = 'reward:design_ordered';
/** design_order_token_reward on settings saved before it existed. */
const DEFAULT_DESIGN_REWARD = 45;

/** Which of the two rewards an order has been settled for. */
type SettledField = 'token_reward_granted_at' | 'design_reward_settled_at';

const OPEN_RETURN = [
  ReturnStatus.REQUESTED,
  ReturnStatus.VENDOR_APPROVED,
  ReturnStatus.RETURN_SHIPPED,
  ReturnStatus.RECEIVED,
];
const OPEN_DISPUTE = [DisputeStatus.OPEN, DisputeStatus.UNDER_REVIEW];

/**
 * Pays an order's token rewards once it is delivered and its return window has
 * closed (rules in order-token-reward.ts):
 *  - order_payment_token_reward, for any order;
 *  - design_order_token_reward, for a bespoke order whose design the customer
 *    paid AI tokens to make, once per design.
 * Runs hourly; each order is claimed with one atomic write before the grant,
 * so an overlapping run can't pay twice.
 */
@Injectable()
export class OrderTokenRewardCron {
  private readonly logger = new Logger(OrderTokenRewardCron.name);

  constructor(
    private readonly tokenService: TokenService,
    @InjectModel('Order') private readonly orderModel: Model<any>,
    @InjectModel('Return') private readonly returnModel: Model<any>,
    @InjectModel('Dispute') private readonly disputeModel: Model<any>,
    @InjectModel('TokenTransaction')
    private readonly tokenTransactionModel: Model<any>,
    @InjectModel(PlatformSettings.name)
    private readonly platformSettingsModel: Model<PlatformSettingsDocument>,
    @InjectModel('BespokeDesign') private readonly designModel: Model<any>,
    @InjectModel('JobStatus') private readonly jobModel: Model<any>,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async run(now: Date = new Date()): Promise<number> {
    const settings: any = await this.platformSettingsModel.findOne().lean();
    const returnWindowDays = Number(settings?.return_window_days ?? 7);
    const reward = Number(settings?.order_payment_token_reward ?? 0);
    const designReward = Number(
      settings?.design_order_token_reward ?? DEFAULT_DESIGN_REWARD,
    );

    let paid = 0;
    if (reward > 0) {
      paid += await this.payEach(
        'token_reward_granted_at',
        {},
        returnWindowDays,
        now,
        (order) => this.payOrder(order, reward),
      );
    }
    if (designReward > 0) {
      paid += await this.payEach(
        'design_reward_settled_at',
        { type: 'bespoke', bespoke_design: { $ne: null } },
        returnWindowDays,
        now,
        (order) => this.payDesign(order, designReward, now),
      );
    }
    return paid;
  }

  /** Settles every due order not yet settled in `field`; returns how many were paid. */
  private async payEach(
    field: SettledField,
    only: Record<string, unknown>,
    returnWindowDays: number,
    now: Date,
    pay: (order: any) => Promise<boolean>,
  ): Promise<number> {

    // Delivered between (window + lookback) and (window) days ago. No batch
    // limit: the date range keeps this small, and a limit could fill up with
    // orders that are blocked for good.
    const latest = new Date(now.getTime() - returnWindowDays * DAY_MS);
    const earliest = new Date(latest.getTime() - REWARD_LOOKBACK_DAYS * DAY_MS);
    const candidates = await this.orderModel
      .find({
        status: 'completed',
        payment_status: 'paid',
        refund_status: { $ne: 'refunded' },
        ...only,
        [field]: null,
        'shipments.delivered_at': { $gte: earliest, $lte: latest },
      })
      .lean();

    let paid = 0;
    for (const order of candidates) {
      try {
        if (await this.settle(order, field, returnWindowDays, now, pay)) paid++;
      } catch (e: any) {
        this.logger.warn(
          `Token reward (${field}) failed for ${order?.reference}: ${e?.message}`,
        );
      }
    }
    if (paid) this.logger.log(`Token reward (${field}): paid ${paid} order(s)`);
    return paid;
  }

  private async settle(
    order: any,
    field: SettledField,
    returnWindowDays: number,
    now: Date,
    pay: (order: any) => Promise<boolean>,
  ): Promise<boolean> {
    // Older records store the order id as a string. Query the raw collections:
    // through the model, the string in $in would be cast to an ObjectId and
    // those records would be missed.
    const orderRef = { $in: [order._id, String(order._id)] };
    const has = (model: Model<any>, status: any) =>
      model.collection.findOne(
        { order: orderRef, status },
        { projection: { _id: 1 } },
      );
    const [openReturn, openDispute, fullDisputeRefund] = await Promise.all([
      has(this.returnModel, { $in: OPEN_RETURN }),
      has(this.disputeModel, { $in: OPEN_DISPUTE }),
      has(this.disputeModel, DisputeStatus.RESOLVED_REFUND),
    ]);

    const block = rewardBlock(
      // The two rewards are settled separately; this one is still open.
      { ...order, token_reward_granted_at: order[field] },
      {
        now,
        returnWindowDays,
        openReturn: !!openReturn,
        openDispute: !!openDispute,
        fullDisputeRefund: !!fullDisputeRefund,
      },
    );
    if (block) return false;
    if (!order?.customer) return false;

    // Claim first, so a second run can't pay the same order.
    const claimed = await this.orderModel.updateOne(
      { _id: order._id, [field]: null },
      { $set: { [field]: now } },
    );
    if (!claimed.modifiedCount) return false;

    try {
      return await pay(order);
    } catch (e) {
      // Release the claim so the next run tries again.
      await this.orderModel.updateOne(
        { _id: order._id },
        { $set: { [field]: null } },
      );
      throw e;
    }
  }

  /** order_payment_token_reward. */
  private async payOrder(order: any, reward: number): Promise<boolean> {
    // Already rewarded at payment by the old code: keep the claim, pay nothing.
    const legacy = await this.tokenTransactionModel.exists({
      feature: LEGACY_REWARD_FEATURE,
      'metadata.order': order.reference,
    });
    if (legacy) return false;

    await this.tokenService.grant(
      { customer: String(order.customer) },
      reward,
      REWARD_FEATURE,
      { order: order.reference },
    );
    return true;
  }

  /** design_order_token_reward. */
  private async payDesign(
    order: any,
    reward: number,
    now: Date,
  ): Promise<boolean> {
    const customer = String(order.customer);
    const design: any = await this.designModel
      .findById(order.bespoke_design)
      .select('design_images')
      .lean();
    if (!design || !(await this.paidToMake(customer, design.design_images))) {
      return false;
    }

    // Once per design: the same design can be ordered from several tailors.
    const claimed = await this.designModel.updateOne(
      { _id: design._id, tokens_returned_at: null },
      { $set: { tokens_returned_at: now } },
    );
    if (!claimed.modifiedCount) return false;

    try {
      await this.tokenService.grant(
        { customer },
        reward,
        DESIGN_REWARD_FEATURE,
        { order: order.reference, design: String(design._id) },
      );
    } catch (e) {
      await this.designModel.updateOne(
        { _id: design._id },
        { $set: { tokens_returned_at: null } },
      );
      throw e;
    }
    return true;
  }

  /**
   * Did this customer spend tokens on any of these pictures? A design made from
   * an uploaded photo or a free template cost them nothing, so nothing goes
   * back. Jobs saved before `charged_tokens` existed were always charged.
   */
  private async paidToMake(
    customer: string,
    images?: string[],
  ): Promise<boolean> {
    if (!images?.length) return false;
    return !!(await this.jobModel.exists({
      'payload.customer': customer,
      'payload.type': { $in: ['generateOutfit', 'editGarment'] },
      'payload.unbilled': { $ne: true },
      'payload.charged_tokens': { $ne: 0 },
      status: JobState.COMPLETED,
      'result.fileUrl': { $in: images },
    }));
  }
}
