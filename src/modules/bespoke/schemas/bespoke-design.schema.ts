import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types, Schema as MongooseSchema } from 'mongoose';
import { EXTRA_FABRIC_ROLES, type ExtraFabricRole } from '../quote-fabric';

export enum BespokeDesignStatus {
  DRAFT = 'draft',
  REQUESTING_QUOTES = 'requesting_quotes',
  QUOTED = 'quoted',
  ACCEPTED = 'accepted',
  IN_PRODUCTION = 'in_production',
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
}

export type BespokeDesignDocument = BespokeDesign & Document;

@Schema({ timestamps: true })
export class BespokeDesign {
  @Prop({ required: true, unique: true })
  reference: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  customer: Types.ObjectId;

  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ required: true })
  category: string;

  @Prop({ required: true, enum: ['men', 'women'] })
  gender: string;

  // ─── Images (Cloudinary URLs from existing generate-outfit endpoint) ───
  @Prop({ type: [String], default: [] })
  design_images: string[];

  @Prop({ type: [String], default: [] })
  reference_images: string[];

  // design_images[0] is the version the customer chose (the one tailors make).
  // A back view belongs to the front image it was made from.
  @Prop({
    type: [{ front: String, back: String, _id: false }],
    default: [],
  })
  back_views: { front: string; back: string }[];

  // When the AI tokens spent on this design were given back because it was
  // ordered. Once per design, however many times it is ordered.
  @Prop({ type: Date, default: null })
  tokens_returned_at?: Date | null;

  // false: tailors see only the chosen version (and its back), not the other
  // versions the customer kept.
  @Prop({ type: Boolean, default: true })
  show_other_versions: boolean;

  // ─── Fabric (from platform catalog) ───
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Product', default: null })
  fabric: Types.ObjectId;

  // Other fabrics the garment needs (a contrast panel, a lining), one per
  // role. fabric null = the tailor chooses and buys it. See quote-fabric.ts.
  @Prop({
    type: [
      {
        role: { type: String, enum: EXTRA_FABRIC_ROLES, required: true },
        fabric: { type: MongooseSchema.Types.ObjectId, ref: 'Product', default: null },
        // The colour wanted when the tailor chooses the fabric (fabric null).
        color: { type: String, default: null },
        _id: false,
      },
    ],
    default: [],
  })
  extra_fabrics: { role: ExtraFabricRole; fabric: Types.ObjectId | null; color?: string | null }[];

  // ─── Optional Details ───
  @Prop({ type: String, default: null })
  description: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  measurement: Types.ObjectId;

  // ─── State ───
  @Prop({
    type: String,
    enum: Object.values(BespokeDesignStatus),
    default: BespokeDesignStatus.DRAFT,
  })
  status: BespokeDesignStatus;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'BespokeQuote', default: null })
  accepted_quote: Types.ObjectId;
}

export const BespokeDesignSchema =
  SchemaFactory.createForClass(BespokeDesign);
