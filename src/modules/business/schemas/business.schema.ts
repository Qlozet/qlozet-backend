import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema, Types } from 'mongoose';

export enum BusinessStatus {
  PENDING = 'pending',
  // Hyphen, to match the persisted values (the `status` @Prop enum below and the
  // 'in-review' string used by updateBusinessStatus / the platform route).
  IN_REVIEW = 'in-review',
  APPROVED = 'approved',
  VERIFIED = 'verified',
  REJECTED = 'rejected',
}
/**
 * Where a vendor is in getting cleared to sell.
 *
 * Deliberately separate from BusinessStatus. That field answers "may this
 * vendor trade" and is what the catalogue and checkout gate on; this one
 * answers "how far through verification are they", which is a longer story
 * with states that have no trading meaning - a vendor halfway through a
 * provider flow is simply not approved, same as one who never started.
 *
 * ACTION_REQUIRED is the state BusinessStatus could not express. Without it a
 * failed check is indistinguishable from a rejection, so a vendor who merely
 * held their ID at a bad angle gets told no, permanently, with no way back.
 */
export enum VerificationState {
  NOT_STARTED = 'not_started',
  /** A provider session is open; the vendor is partway through. */
  IN_PROGRESS = 'in_progress',
  /** The provider has returned results; nobody has looked at them yet. */
  PROVIDER_COMPLETE = 'provider_complete',
  AWAITING_REVIEW = 'awaiting_review',
  APPROVED = 'approved',
  /** Fixable. Carries a reason and grants one retry. */
  ACTION_REQUIRED = 'action_required',
  REJECTED = 'rejected',
}

export type BusinessDocument = Business & Document;

@Schema({ timestamps: true })
export class Business extends Document {
  @Prop({ required: true, trim: true })
  business_name: string;

  // The store's address on the shop: shop.qlozet.app/s/<slug>. Rules and
  // assignment in ../store-slug.ts. No default: the unique index is sparse, so
  // stores without one yet must not all share a null.
  @Prop({ type: String, unique: true, sparse: true, lowercase: true, trim: true })
  slug?: string;

  // Addresses this store used before; they redirect to the current one and
  // nobody else can take them while kept (PREVIOUS_SLUGS_KEPT).
  @Prop({ type: [String], default: [], index: true })
  previous_slugs?: string[];

  @Prop({ required: false, unique: true, sparse: true, lowercase: true, trim: true })
  business_email: string;

  @Prop({ required: false })
  business_phone_number?: string;

  @Prop({ required: false })
  business_address: string;

  @Prop({ type: Number, default: null })
  address_code?: number; // Shipbubble validated address code

  @Prop({ type: String, default: null })
  validated_address?: string; // Formatted address from Shipbubble

  @Prop()
  address_line_2?: string;

  @Prop()
  time_zone?: string;

  @Prop()
  country?: string;

  @Prop()
  state?: string;

  @Prop()
  city?: string;

  @Prop()
  zip_code?: string;

  @Prop({ default: false })
  address_completed: boolean;

  // No bvn / nin here on purpose. The platform collected both, stored them
  // in plaintext, excluded them from its own admin projection, and never read
  // them for anything - not payouts, which run off transfer_recipient_code,
  // and not verification, which uses QoreID. Holding Nigeria's two most
  // sensitive identifiers with no purpose fails data minimisation, and a BVN
  // cannot be rotated after a leak the way a password can.
  //
  // Identity lives in `verification` below: a verdict, a provider reference, a
  // verified name and a masked id. The identity check deliberately uses vNIN -
  // a rotatable virtual NIN the vendor generates - so the real number never
  // needs to be handled at all.
  //
  // scripts/drop-vendor-identity-numbers.ts removes what was already stored.

  @Prop({ required: false })
  display_picture_url?: string;

  @Prop()
  website?: string;

  @Prop({ type: [String], default: [] })
  cac_document_url?: string[];

  @Prop({ required: false })
  business_logo_url?: string;

  @Prop({ required: false })
  business_logo_svg_url?: string;

  @Prop({ required: false })
  cover_image_url?: string;

  @Prop({ required: false })
  theme_color?: string; // Vendor storefront accent color (hex, e.g. '#8D7F72')

  @Prop({
    type: {
      instagram: { type: String, default: null },
      twitter: { type: String, default: null },
      pinterest: { type: String, default: null },
      youtube: { type: String, default: null },
      tiktok: { type: String, default: null },
    },
    default: {},
  })
  social_links?: {
    instagram?: string;
    twitter?: string;
    pinterest?: string;
    youtube?: string;
    tiktok?: string;
  };

  @Prop({ type: Boolean, default: true })
  accepts_external_fabric: boolean; // Whether this vendor accepts fabric from other vendors for bespoke orders

