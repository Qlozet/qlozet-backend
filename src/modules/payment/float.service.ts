import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { FlutterwaveService } from './flutterwave.service';
import { PaymentService } from './payment.service';
import { SplitService } from './split.service';
import { TransactionService } from '../transactions/transactions.service';

export interface FloatCheck {
  checked_at: string;
  /** Naira available on each provider; null when it couldn't be read. */
  flutterwave: number | null;
  paystack: number | null;
  /** Refunds held for a bank transfer, still to pay. */
  refunds_to_transfer: number;
  /** The least Qlozet should keep on each provider to cover refunds. */
  minimum: number;
  low: ('flutterwave' | 'paystack')[];
  errors?: Record<string, string>;
}

/** Keep at least this much on a provider (₦) to pay refunds before stores repay. */
const DEFAULT_MINIMUM = 100_000;

/**
 * With split payments a refund is paid from Qlozet's own provider balance
 * (the store's share comes back later, from its next split). This checks
 * that balance is there. Admins read it at GET /admin/payments/float; the
 * cron logs an error when it runs low, so the on-call sees it.
 */
@Injectable()
export class FloatService {
  private readonly logger = new Logger(FloatService.name);
  private last: FloatCheck | null = null;

  constructor(
    private readonly flutterwave: FlutterwaveService,
    private readonly paystack: PaymentService,
    private readonly split: SplitService,
    private readonly transactions: TransactionService,
  ) {}

  async check(minimum = DEFAULT_MINIMUM): Promise<FloatCheck> {
    const errors: Record<string, string> = {};
    const [flw, ps, held] = await Promise.all([
      this.flutterwave.isConfigured()
        ? this.flutterwave
            .nairaBalance()
            .then((b) => b.available)
            .catch((e: any) => {
              errors.flutterwave = e?.message ?? 'could not read';
              return null;
            })
        : Promise.resolve(null),
      this.paystack.paystackNairaBalance().catch((e: any) => {
        errors.paystack = e?.message ?? 'could not read';
        return null;
      }),
      this.transactions.manualRefunds('pending', 500).catch(() => [] as any[]),
    ]);
    const owedToShoppers = (held as any[]).reduce(
      (s, r) => s + (Number(r.amount) || 0),
      0,
    );
    const low: FloatCheck['low'] = [];
    if (flw != null && flw < minimum) low.push('flutterwave');
    if (ps != null && ps < minimum) low.push('paystack');
    this.last = {
      checked_at: new Date().toISOString(),
      flutterwave: flw,
      paystack: ps,
      refunds_to_transfer: Math.round(owedToShoppers * 100) / 100,
      minimum,
      low,
      ...(Object.keys(errors).length ? { errors } : {}),
    };
    return this.last;
  }

  lastCheck(): FloatCheck | null {
    return this.last;
  }

  /** Every 3 hours while split payments are on. */
  @Cron(CronExpression.EVERY_3_HOURS)
  async watch(): Promise<void> {
    try {
      if (!(await this.split.splitModeOn())) return;
      const c = await this.check();
      if (c.low.length) {
        this.logger.error(
          `[Float] Low balance on ${c.low.join(' and ')}: Flutterwave ₦${c.flutterwave ?? '?'}, Paystack ₦${c.paystack ?? '?'} (keep at least ₦${c.minimum}). Card refunds may fail until it is topped up.`,
        );
      }
    } catch (err: any) {
      this.logger.error(`[Float] check failed: ${err?.message}`);
    }
  }
}
