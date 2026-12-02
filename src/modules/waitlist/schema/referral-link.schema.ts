import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type ReferralLinkDocument = HydratedDocument<ReferralLink>;

/** Which waitlist the link opens; the code counts on every page either way. */
export enum ReferralLinkTarget {
  CUSTOMER = 'customer',
  VENDOR = 'vendor',
}

@Schema({ _id: false })
export class ReferralPause {
  @Prop({ type: Date, required: true })
  from: Date;

  /** null while the link is still paused. */
  @Prop({ type: Date, default: null })
  to: Date | null;
}
const ReferralPauseSchema = SchemaFactory.createForClass(ReferralPause);

/**
 * An influencer link staff made in the admin console (waitlist-ref.ts). The
 * code is what people carry; sign-ups and accounts keep the code itself, so
 * a code used before it was saved still counts once it is.
 */
@Schema({ timestamps: true })
export class ReferralLink {
  @Prop({ required: true, unique: true })
  code: string;

  /** Who it is for: "Amaka Okafor (@amakastyles)". */
  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ required: true, enum: ReferralLinkTarget, default: ReferralLinkTarget.CUSTOMER })
  target: ReferralLinkTarget;

  @Prop({ trim: true, default: '' })
  note: string;

  /**
   * Paused stretches. Anything that joins while paused is not counted for
   * the link; what came before stays counted.
   */
  @Prop({ type: [ReferralPauseSchema], default: [] })
  pauses: ReferralPause[];

  @Prop({ type: Types.ObjectId, ref: 'User' })
  created_by?: Types.ObjectId;

  @Prop({ default: '' })
  created_by_name: string;
}

export const ReferralLinkSchema = SchemaFactory.createForClass(ReferralLink);
