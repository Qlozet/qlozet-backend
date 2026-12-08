import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema, Types } from 'mongoose';

/**
 * One save of the platform settings: who made it, when, and each setting it
 * changed with its old and new value (settings-diff.ts). Append only: there
 * is no route that edits or deletes these, for anyone.
 */
@Schema({ timestamps: { createdAt: true, updatedAt: false }, collection: 'settings_changes' })
export class SettingsChange extends Document {
  /** The staff member, or null for a change the system made. */
  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  admin: Types.ObjectId | null;

  /** Kept as it was at the time, so the history reads right after renames. */
  @Prop({ type: String, required: true })
  admin_name: string;

  @Prop({ type: String, default: null })
  admin_email: string | null;

  /** Where the change came from: the settings page, or the token price refresh. */
  @Prop({ type: String, enum: ['settings', 'token_price_refresh'], default: 'settings' })
  source: string;

  @Prop({
    type: [
      {
        _id: false,
        key: { type: String, required: true },
        from: { type: MongooseSchema.Types.Mixed, default: null },
        to: { type: MongooseSchema.Types.Mixed, default: null },
      },
    ],
    default: [],
  })
  changes: Array<{ key: string; from: unknown; to: unknown }>;

  createdAt: Date;
}

export const SettingsChangeSchema = SchemaFactory.createForClass(SettingsChange);
SettingsChangeSchema.index({ createdAt: -1 });
SettingsChangeSchema.index({ 'changes.key': 1, createdAt: -1 });
