import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

@Schema({ timestamps: true })
export class PlatformSettings extends Document {
  @Prop({
    type: String,
    enum: ['weekly', 'bi-weekly', 'monthly'],
    default: 'weekly',
  })
  payout_cycle: string;

  @Prop({ type: Number, default: 2000 })
  minimum_payout: number;

  @Prop({ type: Number, default: 3 })
  payout_delay_days: number;

  // Safety net: auto-release completion earnings this many days after DISPATCH
  // (shipped_at) if the delivery webhook never fires (see BusinessEarningsCron).
  @Prop({ type: Number, default: 10 })
  auto_release_days: number;

  @Prop({ type: Number, default: 5 })
  late_penalty_percent_per_day: number;

  @Prop({ type: Number, default: 25 })
  late_penalty_max_percent: number;

  @Prop({ type: Number, default: 24 })
  auto_reject_hours: number;

  // A confirmed order the vendor still has not shipped this many days past its
  // fulfilment deadline is cancelled on their behalf (full refund, earnings
  // reversed, stock restored). 0 turns the stage off; the late penalty keeps
  // accruing to its cap but nothing ever closes the order.
  @Prop({ type: Number, default: 7 })
  abandon_after_days: number;

  // Days a vendor has to ship an item that has no "days to make it" of its
  // own (fabric, accessories, clothing without one), counted from
  // confirmation. Also the window an auto-confirmed order gets. An order's
  // deadline is the longest of its items' windows.
  @Prop({ type: Number, default: 3 })
  default_turnaround_days: number;

  // A return request the vendor has not answered after this many days is
  // approved automatically, so a customer is never left waiting on silence.
  // 0 turns it off.
  @Prop({ type: Number, default: 3 })
  return_auto_approve_days: number;

  @Prop({ type: Number, default: 7 })
  return_window_days: number;

  // Most a customer gets back (naira) for sending a return back when the
  // store got the order wrong (returns/return-delivery.ts). The store pays it.
  @Prop({ type: Number, default: 5000 })
  return_send_back_cap: number;

  @Prop({ type: Number, default: 10 })
  platform_commission_percent: number;

  // Commission can be a percentage of the item price, or a flat ₦ amount.
  @Prop({ type: String, enum: ['percent', 'fixed'], default: 'percent' })
  platform_commission_type: 'percent' | 'fixed';

  @Prop({ type: Number, default: 0 })
  platform_commission_flat: number;

  @Prop({ type: Number, default: 0 })
  payment_handling_fee_percent: number;

  @Prop({ type: Number, default: 0 })
  payment_handling_fee_flat: number;

  @Prop({ type: Number, default: 0 })
  tax_percent: number;
  @Prop({ type: Number, default: 25 })
  image_measurement_token_price: number;

  @Prop({ type: Number, default: 45 })
  video_measurement_token_price: number;

  @Prop({ type: Number, default: 45 })
  outfit_generation_token_price: number;

  @Prop({ type: Number, default: 45 })
  edit_garment_token_price: number;

  @Prop({ type: Number, default: 45 })
  run_prediction_token_price: number;

  @Prop({ type: Number, default: 0 })
  ai_ask_token_price: number;

  @Prop({ type: Number, default: 10 })
  analyze_reference_token_price: number;

  // A vendor drawing a custom style (collar, sleeve...) as a sketch. Runs
  // gpt-image-2 once per sketch. Was hard-coded at 10 in products.controller.
  @Prop({ type: Number, default: 10 })
  style_sketch_token_price: number;

  // Turning a design round to see its back. Unset (null) = the edit price,
  // which is what back views cost before they had their own price.
  @Prop({ type: Number, default: null })
  back_view_token_price: number | null;

  // How style sketches are drawn: 'low' or 'medium'. Unset (null) = the
  // server's STYLE_IMAGE_QUALITY. Measured Dec 2026 on gpt-image-2:
  // low about $0.006 / 11s, medium about $0.053 / 30s.
  @Prop({ type: String, enum: ['low', 'medium', null], default: null })
  style_sketch_quality: 'low' | 'medium' | null;

  @Prop({ type: Boolean, default: false })
  ai_ask_requires_auth: boolean;

  // Questions one shopper may ask the stylist in a day (Lagos time), and one
  // store may ask its assistant in a month. Both cost us money per question
  // and are free to use. 0 = no limit. See wallets/ai-usage.service.ts.
  @Prop({ type: Number, default: 20 })
  ai_ask_daily_limit: number;

