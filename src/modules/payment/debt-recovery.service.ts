import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { TransactionService } from '../transactions/transactions.service';
import {
  TransactionStatus,
  TransactionType,
} from '../transactions/schema/transaction.schema';
import { ObjectIdUtils } from '../../common/utils/objectId.utils';
import { SplitPlan } from './split';

/** How long an unpaid checkout keeps a store's debt set aside. */
const STALE_MS = 24 * 60 * 60 * 1000;

export type DebtRecoveryState = 'reserved' | 'settled' | 'released';

/**
 * Stores on split payments are paid at checkout, so what they owe from
 * refunds (wallet.owed_balance) can't come out of a held balance. It comes
 * out of their next split share instead (docs/split-payments-plan.md, 6):
 *
 * - reserve: when a payment starts, set aside min(owed, share) per store
 *   (owed_balance down, owed_reserved up), so two checkouts at once can't
 *   take the same debt twice;
 * - settle: the split happened, so the debt is paid; write it to the
 *   store's history;
 * - release: the payment failed, never finished, or wasn't split; the
 *   debt goes back to owed_balance.
 *
 * State lives on the transaction (metadata.debt_recovery) and every move
 * is claimed atomically, so a webhook and a verify racing can't do it twice.
 */
@Injectable()
export class DebtRecoveryService {
  private readonly logger = new Logger(DebtRecoveryService.name);

