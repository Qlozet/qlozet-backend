import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

/**
 * How many times someone used a limited AI feature in one period. The id names
 * the feature, the person or store, and the period, so each period starts
 * fresh. Old rows delete themselves.
 */
@Schema({ collection: 'ai_usage', versionKey: false })
export class AiUsage {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({ type: Number, default: 0 })
  count: number;

  @Prop({ type: Date, required: true })
  expires_at: Date;
}

export const AiUsageSchema = SchemaFactory.createForClass(AiUsage);
AiUsageSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });
