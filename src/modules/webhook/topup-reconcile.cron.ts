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
import { FUNDING_FLAG_SINCE } from './topup-funding-flag';

const MINUTE_MS = 60 * 1000;

/** Leave a fresh top-up to the shop's own confirm and the webhook first. */
export const TOPUP_RECONCILE_MIN_AGE_MS = 3 * MINUTE_MS;
/** Past this a pending top-up was abandoned; providers expire them anyway. */
export const TOPUP_RECONCILE_MAX_AGE_MS = 48 * 60 * MINUTE_MS;
export const TOPUP_RECONCILE_BATCH = 50;
/** How far back to look for a paid top-up that never reached the wallet. */
export const UNCREDITED_LOOKBACK_MS = 30 * 24 * 60 * MINUTE_MS;

/**
 * The card top-ups worth a look: pending ones (ask the provider whether they
 * were paid), and ones already marked paid whose money never reached the
 * wallet. Marking paid and crediting are two steps: a crash between them,
 * or a credit that failed and released its flag, left the top-up "success"
 * with nothing credited, and nothing ever looked at it again.
 */
export function topUpReconcileFilter(now: Date) {
  return {
    // Matches isWalletTopUp: older top-ups were saved with channel 'checkout'.
    type: TransactionType.FUND,
    wallet: { $ne: null },
    $or: [
      {
        status: TransactionStatus.PENDING,
        createdAt: {
          $gte: new Date(now.getTime() - TOPUP_RECONCILE_MAX_AGE_MS),
          $lte: new Date(now.getTime() - TOPUP_RECONCILE_MIN_AGE_MS),
        },
      },
      {
        status: TransactionStatus.SUCCESS,
        'metadata.funding_credited': { $ne: true },
        createdAt: {
          $gte: new Date(
            Math.max(FUNDING_FLAG_SINCE.getTime(), now.getTime() - UNCREDITED_LOOKBACK_MS),
          ),
          $lte: new Date(now.getTime() - TOPUP_RECONCILE_MIN_AGE_MS),
        },
      },
    ],
  };
}

/** Token packs bought by card: pending ones, and paid ones whose tokens never landed. */
export function tokenPurchaseReconcileFilter(now: Date) {
  const window = {
    $gte: new Date(now.getTime() - TOPUP_RECONCILE_MAX_AGE_MS),
    $lte: new Date(now.getTime() - TOPUP_RECONCILE_MIN_AGE_MS),
  };
  return {
    channel: 'token_purchase',
    $or: [
      { status: TransactionStatus.PENDING, createdAt: window },
      {
        status: TransactionStatus.SUCCESS,
        'metadata.tokens_credited': { $ne: true },
        createdAt: {
          $gte: new Date(now.getTime() - UNCREDITED_LOOKBACK_MS),
          $lte: window.$lte,
        },
      },
    ],
  };
}

/**
 * Credits wallet top-ups that were paid but never confirmed, and paid ones
 * that were marked paid but never credited.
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
    const topUps = await this.transactionModel
      .find(topUpReconcileFilter(now))
      .sort({ createdAt: -1 })
      .limit(TOPUP_RECONCILE_BATCH)
      .select('reference')
      .lean();
    const tokenBuys = await this.transactionModel
      .find(tokenPurchaseReconcileFilter(now))
      .sort({ createdAt: -1 })
      .limit(TOPUP_RECONCILE_BATCH)
      .select('reference')
      .lean();
    const pending = [...(topUps as any[]), ...(tokenBuys as any[])];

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
