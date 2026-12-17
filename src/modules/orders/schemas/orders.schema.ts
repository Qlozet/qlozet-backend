import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { PaymentPlan } from '../bespoke-payment-plan';
import { HydratedDocument, Types, Schema as MongooseSchema } from 'mongoose';
import { Address, AddressSchema } from '../../ums/schemas/address.schema';

export enum OrderStatus {
  PENDING = 'pending',
  IN_REVIEW = 'in_review',
  PROCESSING = 'processing',
  IN_TRANSIT = 'in_transit',
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
  RETURNED = 'returned',
}
export const ALLOWED_STATUSES = [OrderStatus.PROCESSING, OrderStatus.COMPLETED];

/**
 * Order states that occupy a vendor's capacity — the ones where they still owe
 * work. `in_transit` is out (the piece has shipped, the bench is clear) and so
 * is `returned`, which would otherwise hold a slot FOREVER since a returned
 * order never reaches `completed`. `pending` stays because finalisation
 * records payment and flips status in two separate writes: a crash between
 * them leaves a paid order stuck there that the vendor can still see and work.
 * Always pair with `payment_status: 'paid'` — that is what excludes abandoned
 * checkouts, not this list.
 */
export const CAPACITY_OCCUPYING_STATUSES = [
  OrderStatus.PENDING,
  OrderStatus.IN_REVIEW,
  OrderStatus.PROCESSING,
];

export enum ShipmentStatus {
  PENDING = 'pending',
  READY_TO_SHIP = 'ready_to_ship',
  SHIPPED = 'shipped',
  IN_TRANSIT = 'in_transit',
  DELIVERED = 'delivered',
  FAILED = 'failed',
}

export enum ShipmentType {
  VENDOR_TO_CUSTOMER = 'vendor_to_customer',
  FABRIC_TRANSFER = 'fabric_transfer',
}

export type OrderDocument = HydratedDocument<Order>;

/** ------------------ Sub-schemas for selections ------------------ */
@Schema({ _id: false })
class VariantSelection {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Variant', required: true })
  variant_id: Types.ObjectId;

  @Prop({ type: String })
  size?: string;
  // Colour name + hex snapshot (from the product's colour variant) so order and
  // item views can show the chosen colour without re-resolving the product.
  @Prop({ type: String })
  color?: string;
  @Prop({ type: String })
  hex?: string;
  @Prop({ type: Number, min: 1 })
  price: number;
  @Prop({ type: Number, min: 1 })
  quantity: number;
  @Prop({ type: Number, min: 1 })
  total_amount: number;
}

@Schema({ _id: false })
class FabricSelection {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Fabric', required: true })
  fabric_id: Types.ObjectId;

  @Prop({ type: Number, min: 0.1 })
  yardage: number;

  @Prop({ type: Number, min: 1 })
  price: number;

  @Prop({ type: Number, min: 1 })
  quantity: number;

  // Bought by the piece: yardage is the piece length, quantity the pieces.
  @Prop({ type: Number, default: null })
  pieces?: number | null;

  // The fabric listing this comes from, when it is not the item's product
  // (a bespoke garment's lining from the tailor's own stock). null = the
  // item's product.
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Product', default: null })
  product_id?: Types.ObjectId | null;

  @Prop({ type: Number, min: 1 })
  total_amount: number;
}

@Schema()
class StyleSelection {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Style', required: true })
  style_id: Types.ObjectId;
  // A style can be free (a plain round neck), and a free default is filled
  // in on every order that leaves its part empty.
  @Prop({ type: Number, min: 0 })
  price: number;
  @Prop({ type: Number, min: 1 })
  quantity: number;
  @Prop({ type: Number, min: 0 })
  total_amount: number;
}

@Schema({ _id: false })
class AccessorySelection {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Accessory', required: true })
  accessory_id: Types.ObjectId;

  // Optional: the variant only pins stock. Accessories chosen without one are
  // priced at their base price; requiring it here threw a Mongoose
  // ValidationError (surfaced as a 500) when saving such an order.
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Variant', required: false })
  variant_id?: Types.ObjectId;
  // Display snapshots (accessory name + chosen variant colour).
  @Prop({ type: String })
  name?: string;
  @Prop({ type: String })
  color?: string;
  @Prop({ type: String })
  hex?: string;
  @Prop({ type: Number, min: 1 })
  price: number;
  @Prop({ type: Number, min: 1 })
  quantity: number;
  @Prop({ type: Number, min: 1 })
  total_amount: number;
}

