import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  Transaction,
  TransactionStatus,
  TransactionType,
} from '../transactions/schema/transaction.schema';
import { WebhookService } from './webhook.service';

const MINUTE_MS = 60 * 1000;

/** Leave a fresh top-up to the shop's own confirm and the webhook first. */
export const TOPUP_RECONCILE_MIN_AGE_MS = 3 * MINUTE_MS;
/** Past this a pending top-up was abandoned; providers expire them anyway. */
export const TOPUP_RECONCILE_MAX_AGE_MS = 48 * 60 * MINUTE_MS;
export const TOPUP_RECONCILE_BATCH = 50;

/** The pending card top-ups worth asking the provider about. */
export function topUpReconcileFilter(now: Date) {
  return {
    channel: 'wallet_topup',
    type: TransactionType.FUND,
    status: TransactionStatus.PENDING,
    createdAt: {
      $gte: new Date(now.getTime() - TOPUP_RECONCILE_MAX_AGE_MS),
      $lte: new Date(now.getTime() - TOPUP_RECONCILE_MIN_AGE_MS),
    },
  };
}

/**
 * Credits wallet top-ups that were paid but never confirmed.
 *
 * A top-up is credited by the provider's webhook or when the shop confirms it
 * after the popup (POST /webhook/verify). If neither arrives (the customer
 * closed the tab, the webhook went to another URL, as Paystack test mode does
 * on staging), the money is taken and the wallet never moves. Every 10
 * minutes this asks the provider about each recent pending top-up through the
 * same verifyAndFinalize path, which credits once only.
 */
@Injectable()
export class TopUpReconcileCron {
  private readonly logger = new Logger(TopUpReconcileCron.name);

  constructor(
    private readonly webhookService: WebhookService,
    @InjectModel(Transaction.name) private readonly transactionModel: Model<any>,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async run(now: Date = new Date()): Promise<number> {
    const pending = await this.transactionModel
      .find(topUpReconcileFilter(now))
      .sort({ createdAt: -1 })
      .limit(TOPUP_RECONCILE_BATCH)
      .select('reference')
      .lean();

    let credited = 0;
    for (const t of pending as any[]) {
      try {
        const res: any = await this.webhookService.verifyAndFinalize(t.reference);
        if (res?.success) {
          credited++;
          this.logger.log(`Credited a missed top-up: ${t.reference}`);
        }
      } catch (e: any) {
        this.logger.warn(`Top-up check failed for ${t.reference}: ${e?.message}`);
      }
    }
    return credited;
  }
}
