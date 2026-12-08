import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  PlatformSettings,
  PlatformSettingsDocument,
} from './schema/platformSettings.schema';
import { Model } from 'mongoose';
import { InjectModel } from '@nestjs/mongoose';
import { CurrencyService } from '../currency/currency.service';
import { Cron } from '@nestjs/schedule';
import { UpdatePlatformSettingsDto } from './dto/update-settings.dto';
import { setListingReviewMode } from '../products/customer-visibility';
import { SettingsChange } from './schema/settings-change.schema';
import { actorName, diffSettings, type SettingChange } from './settings-diff';

/** Whoever is saving: the signed-in staff member (req.user). */
export type SettingsActor = {
  _id?: unknown;
  id?: string;
  full_name?: string;
  username?: string;
  email?: string;
};

@Injectable()
export class PlatformService implements OnModuleInit {
  private readonly logger = new Logger(PlatformService.name);

  constructor(
    @InjectModel(PlatformSettings.name)
    private readonly model: Model<PlatformSettingsDocument>,
    private readonly currencyService: CurrencyService,
    @InjectModel(SettingsChange.name)
    private readonly changeModel: Model<SettingsChange>,
  ) {}

  @Cron('0 3 * * *', { timeZone: 'Africa/Lagos' }) // 3 AM daily
  async autoRefreshTokenPrice() {
    try {
      await this.updateNgnTokenPrice();
      console.log('🔄 NGN token price refreshed automatically.');
    } catch (err) {
      console.error('❌ Failed to refresh token price:', err.message);
    }
  }
  private defaultSettings(): Partial<PlatformSettings> {
    return {
      payout_cycle: 'weekly',
      minimum_payout: 2000,
      payout_delay_days: 3,
      auto_release_days: 10,
      // Custom/tailored orders release 65% up front (on vendor confirm) and 35%
      // on delivery + payout_delay_days. (§16 milestone payout.)
      tailored_order_upfront_percent: 65,
      platform_commission_percent: 10,
      platform_commission_type: 'percent',
      platform_commission_flat: 0,
      payment_handling_fee_flat: 0,
      payment_handling_fee_percent: 0,
      tax_percent: 0.75,
      // Must match the @Prop defaults — several other fields diverge between
      // seed and schema (see docs/platform-settings.md §6.2); don't add to it.
      product_image_min_short_edge: 800,
      product_image_max_mb: 10,
      token_price: {
        usd: { currency: 'USD', amount: 0.01 },
        ngn: { currency: 'NGN', amount: 0, last_updated: new Date() },
      },
    };
  }

  async create(): Promise<PlatformSettingsDocument> {
    return this.model.create(this.defaultSettings());
  }

  async getSettings(): Promise<PlatformSettingsDocument> {
    const settings = (await this.model.findOne()) ?? (await this.create());
    setListingReviewMode(settings?.listing_review_mode);
    return settings;
  }

  /**
   * Every settings save goes through here, and each one is written to the
   * settings history with who made it and what each value was before.
   */
  async update(
    dto: UpdatePlatformSettingsDto,
    actor?: SettingsActor,
  ): Promise<PlatformSettingsDocument> {
    const before = await this.model.findOne().lean();
    const settings = await this.model.findOneAndUpdate(
      {},
      dto as Partial<PlatformSettings>,
      { new: true, upsert: true },
    );
    setListingReviewMode(settings?.listing_review_mode);
    await this.recordChanges(
      diffSettings(
        (before ?? {}) as unknown as Record<string, unknown>,
        settings.toObject() as unknown as Record<string, unknown>,
        Object.keys(dto ?? {}),
      ),
      actor,
      'settings',
    );
    return settings;
  }

  /**
   * Writes one history entry. A failure is logged, never thrown: the
   * setting is already saved, and the admin must not be told it wasn't.
   */
  private async recordChanges(
    changes: SettingChange[],
    actor: SettingsActor | undefined,
    source: 'settings' | 'token_price_refresh',
  ) {
    if (!changes.length) return;
    try {
      const adminId = actor?._id ?? actor?.id;
      await this.changeModel.create({
        admin: adminId ? String(adminId) : null,
        admin_name: actor ? actorName(actor) : 'System',
        admin_email: actor?.email ?? null,
        source,
        changes,
      });
    } catch (err) {
      this.logger.error(`Could not record a settings change: ${(err as Error).message}`);
    }
  }

