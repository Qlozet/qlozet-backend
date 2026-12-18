import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Model, Types } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import {
  Business,
  BusinessDocument,
} from '../business/schemas/business.schema';
import { PlatformService } from '../platform/platform.service';
import { FlutterwaveService } from './flutterwave.service';
import {
  SubaccountStatus,
  defaultCommissionPercent,
  subaccountKey,
  summarizeSplitReadiness,
} from './subaccount-rules';

const PAYSTACK_BASE = 'https://api.paystack.co';
/** Don't retry a store that failed more recently than this. */
const RETRY_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * Keeps every store's split-payment subaccounts in step with its payout
 * account: one on Flutterwave (main provider) and one on Paystack (backup).
 * With them, a shopper's payment sends each store's share straight to the
 * store's bank, so Qlozet never holds it (docs/split-payments-plan.md).
 *
 * Safe to call any number of times: a subaccount already made for the
 * current bank account (and the current live/test key) is left alone.
 */
@Injectable()
export class SubaccountService {
  private readonly logger = new Logger(SubaccountService.name);

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
    private readonly flutterwave: FlutterwaveService,
    private readonly platformService: PlatformService,
    @InjectModel(Business.name)
    private readonly businessModel: Model<BusinessDocument>,
  ) {}

  private flutterwaveMode(): 'live' | 'test' {
    const key = this.config.get<string>('FLW_SECRET_KEY') || '';
    return /TEST/i.test(key) ? 'test' : 'live';
  }

  private paystackKey(): string | null {
    return this.config.get<string>('PAYSTACK_SECRET_KEY') || null;
  }

  private paystackMode(): 'live' | 'test' {
    return (this.paystackKey() || '').startsWith('sk_test_') ? 'test' : 'live';
  }

  /** Bring one store's subaccounts in line with its payout account. */
  async syncForBusiness(
    businessId: string | Types.ObjectId,
  ): Promise<SubaccountStatus> {
    const business = await this.businessModel.findById(businessId).lean();
    if (!business) {
      return {
        split_ready: false,
        split_backup_ready: false,
        error: 'Store not found',
      };
    }

    const bankCode = business.payout_bank_code || '';
    const accountNumber = business.payout_account_number || '';
    const set: Record<string, any> = { subaccount_attempted_at: new Date() };
    const problems: string[] = [];

    if (!bankCode || !accountNumber) {
      set.split_ready = false;
      set.split_backup_ready = false;
      set.subaccount_error = 'No payout bank account linked yet';
      await this.businessModel.updateOne({ _id: business._id }, { $set: set });
      return {
        split_ready: false,
        split_backup_ready: false,
        error: set.subaccount_error,
      };
    }

    const settings = await this.platformService.getSettings();
    const commission = defaultCommissionPercent(settings);
    const name =
      business.business_name || business.payout_account_name || 'Qlozet store';

    // ── Flutterwave (main) ──
    let flwId = business.flutterwave_subaccount_id || null;
    let flwFor = business.flutterwave_subaccount_for || null;
    if (!this.flutterwave.isConfigured()) {
      problems.push('Flutterwave is not configured');
    } else {
      const want = subaccountKey(
        this.flutterwaveMode(),
        bankCode,
        accountNumber,
      );
      if (!flwId || flwFor !== want) {
        try {
          const mobile = business.business_phone_number;
          if (!mobile)
            throw new Error(
              'the store has no phone number, which Flutterwave requires',
            );
          const flwBank = await this.flutterwave.bankCodeFor(
            bankCode,
            business.payout_bank_name,
          );
          const created = await this.flutterwave.createSubaccount({
            bankCode: flwBank,
            accountNumber,
            businessName: name,
            businessMobile: mobile,
            businessEmail: business.business_email,
            defaultCommission: commission / 100,
            businessId: String(business._id),
          });
          // The old one pointed at the store's previous bank. Remove it only
          // once the new one exists; if removal fails, nothing pays into it.
          const oldRef = business.flutterwave_subaccount_ref;
          if (oldRef && oldRef !== created.id) {
            await this.flutterwave
              .deleteSubaccount(oldRef)
              .catch((e) =>
                this.logger.warn(
                  `Old Flutterwave subaccount ${oldRef} not removed: ${e?.message}`,
                ),
              );
          }
          flwId = created.subaccountId;
          flwFor = want;
          set.flutterwave_subaccount_id = created.subaccountId;
          set.flutterwave_subaccount_ref = created.id;
          set.flutterwave_subaccount_for = want;
        } catch (err: any) {
          problems.push(`Flutterwave: ${this.reason(err)}`);
          // A subaccount for an old bank must never be used for new payments.
          if (flwFor !== want) flwId = null;
        }
      }
      set.split_ready = !!flwId && flwFor === want;
    }
    if (set.split_ready === undefined) set.split_ready = false;

    // ── Paystack (backup) ──
    const key = this.paystackKey();
    let psCode = business.paystack_subaccount_code || null;
    let psFor = business.paystack_subaccount_for || null;
    if (!key) {
      problems.push('Paystack is not configured');
      set.split_backup_ready = false;
    } else {
      const mode = this.paystackMode();
      const want = subaccountKey(mode, bankCode, accountNumber);
      if (!psCode || psFor !== want) {
        // A code made with the other key (test vs live) doesn't exist on this one.
        const sameMode = !!psFor && psFor.startsWith(`${mode}:`);
        try {
          psCode = await this.upsertPaystack({
            key,
            code: sameMode ? psCode : null,
            name,
            bankCode,
            accountNumber,
            email: business.business_email,
            commission,
            businessId: String(business._id),
          });
          psFor = want;
          set.paystack_subaccount_code = psCode;
          set.paystack_subaccount_for = want;
        } catch (err: any) {
          problems.push(`Paystack: ${this.reason(err)}`);
          if (psFor !== want) psCode = null;
        }
      }
      set.split_backup_ready = !!psCode && psFor === want;
    }

    set.subaccount_error = problems.length ? problems.join('; ') : null;
    await this.businessModel.updateOne({ _id: business._id }, { $set: set });
    if (problems.length) {
      this.logger.warn(
        `Subaccounts for store ${business._id}: ${set.subaccount_error}`,
      );
    }
    return {
      split_ready: !!set.split_ready,
      split_backup_ready: !!set.split_backup_ready,
      error: set.subaccount_error,
    };
  }

  /** Create the Paystack subaccount, or move an existing one to the new bank. */
  private async upsertPaystack(input: {
    key: string;
    code: string | null;
    name: string;
    bankCode: string;
    accountNumber: string;
    email?: string;
    commission: number;
    businessId: string;
  }): Promise<string> {
    const headers = { Authorization: `Bearer ${input.key}` };
    const body: Record<string, any> = {
      business_name: input.name.slice(0, 100),
      settlement_bank: input.bankCode,
      account_number: input.accountNumber,
      percentage_charge: input.commission,
      ...(input.email ? { primary_contact_email: input.email } : {}),
      metadata: JSON.stringify({ qlozet_business_id: input.businessId }),
    };
    const res: any = input.code
      ? await firstValueFrom(
          this.http.put(`${PAYSTACK_BASE}/subaccount/${input.code}`, body, {
            headers,
            timeout: 20000,
          }),
        )
      : await firstValueFrom(
          this.http.post(`${PAYSTACK_BASE}/subaccount`, body, {
            headers,
            timeout: 20000,
          }),
        );
    const code = res?.data?.data?.subaccount_code;
    if (!res?.data?.status || !code) {
      throw new Error(
        res?.data?.message || 'Paystack did not return a subaccount',
      );
    }
    return String(code);
  }

  /** The provider's own message when there is one. */
  private reason(err: any): string {
    return String(
      err?.response?.data?.message ||
        err?.response?.message ||
        err?.message ||
        'unknown error',
    ).slice(0, 200);
  }

  /**
   * Stores whose subaccounts are missing or out of date, oldest attempt
   * first. Used by the hourly retry and the admin "set up all" button.
   */
  private needingSync(limit: number, includeRecent = false) {
    const filter: Record<string, any> = {
      payout_account_number: { $nin: [null, ''] },
      payout_bank_code: { $nin: [null, ''] },
      $or: [
        { split_ready: { $ne: true } },
        { split_backup_ready: { $ne: true } },
      ],
    };
    if (!includeRecent) {
      filter.$and = [
        {
          $or: [
            { subaccount_attempted_at: null },
            {
              subaccount_attempted_at: {
                $lt: new Date(Date.now() - RETRY_AFTER_MS),
              },
            },
          ],
        },
      ];
    }
    return this.businessModel
      .find(filter)
      .select('_id')
      .sort({ subaccount_attempted_at: 1 })
      .limit(limit)
      .lean();
  }

  /**
   * Before switching split mode on: of the stores that can sell now
   * (approved or verified, not switched off), how many have working
   * subaccounts, and which would stop taking orders. Read-only.
   */
  async readiness() {
    const [stores, settings] = await Promise.all([
      this.businessModel
        .find({
          status: { $in: ['approved', 'verified'] },
          is_active: { $ne: false },
        })
        .select(
          'business_name payout_account_number payout_bank_code split_ready split_backup_ready subaccount_error',
        )
        .sort({ business_name: 1 })
        .lean(),
      this.platformService.getSettings(),
    ]);
    return {
      settlement_mode:
        (settings as any)?.settlement_mode === 'split' ? 'split' : 'wallet',
      ...summarizeSplitReadiness(stores as any[]),
    };
  }

  /** Set up (or repair) up to `limit` stores now. For the admin console. */
  async syncPending(limit = 50) {
    const batch = await this.needingSync(
      Math.min(Math.max(limit, 1), 200),
      true,
    );
    const failed: { business_id: string; error: string }[] = [];
    let ready = 0;
    let backupReady = 0;
    for (const b of batch) {
      const status = await this.syncForBusiness(b._id as Types.ObjectId);
      if (status.split_ready) ready++;
      if (status.split_backup_ready) backupReady++;
      if (status.error)
        failed.push({ business_id: String(b._id), error: status.error });
    }
    const remaining = await this.businessModel.countDocuments({
      payout_account_number: { $nin: [null, ''] },
      payout_bank_code: { $nin: [null, ''] },
      $or: [
        { split_ready: { $ne: true } },
        { split_backup_ready: { $ne: true } },
      ],
    });
    return {
      checked: batch.length,
      ready,
      backup_ready: backupReady,
      failed,
      remaining,
    };
  }

  /** Hourly: retry stores whose setup failed (provider down, missing phone...). */
  @Cron(CronExpression.EVERY_HOUR)
  async retryFailed() {
    if (!this.flutterwave.isConfigured() && !this.paystackKey()) return;
    try {
      const batch = await this.needingSync(20);
      for (const b of batch) {
        await this.syncForBusiness(b._id as Types.ObjectId);
      }
    } catch (err: any) {
      this.logger.error(`Subaccount retry failed: ${err?.message}`);
    }
  }
}