  constructor(
    private readonly transactions: TransactionService,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  private get wallets() {
    return this.connection.models['Wallet'];
  }

  private get txModel() {
    return this.connection.models['Transaction'];
  }

  /**
   * Set aside what each store in the plan owes, up to its share. Returns
   * store → naira taken. A transaction that already reserved (the shopper
   * pressed Pay again) keeps what it has.
   */
  async reserve(tx: any, plan: SplitPlan): Promise<Record<string, number>> {
    const existing = tx?.metadata?.debt_recovery;
    if (existing?.state === 'reserved') return { ...(existing.amounts ?? {}) };
    if (existing) return {};
    const Wallet = this.wallets;
    if (!Wallet) return {};

    const amounts: Record<string, number> = {};
    for (const share of plan.shares) {
      if (!(share.amount_kobo > 0)) continue;
      try {
        const wallet: any = await Wallet.findOne(
          ObjectIdUtils.refMatch('business', share.business),
        )
          .select('owed_balance')
          .lean();
        const owed = Number(wallet?.owed_balance) || 0;
        const take =
          Math.floor(Math.min(owed, share.amount_kobo / 100) * 100 + 1e-6) /
          100;
        if (!(take > 0)) continue;
        const updated = await Wallet.findOneAndUpdate(
          { _id: wallet._id, owed_balance: { $gte: take } },
          { $inc: { owed_balance: -take, owed_reserved: take } },
          { new: true },
        );
        if (updated) amounts[share.business] = take;
      } catch (err: any) {
        // A store whose debt can't be set aside is simply paid in full.
        this.logger.warn(
          `[DebtRecovery] Could not reserve debt of store ${share.business} on ${tx?.reference}: ${err?.message}`,
        );
      }
    }
    if (Object.keys(amounts).length) {
      await this.transactions.attachMetadata(tx.reference, {
        debt_recovery: {
          state: 'reserved',
          amounts,
          reserved_at: new Date().toISOString(),
        },
      });
      this.logger.log(
        `[DebtRecovery] ${tx.reference}: set aside ${JSON.stringify(amounts)} from store shares`,
      );
    }
    return amounts;
  }

  /** Move the state on, only from `from`. True when this call won it. */
  private async claim(
    reference: string,
    from: DebtRecoveryState,
    to: DebtRecoveryState,
  ) {
    const res = await this.txModel.updateOne(
      { reference, 'metadata.debt_recovery.state': from },
      {
        $set: {
          'metadata.debt_recovery.state': to,
          [`metadata.debt_recovery.${to}_at`]: new Date().toISOString(),
        },
      },
    );
    return res.modifiedCount === 1;
  }

  /** The payment failed or wasn't split: give the debt back. */
  async release(reference: string): Promise<boolean> {
    const tx: any = await this.txModel.findOne({ reference }).lean();
    const amounts = tx?.metadata?.debt_recovery?.amounts ?? {};
    if (!(await this.claim(reference, 'reserved', 'released'))) return false;
    for (const [business, take] of Object.entries(amounts)) {
      const n = Number(take) || 0;
      if (!(n > 0)) continue;
      await this.wallets.updateOne(
        ObjectIdUtils.refMatch('business', business),
        {
          $inc: { owed_balance: n, owed_reserved: -n },
        },
      );
    }
    this.logger.log(
      `[DebtRecovery] ${reference}: released ${JSON.stringify(amounts)}`,
    );
    return true;
  }

  /**
   * The split payment went through: the stores' debts are paid. Also handles
   * a payment that succeeded after its reservation was released (a very late
   * webhook): the debt is taken again, and anything it no longer covers
   * becomes money the store is owed.
   */
  async settle(reference: string): Promise<boolean> {
    const tx: any = await this.txModel.findOne({ reference }).lean();
    const amounts: Record<string, number> =
      tx?.metadata?.debt_recovery?.amounts ?? {};
    let late = false;
    if (!(await this.claim(reference, 'reserved', 'settled'))) {
      if (!(await this.claim(reference, 'released', 'settled'))) return false;
      late = true;
    }
    const orderRef = tx?.metadata?.order_reference;
    for (const [business, take] of Object.entries(amounts)) {
      const n = Number(take) || 0;
      if (!(n > 0)) continue;
      try {
        let wallet: any;
        if (late) {
          wallet = await this.wallets.findOneAndUpdate(
            ObjectIdUtils.refMatch('business', business),
            { $inc: { owed_balance: -n } },
            { new: true },
          );
          // Owed went below zero: the store has paid more than it owed.
          const over = -(Number(wallet?.owed_balance) || 0);
          if (wallet && over > 0) {
            wallet = await this.wallets.findOneAndUpdate(
              { _id: wallet._id },
              { $inc: { owed_balance: over, balance: over } },
              { new: true },
            );
          }
        } else {
          wallet = await this.wallets.findOneAndUpdate(
            ObjectIdUtils.refMatch('business', business),
            { $inc: { owed_reserved: -n } },
            { new: true },
          );
        }
        if (!wallet) continue;
        await this.transactions.create({
          wallet: wallet._id,
          order: tx?.order ?? undefined,
          type: TransactionType.DEBIT,
          amount: n,
          status: TransactionStatus.SUCCESS,
          channel: 'debt_recovery',
          payment_method: 'split',
          description: `Taken from your payment${orderRef ? ` for order ${orderRef}` : ''} to pay what you owed from refunds`,
          metadata: {
            business_id: business,
            debt_recovery: true,
            source_transaction: reference,
            order_reference: orderRef,
          },
        } as any);
      } catch (err: any) {
        this.logger.error(
          `[DebtRecovery] ${reference}: could not settle ₦${n} for store ${business}: ${err?.message}`,
        );
      }
    }
    this.logger.log(
      `[DebtRecovery] ${reference}: recovered ${JSON.stringify(amounts)}${late ? ' (late)' : ''}`,
    );
    return true;
  }

  /**
   * Called once a payment is confirmed: settle when the provider split it,
   * release when it didn't (the whole payment reached Qlozet, so the stores'
   * earnings go the wallet way and pay the debt there). Never throws.
   */
  async onPaid(reference: string): Promise<void> {
    try {
      const tx: any = await this.txModel.findOne({ reference }).lean();
      const state = tx?.metadata?.debt_recovery?.state;
      if (!state || state === 'settled') return;
      const applied = tx?.metadata?.split?.applied;
      if (applied === true) await this.settle(reference);
      else if (applied === false && state === 'reserved')
        await this.release(reference);
    } catch (err: any) {
      this.logger.error(`[DebtRecovery] ${reference}: ${err?.message}`);
    }
  }

  /**
   * Tidy up reservations: failed payments and checkouts left unpaid for a
   * day give the debt back; paid ones the webhook missed are settled.
   */
  @Cron(CronExpression.EVERY_30_MINUTES)
  async tidy(): Promise<void> {
    const Tx = this.txModel;
    if (!Tx) return;
    try {
      const rows: any[] = await Tx.find({
        'metadata.debt_recovery.state': 'reserved',
        type: TransactionType.DEBIT,
      })
        .select('reference status createdAt metadata.split.applied')
        .limit(200)
        .lean();
      const staleBefore = Date.now() - STALE_MS;
      for (const r of rows) {
        if (r.status === TransactionStatus.SUCCESS) {
          if (r.metadata?.split?.applied != null)
            await this.onPaid(r.reference);
        } else if (
          r.status === TransactionStatus.FAILED ||
          r.status === TransactionStatus.REVERSED ||
          new Date(r.createdAt).getTime() < staleBefore
        ) {
          await this.release(r.reference);
        }
      }
    } catch (err: any) {
      this.logger.error(`[DebtRecovery] tidy failed: ${err?.message}`);
    }
  }
}