  @Prop({ type: Number, default: 100 })
  assistant_monthly_limit: number;

  // ── Token rewards (0 = reward off) ──
  // Registration previously hardcoded 100 tokens; the default preserves that.
  @Prop({ type: Number, default: 100 })
  customer_signup_token_reward: number;

  // Granted once, when the business is first approved (not at raw signup,
  // so throwaway registrations can't farm tokens). Registration previously
  // hardcoded 250 at signup; the default preserves that amount.
  @Prop({ type: Number, default: 250 })
  vendor_signup_token_reward: number;

  // Granted to the customer once an order is delivered and its return window
  // has closed. Any kind of order.
  @Prop({ type: Number, default: 0 })
  order_payment_token_reward: number;

  // Given back when the customer orders a design they paid AI tokens to make,
  // at the same moment as the reward above. Once per design.
  @Prop({ type: Number, default: 45 })
  design_order_token_reward: number;

  // ── Delivery estimate (PDP display) ──
  // Courier transit buffer added on top of a product's turnaround_days to
  // form the "Estimated delivery: 19 – 22 Sep" range shown on product pages.
  // Display-only — the On-Time Promise machinery is separate.
  @Prop({ type: Number, default: 2 })
  delivery_transit_min_days: number;

  @Prop({ type: Number, default: 5 })
  delivery_transit_max_days: number;

  // ── Bespoke quotes ──
  // How many vendors may hold an ACTIVE quote request on one design at a
  // time (expired/declined quotes free their slot).
  @Prop({ type: Number, default: 5 })
  max_quote_vendors_per_design: number;

  @Prop({ type: Number, default: 0 })
  tailored_order_upfront_percent: number;

  // Share of a custom or bespoke item a customer forfeits by cancelling after
  // the tailor has confirmed it (work has started). Paid to the tailor; the
  // rest is refunded. Cancelling before confirmation, or any cancellation the
  // vendor causes, is always free. 0 = cancellation is always free.
  @Prop({ type: Number, default: 30 })
  custom_cancellation_fee_percent: number;

  // ── Bespoke: deposit + balance (orders/bespoke-payment-plan.ts) ──
  // Share of the tailor's quote charged when the customer accepts it. The
  // balance is charged when the tailor sends photos of the finished piece.
  // 0 or 100 = the whole quote is paid at acceptance.
  @Prop({ type: Number, default: 50 })
  bespoke_deposit_percent: number;

  // Days the customer has to pay the balance after the photos arrive. When
  // they pass unpaid, the order closes and the tailor keeps the deposit.
  @Prop({ type: Number, default: 14 })
  bespoke_balance_days: number;

  // ── Listing review ──
  // How a newly published listing reaches the shop. 'review_first': hidden
  // until an admin approves it. 'live_first': visible at once while it waits
  // in the review queue; a rejection takes it down. Rejected listings are
  // hidden either way. Read through products/customer-visibility.
  @Prop({ type: String, enum: ['review_first', 'live_first'], default: 'review_first' })
  listing_review_mode: 'review_first' | 'live_first';

  // How vendors are verified. 'qoreid': the hosted identity checks. 'manual':
  // vendors accept the agreement and submit their CAC number and payout
  // account; the team checks them by hand (qoreid/manual-verification.ts).
  // Switching back to 'qoreid' gives manually approved vendors
  // manual_verification_grace_days to finish the full checks.
  @Prop({ type: String, enum: ['qoreid', 'manual'], default: 'qoreid' })
  vendor_verification_mode: 'qoreid' | 'manual';

  @Prop({ type: Number, default: 30, min: 1 })
  manual_verification_grace_days: number;

  @Prop({ type: Number, default: 10 })
  reservation_fee_percent: number;

  // ── Product image rules (enforced on upload) ──
  // Minimum short edge for a PRODUCT photo. Rejecting an upload blocks a
  // vendor mid-flow, so this is admin-tunable: it can be relaxed instantly if
  // it turns out to be catching legitimate photos, and tightened as upload
  // quality improves, without a deploy. 0 disables the check.
  @Prop({ type: Number, default: 800 })
  product_image_min_short_edge: number;

  // Friendly maximum upload size in MB. A hard ceiling above this still
  // applies in multer to bound memory.
  @Prop({ type: Number, default: 10 })
  product_image_max_mb: number;