  /**
   * Whether this vendor takes bespoke / made-to-measure work.
   *
   * A capability, not a vendor "type". What a vendor sells is already
   * derivable from the products they list; this is the one thing that is not,
   * because a tailor with an empty catalogue still wants quote requests and
   * an accessory shop with a full one does not.
   *
   * Defaults to true, which is exactly today's behaviour - every business
   * could be sent a request - so no existing vendor silently stops receiving
   * work. scripts/backfill-accepts-bespoke.ts turns it off for the businesses
   * that have clearly never done tailoring.
   */
  @Prop({ type: Boolean, default: true })
  accepts_bespoke: boolean;

  /**
   * What the store sells, as the vendor answered after sign-up (offerings.ts).
   * Empty with no answer date = not asked yet; the vendor console asks once.
   */
  @Prop({ type: [String], default: [], index: true })
  offerings: string[];

  @Prop({ type: Date, default: null })
  offerings_answered_at?: Date | null;

  /** The vendor hid the dashboard's first-steps card. */
  @Prop({ type: Date, default: null })
  setup_dismissed_at?: Date | null;

  // ─── Vendor order preferences (flat, editable via PATCH /business/profile) ───
  @Prop({ type: Boolean, default: false })
  order_confirmation: boolean; // auto-confirm incoming orders

  @Prop({ type: Boolean, default: true })
  order_notifications: boolean; // notify on order status changes

  @Prop({ type: Boolean, default: true })
  order_tracking: boolean; // customer-facing order tracking

  /**
   * @deprecated Orders-per-day throttles arrivals but not workload — a cap of
   * 3/day still lets 30 orders pile up on the bench over ten days. Superseded
   * by max_open_orders; kept so legacy documents still read.
   */
  @Prop({ type: Number, default: 0 })
  daily_order_limit: number;

  // How many orders this vendor can have IN FLIGHT at once (0 = no limit).
  // Counts paid orders that are neither completed nor cancelled, which is what
  // actually saturates a workshop — a tailor with a full bench is full
  // regardless of when those orders arrived.
  @Prop({ type: Number, default: 0 })
  max_open_orders: number;

  @Prop({ type: Boolean, default: false })
  automatic_refunds: boolean; // auto-process refunds on returns

  @Prop({ type: Number, default: 0 })
  return_window_days: number; // 0 | 7 | 14 | 30 | 60

  @Prop({ type: Boolean, default: true })
  custom_order_options: boolean; // allow add-ons / customisation

  // The vendor's SETTLEMENT currency (multi-currency plan): what they earn and
  // are paid out in. Defaulted from country at onboarding (NG→NGN, US→USD,
  // GB→GBP); also what their prices are denominated in.
  @Prop({ type: String, default: 'NGN' })
  default_currency: string; // NGN | USD | GBP | EUR

  // Which rail pays this vendor: Paystack Transfers (₦) or Stripe Connect
  // ($/£ — Phase 4). Follows default_currency.
  @Prop({ type: String, enum: ['paystack', 'stripe_connect'], default: 'paystack' })
  payout_rail?: 'paystack' | 'stripe_connect';

  // Stripe Connect account id for US/UK vendors (Phase 4).
  @Prop({ type: String, default: null })
  stripe_connect_id?: string | null;

  @Prop({ default: false })
  email_verified: boolean;

  @Prop({ default: null })
  verification_token?: string;

  @Prop({ default: false })
  verification_token_used?: boolean;

  @Prop({ default: null })
  verification_token_expiration?: Date;

  @Prop()
  description?: string;

  @Prop({ default: 0 })
  successful_deliveries?: number;

  @Prop({ default: 0 })
  returned_deliveries?: number;

  @Prop({ default: 0 })
  total_items_sold?: number;

  @Prop({ default: 0 })
  success_rate?: number;

  @Prop({ default: false })
  is_featured?: boolean;

  @Prop({ default: 0 })
  earnings?: number;

  @Prop()
  year_founded?: string;

  @Prop({ type: [MongooseSchema.Types.ObjectId], ref: 'User', default: [] })
  followers?: Types.ObjectId[];

  @Prop({ default: true })
  is_active?: boolean;

  /**
   * True while the vendor has at least one unresolved flag. Denormalised from
   * the vendor_notes collection so the vendors LIST can mark flagged rows
   * without joining notes per row; VendorNotesService keeps it in step.
   */
  @Prop({ type: Boolean, default: false, index: true })
  is_flagged?: boolean;

  @Prop({ default: false })
  two_factor_auth?: boolean;

  @Prop({ default: null })
  two_factor_code?: string;

  @Prop({ default: null })
  two_factor_code_expiration?: Date;

