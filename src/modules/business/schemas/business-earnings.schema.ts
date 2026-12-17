import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types, Schema as MongooseSchema } from 'mongoose';

export type BusinessEarningDocument = BusinessEarning & Document;

@Schema({ timestamps: true })
export class BusinessEarning extends Document {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Business', required: true })
  business: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Order', required: true })
  order: Types.ObjectId;

  // The specific order item this earning is for. Enables reversing a single
  // item's earning on per-item vendor rejection. Null for older records.
  @Prop({ type: MongooseSchema.Types.ObjectId, default: null })
  item?: Types.ObjectId;

  @Prop({ type: Number, required: true })
  amount: number; // gross amount for this business

  @Prop({ type: Number, default: 0 })
  commission: number; // your platform cut

  @Prop({ type: Number, required: true })
  net_amount: number; // amount to release to vendor

  // Currency this earning is denominated in — the vendor's settlement currency
  // (business.default_currency). Pre-field records read as NGN via the default.
  @Prop({ type: String, default: 'NGN' })
  currency?: string;

  @Prop({ default: false })
  released: boolean;

  @Prop({ type: Date, default: null })
  release_date: Date; // When it becomes withdrawable: payment + SETTLEMENT_DAYS (business/settlement.ts)

  @Prop({ default: null })
  released_at: Date;

  // 'balance': the second half of a bespoke deposit order, paid at the
  // finished-piece photos.
  // 'cancellation_fee': the share of a custom item the tailor keeps when the
  // customer cancels after confirming. Never reversed by a cancellation.
  @Prop({
    type: String,
    enum: ['upfront', 'completion', 'balance', 'cancellation_fee'],
    default: 'completion',
  })
  milestone: string;

  // How the store got this money. 'split': the payment sent it straight to
  // the store's bank (docs/split-payments-plan.md), so it is released at once
  // and never sat in the wallet. 'wallet': Qlozet received it and the store
  // is paid from its wallet (the old way, and any part a split couldn't carry).
  @Prop({ type: String, enum: ['wallet', 'split'], default: 'wallet' })
  settlement?: string;
}

export const BusinessEarningSchema =
  SchemaFactory.createForClass(BusinessEarning);