  /**
   * The settings history, newest first. `keys` narrows it to entries that
   * touched those settings (a key also matches its nested paths, so
   * `token_price` finds `token_price.ngn.amount`); only those changes are
   * returned in each entry.
   */
  async getHistory(opts: { keys?: string[]; page?: number; limit?: number }) {
    const page = Math.max(1, Math.floor(opts.page || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(opts.limit || 20)));
    const keys = (opts.keys ?? []).map((k) => k.trim()).filter(Boolean);
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = keys.length
      ? new RegExp(`^(${keys.map(escape).join('|')})(\\.|$)`)
      : null;
    const filter = pattern ? { 'changes.key': pattern } : {};
    const [rows, total] = await Promise.all([
      this.changeModel
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      this.changeModel.countDocuments(filter),
    ]);
    const items = rows.map((r: any) => ({
      id: String(r._id),
      at: r.createdAt,
      by: { id: r.admin ? String(r.admin) : null, name: r.admin_name, email: r.admin_email },
      source: r.source,
      changes: pattern
        ? (r.changes ?? []).filter((c: SettingChange) => pattern.test(c.key))
        : (r.changes ?? []),
    }));
    return { items, total, page, limit };
  }

  // The listing review mode is read synchronously by every customer product
  // query, so it is held in memory. Load it on boot and refresh it each
  // minute, so a change saved on one machine reaches the others quickly.
  async onModuleInit() {
    await this.refreshListingReviewMode();
  }

  @Cron('0 * * * * *')
  async refreshListingReviewMode() {
    try {
      const s = await this.model
        .findOne({}, { listing_review_mode: 1 })
        .lean<{ listing_review_mode?: string }>();
      setListingReviewMode(s?.listing_review_mode);
    } catch (err) {
      // Keep the last known mode; review_first is the safe default.
      this.logger.warn(`Could not refresh listing review mode: ${err?.message}`);
    }
  }

  async compute(totalAmount: number) {
    const settings = await this.getSettings();

    const commission =
      (settings.platform_commission_percent / 100) * totalAmount;

    const handlingPercent =
      (settings.payment_handling_fee_percent / 100) * totalAmount;

    const handlingFlat = settings.payment_handling_fee_flat;

    const tax = (settings.tax_percent / 100) * totalAmount;

    const totalFees = handlingPercent + handlingFlat + tax;

    const vendorEarnings = totalAmount - commission - totalFees;

    return {
      vendorEarnings,
      commission,
      totalFees,
      tax,
      payoutEligibleAt: new Date(
        Date.now() + settings.payout_delay_days * 86400000,
      ),
    };
  }

  /**
   * Re-converts the USD token price at today's rate. The daily cron runs it
   * with no actor and is not recorded (a line a day would bury the history);
   * the admin's Refresh button passes who pressed it and is.
   */
  async updateNgnTokenPrice(actor?: SettingsActor) {
    const settings = await this.getSettings();
    const previousNgn = settings.token_price?.ngn?.amount ?? null;
    const usdPrice = settings.token_price.usd.amount;

    // Convert to NGN using your currency service
    const rawNgnPrice = await this.currencyService.convertUsdTo(
      usdPrice,
      'NGN',
    );

    // Store to kobo precision (2 dp). The raw FX rate yields many decimals, so
    // `quantity × price` produces a fractional-kobo total that Paystack rejects
    // ("amount must be an integer") and that makes the displayed price disagree
    // with the charged one. Rounding the per-token price to whole kobo keeps
    // every purchase total a whole number of kobo.
    const newNgnPrice = Math.round(rawNgnPrice * 100) / 100;

    settings.token_price.ngn.amount = newNgnPrice;
    settings.token_price.ngn.last_updated = new Date();

    await settings.save();
    if (actor && previousNgn !== newNgnPrice) {
      await this.recordChanges(
        [{ key: 'token_price.ngn.amount', from: previousNgn, to: newNgnPrice }],
        actor,
        'token_price_refresh',
      );
    }
    return settings.token_price;
  }
}