  /**
   * Read the text inside product photos and refuse any carrying contact
   * details, so a phone number cannot simply move from the description into
   * the image.
   *
   * Off by default on purpose: this uses Cloudinary's OCR add-on, which is
   * billed per upload and which Cloudinary rejects outright if the account has
   * no subscription - turning it on blind would stop every product upload.
   * Subscribe first, then switch this on.
   */
  @Prop({ type: Boolean, default: false })
  product_image_scan_text: boolean;

  // Availability thresholds. A variant at/under `low_stock_threshold` units (or a
  // fabric with fewer than `low_fabric_yards` yards left) is flagged "low stock".
  @Prop({ type: Number, default: 5 })
  low_stock_threshold: number;

  @Prop({ type: Number, default: 0 })
  low_fabric_yards: number; // 0 → fall back to 2× the fabric's min_cut

  // What people can buy: admin-set packs (wallets/token-packs.ts). Unset =
  // DEFAULT_TOKEN_PACKS. Round naira prices, bonus tokens on bigger packs.
  @Prop({ type: [Object], default: undefined })
  token_packs?: {
    id: string;
    name: string;
    tokens: number;
    bonus_tokens: number;
    price_ngn: number;
    tag: string | null;
    active: boolean;
  }[];

  @Prop({
    type: {
      usd: {
        amount: { type: Number, default: 0.01 },
        currency: { type: String, default: 'USD' },
      },
      ngn: {
        amount: { type: Number, default: 15 },
        currency: { type: String, default: 'NGN' },
        last_updated: { type: Date, default: new Date() },
      },
    },
    default: {
      usd: { amount: 0.01, currency: 'USD' },
      ngn: { amount: 15, currency: 'NGN', last_updated: new Date() },
    },
  })
  token_price: {
    usd: { amount: number; currency: string };
    ngn: { amount: number; currency: string; last_updated: Date };
  };

  // ── Multi-currency (plan Phase 1) ──
  // Group/consolidation currency for platform revenue (Qlozet, Inc. parent).
  @Prop({ type: String, default: 'USD' })
  base_currency: string;

  // Currencies customers can browse/pay in. Launch: NGN + USD (GBP/EUR later —
  // adding one here is the whole rollout for display).
  @Prop({ type: [String], default: ['NGN', 'USD'] })
  supported_currencies: string[];

  // Spread over mid-market applied when locking a checkout FX rate.
  @Prop({ type: Number, default: 2 })
  fx_markup_percent: number;

  // Which processor charges each currency; `default` covers the rest.
  @Prop({ type: Object, default: { NGN: 'paystack', default: 'stripe' } })
  currency_processor_map: Record<string, string>;

  // Kill-switch: non-NGN routing refuses until Stripe (Phase 3) is live.
  @Prop({ type: Boolean, default: false })
  stripe_enabled: boolean;

  // ── Naira card payments: two providers with failover ──
  // Which provider naira checkouts try first. If it can't start a payment,
  // the other one is tried (see payment/naira-gateway.service.ts).
  @Prop({ type: String, enum: ['paystack', 'flutterwave'], default: 'paystack' })
  naira_processor: 'paystack' | 'flutterwave';

  // Flutterwave joins checkout only when this is on AND FLW_SECRET_KEY is set.
  // Keep off until Flutterwave has approved the account for live payments.
  @Prop({ type: Boolean, default: false })
  flutterwave_enabled: boolean;

  // Send a payout through Flutterwave when Paystack refuses it (for example,
  // not enough Paystack balance because customers paid through Flutterwave).
  @Prop({ type: Boolean, default: false })
  flutterwave_payouts_enabled: boolean;

  // How stores get their money (docs/split-payments-plan.md).
  // 'wallet': Qlozet collects and pays stores later (the old way).
  // 'split': each payment sends the store's share straight to its subaccount,
  // and a store without one can't be sold from. Switch on once checkout splits.
  @Prop({ type: String, enum: ['wallet', 'split'], default: 'wallet' })
  settlement_mode: 'wallet' | 'split';

  // Split mode: a store that owes Qlozet more than this (naira, from refunds
  // its next payments haven't covered yet) can't be sold from until it pays.
  // 0 turns the limit off.
  @Prop({ type: Number, default: 50000 })
  split_debt_limit: number;
}

export type PlatformSettingsDocument = PlatformSettings & Document;
export const PlatformSettingsSchema =
  SchemaFactory.createForClass(PlatformSettings);