@Schema({ _id: false })
class AddonSelection {
  @Prop({ type: MongooseSchema.Types.ObjectId, required: true })
  addon_id: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, required: true })
  variant_id: Types.ObjectId;

  @Prop({ type: Number, min: 1 })
  quantity: number;

  @Prop({ type: Number, min: 0 })
  price: number;

  @Prop({ type: Number, min: 0 })
  total_amount: number;
}

/** ------------------ Sub-schema for each item ------------------ */
// _id is enabled (Mongoose default) so a single item can be targeted for
// per-item vendor rejection. Orders placed before this change have no item ids
// and fall back to whole-shipment rejection.
@Schema()
export class OrderItem {
  // Optional: bespoke order items have no catalog product (the design/quote hold
  // the details). Standard order items always set this.
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Product', default: null })
  product: Types.ObjectId;

  // 'customize' for a made-to-fit garment. Order creation always passed it,
  // but without a schema field Mongoose dropped it, so every check on a
  // stored order's clothing_type was silently false. Orders placed before
  // this have none; look the product up for those.
  @Prop({ type: String, default: null })
  clothing_type?: string | null;

  @Prop({ type: String, default: null })
  product_kind?: string | null;
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Business', default: null })
  business: Types.ObjectId;

  @Prop({ type: [VariantSelection], default: [] })
  color_variant_selections?: VariantSelection[];

  @Prop({ type: [FabricSelection], default: [] })
  fabric_selections?: FabricSelection[];

  @Prop({ type: [StyleSelection], default: [] })
  style_selections?: StyleSelection[];

  @Prop({ type: [AccessorySelection], default: [] })
  accessory_selections?: AccessorySelection[];

  @Prop({ type: [AddonSelection], default: [] })
  addon_selections?: AddonSelection[];

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Product', default: null })
  applied_fabric?: Types.ObjectId;

  @Prop({ type: Number, default: null })
  applied_fabric_yards?: number;

  /** Garment size when the customer supplied the fabric. Without it the
   *  size travels only on a colour-variant selection, which such an order
   *  must not carry - the garment is cut from the supplied cloth, not
   *  taken off the shelf. */
  @Prop({ type: String, default: null })
  applied_fabric_size?: string;

  @Prop({ type: String })
  note?: string;

  @Prop({ type: Number, default: 0 })
  total_price?: number;

  // Frozen itemized pricing snapshot at order time (§27). `final` == total_price.
  @Prop({ type: Object })
  pricing?: {
    base: number;
    styles_total: number;
    fabric_total: number;
    variant_total: number;
    accessories_total: number;
    addons_total: number;
    // Customer-supplied external fabric cost (fabric vendor's revenue). Recorded
    // here for the books and added to the order total, but NOT in `final` /
    // total_price (which drives the tailor's earnings).
    external_fabric?: number;
    before_discount: number;
    discount: number;
    final: number;
  };

  // Per-item vendor rejection (e.g. out of stock on just this line). Refunds
  // and restocks only this item; the rest of the order proceeds.
  @Prop({ type: Boolean, default: false })
  rejected?: boolean;

  @Prop({ type: Date, default: null })
  rejected_at?: Date;

  @Prop({ type: String })
  rejection_reason?: string;

  // Order-time measurement snapshot for THIS garment. A single order can
  // carry custom items for different bodies (e.g. asoebi/family orders) —
  // each item freezes the set it must be sewn to.
  @Prop({ type: Object, default: null })
  body_profile?: {
    body_type?: string | null;
    confidence?: string | null;
    measurements: Record<string, number>;
    unit: string;
    fit_preferences?: string[];
    set_name?: string | null;
    /** Per-measurement { tier, mae_cm, method } from the prediction payload. */
    tailoring_meta?: Record<
      string,
      { tier?: string; mae_cm?: number | null; method?: string }
    > | null;
    /** manual | estimate | mixed | scan; null for older sets. */
    method?: string | null;
    measured_at?: Date | null;
    /** How earlier pieces fit (common/utils/fit-notes.ts). */
    fit_notes?: Record<string, any>[];
    /** Set when the customer corrected these numbers for this order. */
    updated_by_customer_at?: Date | null;
  } | null;

