import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema, Types } from 'mongoose';
import type { FitNote } from '../../../common/utils/fit-notes';

export type UserDocument = User & Document;

/**
 * How this account signs in.
 *
 * An enum rather than a boolean because Apple's App Store requires Sign in
 * with Apple alongside Google in any iOS app that offers Google, so a third
 * value is a question of when, not if.
 */
export enum AuthProvider {
  LOCAL = 'local',
  GOOGLE = 'google',
}

/** Currencies a shopper can see prices in (the shop's CurrencyContext). */
export const DISPLAY_CURRENCIES = ['NGN', 'USD'] as const;
export type DisplayCurrency = (typeof DISPLAY_CURRENCIES)[number];

export enum UserType {
  PLATFORM = 'platform',
  ADMIN = 'platform', // alias for PLATFORM
  VENDOR = 'vendor',
  CUSTOMER = 'customer',
}

@Schema({ timestamps: true })
export class User extends Document {
  @Prop({ required: true, trim: true })
  full_name: string;

  // Unique per account type, not globally (indexes at the bottom): one
  // person may hold a shopping account and a store account on the same
  // email and number. See modules/auth/linked-accounts.ts.
  @Prop({ required: true, lowercase: true, trim: true })
  email: string;

  @Prop({ required: false })
  phone_number?: string;

  /**
   * Absent for accounts that only ever signed in through a provider. Code
   * that compares a password must check this exists first - bcrypt.compare
   * against undefined throws rather than returning false.
   */
  @Prop({ required: false, select: false })
  hashed_password?: string;

  @Prop({
    required: true,
    enum: AuthProvider,
    default: AuthProvider.LOCAL,
    index: true,
  })
  auth_provider: AuthProvider;

  /** Google's stable subject id. Sparse: only provider accounts carry one. */
  @Prop({ required: false, unique: true, sparse: true, select: false })
  google_id?: string;

  /**
   * The influencer referral link (waitlist/waitlist-ref.ts) this account
   * signed up through, set once at sign-up. Counted per link for the admin.
   */
  @Prop({ index: true, sparse: true })
  signup_ref?: string;

  /**
   * The first quick measurement estimate is free (measurement/free-estimate.ts):
   * it's offered at sign-up, when a new shopper has no tokens. Set once used.
   */
  @Prop({ default: false })
  free_estimate_used?: boolean;

  @Prop({ required: true, enum: UserType, default: UserType.CUSTOMER })
  type: UserType;

  @Prop({ type: Date })
  dob?: Date;

  @Prop({ required: false })
  gender: string;

  /**
   * The currency this shopper chose to see prices in, on the web or in the
   * app (display only: every charge is still in naira). Null until they
   * choose; the app then guesses from the phone's region, the web from the
   * visitor's country. Saved here so one choice follows them everywhere.
   */
  @Prop({ type: String, enum: [...DISPLAY_CURRENCIES, null], default: null })
  display_currency?: DisplayCurrency | null;

  @Prop({ default: false })
  email_verified: boolean;

  @Prop({
    type: MongooseSchema.Types.ObjectId,
    ref: 'Role',
    default: null,
  })
  role?: Types.ObjectId;
  @Prop({ type: String, unique: true, sparse: true, lowercase: true, trim: true })
  username?: string;
  @Prop({ type: String, select: false })
  email_verification_token?: string;

  @Prop({ type: Date, select: false })
  email_verification_expires?: Date;

  /** Wrong codes entered against the current code; reset by each new code. */
  @Prop({ type: Number, default: 0, select: false })
  email_verification_attempts?: number;

  @Prop({
    type: {
      pin: String, // sha256 hash of the 6-digit code (never stored in plaintext)
      expire_at: Date,
      attempts: { type: Number, default: 0 }, // wrong-code tries; lock after a cap
      last_sent_at: Date, // resend-cooldown anchor
    },
    select: false,
  })
  password_reset_code?: {
    pin: string;
    expire_at: Date;
    attempts?: number;
    last_sent_at?: Date;
  };

  @Prop({
    default:
      'https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcQB2J8Tc056dMI-wNe0vmFtByW-ySbA3bY3nQ&s',
  })
  profile_picture: string;

  @Prop({
    type: String,
    enum: ['active', 'inactive', 'suspended'],
    default: 'active',
  })
  status: string;

  @Prop({ default: false })
  must_change_password: boolean;

  @Prop({ type: String, select: true })
  refresh_token?: string;

  /**
   * When this user last signed in successfully.
   *
   * Stamped by AuthService on every login (customer, vendor and platform), so
   * the admin console can tell a dormant account from an active one. `null`
   * means "has not signed in since this field existed" — not "never signed
   * in" — for accounts created before it was added.
   */
  @Prop({ type: Date, default: null })
  last_login_at?: Date;