  @Prop({
    type: {
      general: {
        enable_order_confirmation: { type: Boolean, default: true },
        enable_order_notifications: { type: Boolean, default: true },
      },
      notifications: {
        order_status: { type: Boolean, default: true },
        returns_and_refunds: { type: Boolean, default: true },
        order_tracking: { type: Boolean, default: true },
      },
      customization: {
        daily_order_limit: { type: Number, default: 0 },
      },
      worker_settings: {
        max_workers: { type: Number, default: 10 },
        allow_worker_invites: { type: Boolean, default: true },
        require_approval: { type: Boolean, default: true },
      },
    },
    default: {},
  })
  order_settings?: {
    general: {
      enable_order_confirmation: boolean;
      enable_order_notifications: boolean;
    };
    notifications: {
      order_status: boolean;
      returns_and_refunds: boolean;
      order_tracking: boolean;
    };
    customization: { daily_order_limit: number };
    worker_settings: {
      max_workers: number;
      allow_worker_invites: boolean;
      require_approval: boolean;
    };
  };
  @Prop({
    type: String,
    enum: ['pending', 'in-review', 'approved', 'verified', 'rejected'],
    default: 'pending',
  })
  status: string;

  // Aggregated bespoke fit outcomes from post-delivery feedback — the
  // vendor's real fit track record (perfect / minor_issues / poor counts).
  @Prop({
    type: Object,
    default: { perfect: 0, minor_issues: 0, poor: 0 },
  })
  fit_stats?: { perfect: number; minor_issues: number; poor: number };

  @Prop({
    type: String,
    enum: Object.values(VerificationState),
    default: VerificationState.NOT_STARTED,
  })
  verification_state: VerificationState;

  /**
   * Why the vendor is in ACTION_REQUIRED or REJECTED, in words they can read.
   *
   * Written for the vendor, not for us: "The name on your bank account does
   * not match your ID" is actionable, "NUBAN_NAME_MISMATCH" is not. Shown
   * verbatim in their dashboard.
   */
  @Prop({ type: String, default: null })
  verification_message?: string | null;

  /**
   * Provider attempts spent. Each run of the hosted flow costs real money, so
   * retries are granted deliberately rather than taken: moving a vendor to
   * ACTION_REQUIRED is what buys them another one.
   */
  @Prop({ type: Number, default: 0 })
  verification_attempts: number;

  @Prop({ type: Number, default: 1 })
  verification_attempts_allowed: number;

  /**
   * Whether the one automatic retry has been used. The first time the
   * provider's checks fail, the vendor gets another attempt without waiting
   * for support (most failures are an expired virtual NIN or a blurry
   * video); after that, retries are an admin decision again.
   */
  @Prop({ type: Boolean, default: false })
  verification_auto_retry_granted: boolean;

  /**
   * The attempt number whose failed run has already been flagged. Each new
   * run spends an attempt, so a repeat delivery of the same run's completion
   * event is recognised and ignored.
   */
  @Prop({ type: Number, default: null })
  verification_failure_flagged_attempt?: number | null;

  @Prop({ type: Date, default: null })
  verification_submitted_at?: Date | null;

  /**
   * How the vendor was (or is being) verified: 'qoreid' through the hosted
   * identity checks, 'manual' by the Qlozet team while QoreID was not
   * available (qoreid/manual-verification.ts). Null before they submit.
   */
  @Prop({ type: String, enum: ['qoreid', 'manual', null], default: null })
  verification_method?: 'qoreid' | 'manual' | null;

  /**
   * Manually approved vendors only: when they must have finished the QoreID
   * checks. Set when the platform switches back to QoreID; cleared when they
   * pass. Past it, the daily check pauses them until they finish.
   */
  @Prop({ type: Date, default: null })
  full_verification_due_at?: Date | null;

  @Prop({ type: Date, default: null })
  verification_decided_at?: Date | null;

  /**
   * The vendor's acceptance of the service agreement.
   *
   * Versioned, because an agreement nobody can date is not worth much if it is
   * ever disputed: we record which text they accepted, when, who clicked, and
   * from where. A new version re-prompts rather than silently applying.
   */
  @Prop({ type: Object, default: null })
  service_agreement?: {
    version: string;
    accepted_at: Date;
    accepted_by?: Types.ObjectId | null;
    /** As seen by the server, for the audit trail. */
    ip?: string | null;
  } | null;

  /**
   * "How orders work": the vendor read the order rules and ticked "I
   * understand". The version names the wording and every number shown
   * (business/order-rules.ts); `terms` keeps those numbers as they were.
   */
  @Prop({ type: Object, default: null })
  order_rules_ack?: {
    version: string;
    terms: Record<string, number>;
    accepted_at: Date;
    accepted_by?: Types.ObjectId | string | null;
  } | null;