  // How the snapshot above covers this garment (common/utils/
  // garment-measurements.ts): which needed points are only rough estimates
  // and which extras the tailor may want to ask for. Null when the garment
  // isn't known or the line isn't made to fit.
  @Prop({ type: Object, default: null })
  measurement_check?: {
    garment: string;
    missing: string[];
    rough: string[];
    helpful_missing: string[];
  } | null;
}


/** ------------------ Vendor Shipment Sub-Schema ------------------ */
@Schema({ _id: true })
export class VendorShipment {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Business', required: true })
  business: Types.ObjectId;

  // Rate quote data (saved from checkout-preview)
  @Prop({ type: String })
  request_token?: string;

  @Prop({ type: String })
  service_code?: string;

  @Prop({ type: String })
  courier_id?: string;

  @Prop({ type: String })
  courier_name?: string;

  @Prop({ type: Number, default: 0 })
  shipping_fee: number;

  // Label/shipment data (populated after fulfillment)
  @Prop({ type: String })
  shipment_id?: string;

  @Prop({ type: String })
  tracking_number?: string;

  @Prop({ type: String })
  label_url?: string;

  // A public page where the customer can follow the parcel, when the courier
  // aggregator gives us one (label response or tracking webhook).
  @Prop({ type: String, default: null })
  tracking_url?: string | null;

  // The day (YYYY-MM-DD, Lagos) the courier is booked to collect from the
  // store, fixed at fulfilment by pickup-schedule.ts (next working day after
  // the cut-off).
  @Prop({ type: String, default: null })
  pickup_date?: string | null;

  // When the vendor and the ops team were told this parcel wasn't collected
  // (or the courier cancelled). Set once per booking; cleared on rebook.
  @Prop({ type: Date, default: null })
  pickup_alerted_at?: Date | null;

  // How many times the vendor booked a new courier for this part.
  @Prop({ type: Number, default: 0 })
  rebook_count?: number;

  // Every courier update for this parcel, oldest first, so the customer sees
  // a timeline rather than only the latest state. `status` is the courier's
  // own word (booked, picked_up, in_transit, out_for_delivery, delivered,
  // failed, cancelled); the shipment's `status` above stays the coarse one
  // that payouts and order completion read.
  @Prop({
    type: [
      {
        _id: false,
        status: { type: String, required: true },
        at: { type: Date, required: true },
        message: { type: String, default: null },
      },
    ],
    default: [],
  })
  tracking_events?: { status: string; at: Date; message?: string | null }[];

  @Prop({
    type: String,
    enum: Object.values(ShipmentStatus),
    default: ShipmentStatus.PENDING,
  })
  status: ShipmentStatus;

  @Prop({
    type: String,
    enum: Object.values(ShipmentType),
    default: ShipmentType.VENDOR_TO_CUSTOMER,
  })
  shipment_type: ShipmentType;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Business', default: null })
  destination_business?: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Product', default: null })
  fabric_product?: Types.ObjectId;

  @Prop({ type: Number, default: null })
  fabric_yards?: number;

  // Courier ETA for this shipment (captured from the rate at creation). Used by
  // the fabric card's ETA + the SLA warning (fabric ETA vs quote completion days).
  @Prop({ type: Number, default: null })
  eta_days?: number;

  @Prop({ type: Date, default: null })
  expected_delivery_at?: Date;

  @Prop({ type: Boolean, default: false })
  confirmed: boolean;

  @Prop({ type: Date })
  confirmed_at?: Date;

  @Prop({ type: Boolean, default: false })
  rejected: boolean;

  @Prop({ type: Date })
  rejected_at?: Date;

  @Prop({ type: String })
  rejection_reason?: string;

  // Set atomically the moment this shipment's auto-reject refund is issued, so a
  // second concurrent cron instance (or an overlapping run) cannot double-refund
  // the customer / double-reverse the vendor's earnings.
  @Prop({ type: Boolean, default: false })
  refunded: boolean;

