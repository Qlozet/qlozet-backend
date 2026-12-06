import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types, Schema as MongooseSchema } from 'mongoose';

export type ReturnDocument = Return & Document;

export enum ReturnStatus {
  REQUESTED = 'requested',
  VENDOR_APPROVED = 'vendor_approved',
  VENDOR_REJECTED = 'vendor_rejected',
  RETURN_SHIPPED = 'return_shipped',
  RECEIVED = 'received',
  REFUND_PROCESSED = 'refund_processed',
  CLOSED = 'closed',
}

export enum ReturnReason {
  WRONG_SIZE = 'wrong_size',
  WRONG_ITEM = 'wrong_item',
  DAMAGED = 'damaged',
  NOT_AS_DESCRIBED = 'not_as_described',
  CHANGED_MIND = 'changed_mind',
  OTHER = 'other',
}

@Schema({ timestamps: true })
export class Return extends Document {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Order', required: true })
  order: Types.ObjectId;

  @Prop({ type: String, required: true })
  order_reference: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  customer: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Business', required: true })
  business: Types.ObjectId;

  @Prop({ type: [MongooseSchema.Types.ObjectId], ref: 'Product', required: true })
  items: Types.ObjectId[];

  @Prop({ type: String, enum: Object.values(ReturnReason), required: true })
  reason: ReturnReason;

  @Prop({ type: String })
  description?: string;

  @Prop({ type: [String], default: [] })
  evidence_urls: string[];

  @Prop({ type: String, enum: Object.values(ReturnStatus), default: ReturnStatus.REQUESTED })
  status: ReturnStatus;

  @Prop({ type: Number, default: 0 })
  refund_amount: number;

  @Prop({ type: String, default: null })
  return_tracking_number?: string;

  @Prop({ type: String, default: null })
  return_label_url?: string;

  @Prop({ type: String, default: null })
  return_shipment_id?: string;

  @Prop({ type: String, enum: ['customer', 'vendor', 'platform'], default: 'customer' })
  return_shipping_paid_by: string;

  @Prop({ type: Number, default: 0 })
  return_shipping_fee: number;

  @Prop({ type: String, default: null })
  vendor_rejection_reason?: string;

  // Approved by the platform because the vendor did not answer in time.
  @Prop({ type: Boolean, default: false })
  auto_approved?: boolean;

  @Prop({ type: Date, default: null })
  received_at?: Date;

  @Prop({ type: Date, default: null })
  refunded_at?: Date;

  // The customer says they have sent it back (PATCH /returns/:id/sent).
  // return_shipping_fee above is what they paid for that, with this receipt.
  @Prop({ type: Date, default: null })
  sent_back_at?: Date;

  @Prop({ type: String, default: null })
  return_receipt_url?: string;

  // Delivery refunded with this return when the store got it wrong
  // (return-delivery.ts): the parcel's original delivery and the capped
  // cost of sending it back. Paid by the store.
  @Prop({
    type: { parcel: { type: Number, default: 0 }, sent_back: { type: Number, default: 0 } },
    _id: false,
    default: () => ({ parcel: 0, sent_back: 0 }),
  })
  delivery_refund: { parcel: number; sent_back: number };
}

export const ReturnSchema = SchemaFactory.createForClass(Return);