  // QoreID verification results — storage-safe summaries only (verdict,
  // provider ref, verified name, masked id). Identity numbers are never
  // persisted; bank account details are (payouts need them) and the CAC RC
  // number is public registry data.
  @Prop({ type: Object, default: {} })
  verification?: {
    identity?: Record<string, any> | null;
    business?: Record<string, any> | null;
    bank?: Record<string, any> | null;
    /** Manual verification: what the vendor gave and what the reviewer checked. */
    manual?: {
      rc_number?: string;
      payout_account_name?: string | null;
      payout_bank_name?: string | null;
      payout_account_last4?: string | null;
      submitted_at?: Date;
      checks?: Record<string, boolean>;
      note?: string | null;
      checked_by?: string | null;
      checked_at?: Date | null;
      upgraded_at?: Date | null;
    } | null;
  };
  @Prop({
    type: {
      id: { type: MongooseSchema.Types.ObjectId, ref: 'User' },
      name: String,
      email: String,
    },
    default: null,
  })
  created_by?: {
    id?: Types.ObjectId;
    name?: string;
    email?: string;
  };
  @Prop({
    type: [MongooseSchema.Types.ObjectId],
    ref: 'TeamMember',
    default: [],
  })
  team_members?: Types.ObjectId[];
  @Prop({ type: Number, default: 0 })
  lifetime_earned?: number;

  @Prop({ type: Number, default: 0 })
  lifetime_paid_out?: number;

  @Prop({ type: Date, default: null })
  last_payout_date?: Date;

  @Prop({ type: Date, default: null })
  next_payout_date?: Date;

  @Prop({ type: [String], default: [] })
  payout_history?: string[]; // store payout ref IDs for audit

  // Paystack transfer recipient code (e.g. "RCP_xxxxx") — a STRING. It was
  // typed as number, so Mongoose cast the "RCP_..." code to NaN on save and it
  // never persisted, leaving vendors unable to withdraw ("link a bank account").
  @Prop({ type: String, default: null })
  transfer_recipient_code?: string;

  // Linked payout (bank) account details, saved when the recipient is created
  // so the vendor's Settings → Payout screen can show what's linked.
  @Prop({ type: String, default: null })
  payout_bank_name?: string;

  @Prop({ type: String, default: null })
  payout_bank_code?: string;

  @Prop({ type: String, default: null })
  payout_account_number?: string;

  @Prop({ type: String, default: null })
  payout_account_name?: string;

  // ── Split payments (docs/split-payments-plan.md) ──
  // The store's subaccounts: at checkout the provider sends the store's share
  // straight to this bank, so Qlozet never holds it. Kept in step with the
  // payout account above by SubaccountService.

  // Flutterwave (main provider): `subaccount_id` ("RS_...") goes in charges;
  // the numeric id is what update/delete take.
  @Prop({ type: String, default: null })
  flutterwave_subaccount_id?: string;

  @Prop({ type: Number, default: null })
  flutterwave_subaccount_ref?: number;

  // Paystack (backup provider): "ACCT_...".
  @Prop({ type: String, default: null })
  paystack_subaccount_code?: string;

  // The bank + account each subaccount was made for ("<bank code>:<number>"),
  // so a changed payout account is noticed and both are moved to it.
  @Prop({ type: String, default: null })
  flutterwave_subaccount_for?: string;

  @Prop({ type: String, default: null })
  paystack_subaccount_for?: string;

  // Can take split payments (Flutterwave subaccount matches the payout account).
  @Prop({ type: Boolean, default: false })
  split_ready?: boolean;

  // Also has a matching Paystack subaccount, so Paystack can take over.
  @Prop({ type: Boolean, default: false })
  split_backup_ready?: boolean;

  // Last setup problem, for admins; cleared once both providers are set.
  @Prop({ type: String, default: null })
  subaccount_error?: string;

  @Prop({ type: Date, default: null })
  subaccount_attempted_at?: Date;
  @Prop()
  createdAt?: Date;

  @Prop()
  updatedAt?: Date;
}

export const BusinessSchema = SchemaFactory.createForClass(Business);

// Fix: Drop the old non-sparse unique index on business_email so Mongoose
// can recreate it with sparse: true. Without this, MongoDB rejects multiple
// businesses with null business_email (E11000 duplicate key on null).
BusinessSchema.pre('init', async function () {
  // This runs once on model init — noop after first run
});

// Programmatic index fix — run once on model compilation
BusinessSchema.statics.fixIndexes = async function () {
  try {
    await this.collection.dropIndex('business_email_1');
    console.log('✅ Dropped old business_email_1 index');
  } catch (e: any) {
    if (e.codeName !== 'IndexNotFound') {
      console.log('ℹ️ business_email_1 index:', e.message);
    }
  }
  await this.ensureIndexes();
  console.log('✅ Recreated business indexes (with sparse)');
};