  // When the vendor was warned that this shipment cancels itself soon if not
  // confirmed (OrderService.warnUnconfirmedShipments). Set once.
  @Prop({ type: Date, default: null })
  confirm_warning_sent_at?: Date | null;

  // The ship-by date the vendor was last reminded about, and the cancel date
  // they were last warned about (OrderService.warnBeforeShipDeadlines).
  // Stored as the date warned for, so a deadline that moves gets a new one.
  @Prop({ type: Date, default: null })
  ship_by_warning_for?: Date | null;

  // Days this vendor has to make and ship, as agreed (the quote's making
  // time, or the longest item window). Lets the clock restart from the day
  // fabric from another shop arrives (late-penalty.ts shipClock).
  @Prop({ type: Number, default: null })
  making_days?: number | null;

  @Prop({ type: Date, default: null })
  cancel_warning_for?: Date | null;

  @Prop({ type: Date })
  rate_fetched_at?: Date;

  @Prop({ type: Date })
  shipped_at?: Date;

  @Prop({ type: Date })
  delivered_at?: Date;

  // Late fulfillment penalty tracking
  @Prop({ type: Date, default: null })
  fulfillment_deadline?: Date;

  @Prop({ type: Boolean, default: false })
  late_penalty_applied: boolean;

  @Prop({ type: Number, default: 0 })
  late_penalty_amount: number;

  @Prop({ type: Number, default: 0 })
  late_penalty_days: number;

  // Bespoke production checklist for this vendor's shipment. Step keys are the
  // fixed 4 (fabric_cut/sewing/finishing/quality_check); labels/descriptions are
  // derived in code so we don't persist presentation. `ready_to_ship_at` records
  // the "mark ready to ship" action (distinct from fulfill, which makes the label).
  @Prop({
    type: [
      {
        key: { type: String },
        completed: { type: Boolean, default: false },
        completed_at: { type: Date, default: null },
      },
    ],
    default: [],
  })
  production_steps?: {
    key: string;
    completed: boolean;
    completed_at?: Date;
  }[];

  @Prop({ type: Date, default: null })
  ready_to_ship_at?: Date;
}

export const VendorShipmentSchema = SchemaFactory.createForClass(VendorShipment);

/** ------------------ Main Order Schema ------------------ */
@Schema({ timestamps: true })
export class Order {
  @Prop()
  reference: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  customer: Types.ObjectId;

  @Prop({ type: [OrderItem], required: true })
  items: OrderItem[];

  @Prop({ type: AddressSchema })
  address: Address;

  @Prop({ type: Number, required: true })
  subtotal: number;

  @Prop({ type: Number, default: 0 })
  shipping_fee: number;

  @Prop({ type: Number, required: true })
  total: number;

  @Prop({
    type: String,
    enum: Object.values(OrderStatus),
    default: 'pending',
  })
  status: OrderStatus;

  // 'reservation' = an organizer's fabric-reservation FEE order (platform
  // revenue, nothing to fulfil); 'reservation_claim' = a guest buying yards
  // from a reservation (the fabric vendor fulfils it like a fabric sale).
  @Prop({
    type: String,
    enum: ['standard', 'bespoke', 'reservation', 'reservation_claim'],
    default: 'standard',
  })
  type?: string;

  // Set when a PAID order's inventory deduction failed at finalisation (stock
  // moved between checkout and settlement). The order proceeds — the money is
  // already taken — and the vendor reconciles the stock counter manually.
  @Prop({ type: Boolean, default: false })
  inventory_deduction_failed?: boolean;