  @Prop({ type: [MongooseSchema.Types.ObjectId], ref: 'Product', default: [] })
  wishlist?: Types.ObjectId[];

  @Prop({ type: [String], default: [] })
  email_preferences?: string[];

  @Prop({ type: Date })
  last_verification_email_sent?: Date;

  @Prop({ type: Date })
  last_welcome_email_sent?: Date;

  @Prop({ type: Number, default: 0 })
  verification_email_attempts?: number;

  @Prop({ type: Date })
  email_verified_at?: Date;
  @Prop({ type: String, default: null })
  wears_preference: string;

  @Prop({ type: [String], default: [] })
  aesthetic_preferences: string[];

  @Prop({ type: [String], default: [] })
  body_fit: string[];

  @Prop({ type: Boolean, default: false })
  is_email_preference_selected: boolean;

  /**
   * Push switches turned off, per app: { customer: { announcements: false },
   * vendor: { team: false } }. Missing = on; locked switches are always on
   * (modules/push/push-preferences.ts).
   */
  @Prop({ type: Object, default: {} })
  push_preferences?: Record<string, Record<string, boolean>>;
  @Prop({
    type: [
      {
        name: { type: String, default: 'default' },
        createdAt: { type: Date, default: () => new Date() },
        active: { type: Boolean, default: true },
        unit: { type: String, enum: ['cm', 'inch'], default: 'cm' },
        measurements: {
          type: Map,
          of: Number,
          default: {},
        },
        // Prediction provenance (schema v2): what produced this set — height,
        // weight_kg, gender, model variant, mask method. Re-prediction + audit.
        inputs: { type: Object, default: null },
        // Per-measurement { tier, mae_cm, method } keyed by measurement name,
        // so the vendor's grid can badge rough values ("verify with customer")
        // and show expected error.
        tailoring_meta: { type: Object, default: null },
        // How the set was taken: manual (tape), estimate (height & weight),
        // mixed (an estimate the customer then corrected by hand), scan.
        method: { type: String, default: null },
        // Last time the numbers changed (createdAt never moves on an edit).
        updated_at: { type: Date, default: null },
        // How earlier pieces fit, kept with the customer's consent
        // (common/utils/fit-notes.ts). About the garment, never the body.
        fit_notes: { type: [Object], default: [] },
      },
    ],
    default: [],
  })
  measurementSets?: {
    name: string;
    createdAt: Date;
    active: boolean;
    unit: 'cm' | 'inch';
    measurements: Record<string, number>;
    inputs?: Record<string, any> | null;
    tailoring_meta?: Record<
      string,
      { tier?: string; mae_cm?: number | null; method?: string }
    > | null;
    method?: 'manual' | 'estimate' | 'mixed' | 'scan' | 'photo' | null;
    updated_at?: Date | null;
    fit_notes?: FitNote[];
  }[];

  @Prop({
    type: {
      bodyType: { type: String },
      confidence: { type: String, enum: ['high', 'medium', 'low'] },
      flattering_fits: { type: [String], default: [] },
      avoid_fits: { type: [String], default: [] },
      style_advice: { type: [String], default: [] },
      computed_at: { type: Date },
      from_set: { type: String },
      classifier_version: { type: Number },
    },
    default: null,
  })
  body_type_classification?: {
    bodyType: string;
    confidence: string;
    flattering_fits: string[];
    avoid_fits: string[];
    style_advice: string[];
    computed_at: Date;
    from_set: string;
    classifier_version?: number;
  };

  @Prop({
    type: {
      product_ids: { type: [String], default: [] },
      computed_at: { type: Date },
      from_set: { type: String },
    },
    default: null,
  })
  fitting_products_cache?: {
    product_ids: string[];
    computed_at: Date;
    from_set: string;
  };

  @Prop({
    type: MongooseSchema.Types.ObjectId,
    ref: 'Business',
    default: null,
  })
  business: Types.ObjectId;
  @Prop({ type: [MongooseSchema.Types.ObjectId], ref: 'Business', default: [] })
  following_businesses?: Types.ObjectId[];
}

export const UserSchema = SchemaFactory.createForClass(User);

// One shopping account and one store account per email / number. The old
// global indexes (email_1, phone_number_1) are dropped at boot by
// LinkedAccountsIndexMigration.
UserSchema.index({ email: 1, type: 1 }, { unique: true, name: 'email_type_unique' });
UserSchema.index(
  { phone_number: 1, type: 1 },
  {
    unique: true,
    name: 'phone_type_unique',
    // Not sparse: type is always set, so a sparse compound index would still
    // index every account with no number and refuse the second one.
    partialFilterExpression: { phone_number: { $type: 'string' } },
  },
);
UserSchema.index({ email_verification_token: 1 });
UserSchema.index({ email_verification_expires: 1 });
UserSchema.index({ status: 1, email_verified: 1 });