  // Claimed once when lines that sold out while the customer was paying are
  // refunded (OrderService.refundSoldOutItems), so the webhook and the
  // verify page cannot both refund them.
  @Prop({ type: Boolean, default: false })
  sold_out_refunded?: boolean;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'BespokeDesign', default: null })
  bespoke_design?: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'BespokeQuote', default: null })
  bespoke_quote?: Types.ObjectId;

  /** @deprecated Use shipments[].tracking_number instead */
  @Prop({ type: String })
  tracking_number?: string;

  /** @deprecated Use shipments[].courier_name instead */
  @Prop({ type: String })
  courier_name?: string;

  @Prop({ type: [VendorShipmentSchema], default: [] })
  shipments: VendorShipment[];
  @Prop({ type: Number, default: 0 })
  vendor_earnings?: number; // After commission removed

  @Prop({ type: Number, default: 0 })
  platform_commission?: number;

  // Atomically-claimed guard so BusinessEarnings are recorded exactly once per
  // order — recordBusinessEarnings is called from several places (payment
  // webhook, order creation, bespoke accept, backfill) that can race.
  @Prop({ type: Boolean, default: false })
  earnings_recorded?: boolean;

  @Prop({ type: Boolean, default: false })
  inventory_deducted?: boolean; // idempotency: guards double stock deduction on webhook retries

  // Claimed once by the cancelled-order reconciliation cron so a cancelled
  // order is swept exactly once (earnings reversed, stock restored, customer
  // refunded if the payment landed after the cancellation).
  @Prop({ type: Boolean, default: false })
  cancellation_reconciled?: boolean;

  // What a customer cancellation kept for the tailor(s), when it kept anything.
  @Prop({ type: Object, default: null })
  cancellation_fee?: {
    percent: number;
    total: number;
    refunded: number;
    lines: { item: string; business: string; amount: number }[];
  } | null;

  @Prop({ type: Date, default: null })
  payout_eligible_at?: Date; // completedAt + payout_delay_days

  @Prop({
    type: String,
    enum: ['pending', 'eligible', 'paid'],
    default: 'pending',
  })
  payout_status?: 'pending' | 'eligible' | 'paid'; // vendor PAYOUT (not customer payment)

  // Pre-ship checkpoint (bespoke): the tailor submits photos of the finished
  // piece and the CUSTOMER approves before it may ship. Approval (or a 72h
  // no-response window) gates ready-to-ship for bespoke orders.
  @Prop({ type: Object, default: null })
  preship?: {
    photos: string[];
    note?: string | null;
    status: 'pending_review' | 'approved' | 'changes_requested';
    submitted_at?: Date;
    reviewed_at?: Date | null;
    customer_note?: string | null;
    /** Change requests used; the price includes INCLUDED_CHANGE_ROUNDS (order-agreement.ts). */
    changes_requested_count?: number;
    /** Earlier rounds, oldest first: the photos shown and what was asked for. */
    history?: {
      photos: string[];
      note?: string | null;
      status: string;
      submitted_at: Date;
      reviewed_at?: Date | null;
      customer_note?: string | null;
    }[];
  } | null;

  // Post-delivery fit feedback (bespoke) — the platform's ground truth for
  // "did it actually fit?", aggregated onto the vendor's fit_stats.
  @Prop({ type: Object, default: null })
  fit_feedback?: {
    fit: 'perfect' | 'minor_issues' | 'poor';
    comment?: string | null;
    /** Where it was off (orders/fit-feedback.ts); empty when perfect. */
    issues?: { area: string; problem: string }[];
    /** The garment kind (garment-measurements.ts), when known. */
    garment?: string | null;
    created_at: Date;
  } | null;

  // When the customer was asked how it fit (orders/fit-prompt.cron.ts).
  // Set once, so the question is never repeated.
  @Prop({ type: Date, default: null })
  fit_prompt_sent_at?: Date | null;

  // Bespoke deposit + balance (see orders/bespoke-payment-plan.ts). While the
  // balance is unpaid, the tailor's item and the order total carry only what
  // was charged; quote_total holds the full price. null = paid in one go.
  @Prop({ type: Object, default: null })
  payment_plan?: PaymentPlan | null;

  // Bespoke: the order agreement both sides agreed to, frozen when the
  // deposit is paid (bespoke/order-agreement.ts). Customer, tailor and the
  // Qlozet team see the same record.
  @Prop({ type: Object, default: null })
  agreement?: Record<string, any> | null;

  // Customer-facing payment/refund state (denormalised from Transactions so the
  // order list can render Paid/Refunded without joining the transactions coll).
  @Prop({ type: String, enum: ['unpaid', 'paid'], default: 'unpaid' })
  payment_status?: 'unpaid' | 'paid';

  // When the payment landed. The vendor's time to confirm counts from here,
  // not from order creation (a slow card payment used to eat into it).
  // Orders from before this field fall back to createdAt.
  @Prop({ type: Date, default: null })
  paid_at?: Date | null;

  @Prop({
    type: String,
    enum: ['none', 'partial', 'refunded'],
    default: 'none',
  })
  refund_status?: 'none' | 'partial' | 'refunded';

  // When the customer's order token reward was paid (or claimed, for orders
  // rewarded at payment by older code). Set once; see OrderTokenRewardCron.
  @Prop({ type: Date, default: null })
  token_reward_granted_at?: Date | null;

  // When a bespoke order was settled for the AI design reward: paid, or found
  // not to qualify. Set once; see OrderTokenRewardCron.
  @Prop({ type: Date, default: null })
  design_reward_settled_at?: Date | null;

  // ── Multi-currency legs (plan Phase 1) ──
  // Presentment = what the customer saw/paid; settlement = what the vendor
  // earns (their business.default_currency); fx_rate is LOCKED at checkout
  // (mid-market + fx_markup_percent) and reused for refunds. Existing pre-field
  // orders read as all-NGN via the defaults. Amounts on the order itself remain
  // major units today (subtotal/total); *_minor fields land with the
  // minor-units migration.
  @Prop({ type: String, default: 'NGN' })
  presentment_currency?: string;

  @Prop({ type: String, default: 'NGN' })
  settlement_currency?: string;

  @Prop({ type: Number, default: 1 })
  fx_rate?: number; // presentment → settlement, incl. markup

  @Prop({ type: Number, default: 0 })
  fx_markup_percent?: number;

  @Prop({ type: Number, default: null })
  group_amount_usd?: number | null; // consolidation view (minor units)

  @Prop({ type: String, enum: ['paystack', 'flutterwave', 'stripe'], default: 'paystack' })
  processor?: 'paystack' | 'flutterwave' | 'stripe';

  @Prop({ type: String, enum: ['ng', 'us'], default: 'ng' })
  entity?: 'ng' | 'us'; // which settlement entity the money landed in

  // The card payment was split to the stores' subaccounts at checkout, so
  // refunds go back to the card (WalletsService.refundToCard), not the wallet.
  @Prop({ type: Boolean, default: false })
  split_paid?: boolean;

  @Prop({
    type: {
      body_type: { type: String },
      confidence: { type: String },
      measurements: { type: Object },
      unit: { type: String },
      fit_preferences: { type: [String], default: [] },
      set_name: { type: String, default: null },
      tailoring_meta: { type: Object, default: null },
      method: { type: String, default: null },
      measured_at: { type: Date, default: null },
      updated_by_customer_at: { type: Date, default: null },
      fit_notes: { type: [Object], default: [] },
    },
    default: null,
  })
  customer_body_profile?: {
    body_type: string;
    confidence: string;
    measurements: Record<string, number>;
    unit: string;
    fit_preferences: string[];
    /** Which measurement set was chosen at order time (e.g. "For Tolu"). */
    set_name?: string | null;
    tailoring_meta?: Record<string, { tier?: string; mae_cm?: number | null; method?: string }> | null;
    method?: string | null;
    measured_at?: Date | null;
    updated_by_customer_at?: Date | null;
    fit_notes?: Record<string, any>[];
  };

  /**
   * A tailor's questions about the measurements this order is made to, and
   * the customer's answers. An answer corrects the order's own copy.
   */
  @Prop({ type: [Object], default: [] })
  measurement_questions?: {
    _id: Types.ObjectId;
    business: Types.ObjectId;
    /** The made-to-order line asked about; null = the order's own copy (bespoke). */
    item_id: Types.ObjectId | null;
    body_parts: string[];
    message: string;
    status: 'open' | 'answered';
    asked_by: Types.ObjectId;
    asked_at: Date;
    answered_at?: Date | null;
    answer_message?: string | null;
    changes?: { body_part: string; from: number | null; to: number }[];
  }[];

  @Prop({ type: Boolean, default: false })
  customer_satisfied?: boolean;

  @Prop({ type: Date, default: null })
  customer_satisfied_at?: Date;
}
export const OrderSchema = SchemaFactory.createForClass(Order);
