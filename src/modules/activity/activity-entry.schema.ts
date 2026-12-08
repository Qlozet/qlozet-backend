import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema, Types } from 'mongoose';

/**
 * The record an action was about. One of its fields is called `type`, so
 * Mongoose must read `$type` as the type key here, or it takes the field
 * for a type declaration and the app fails to start.
 */
const TargetSchema = new MongooseSchema(
  {
    type: { $type: String, default: null },
    id: { $type: String, default: null },
    name: { $type: String, default: null },
  },
  { _id: false, typeKey: '$type' },
);

/**
 * One change a staff member made in the admin console: who, what, to which
 * record, when. Written by ActivityInterceptor after the change succeeds.
 * Append only: no route edits or deletes these, for anyone.
 */
@Schema({
  timestamps: { createdAt: true, updatedAt: false },
  collection: 'admin_activity',
})
export class ActivityEntry extends Document {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  actor: Types.ObjectId;

  /** As they were at the time, so the log reads right after renames. */
  @Prop({ type: String, required: true })
  actor_name: string;

  @Prop({ type: String, default: null })
  actor_email: string | null;

  @Prop({ type: String, default: null })
  actor_role: string | null;

  /** Catalogue key: `<Controller>.<handler>` (activity-catalogue.ts). */
  @Prop({ type: String, required: true, index: true })
  action: string;

  /** What they did, e.g. "Approved store". */
  @Prop({ type: String, required: true })
  label: string;

  /** The console area it belongs to: the permission grid's resource. */
  @Prop({ type: String, required: true, index: true })
  area: string;

  @Prop({ type: TargetSchema, default: null })
  target: {
    type: string | null;
    id: string | null;
    name: string | null;
  } | null;

  /** A few chosen request fields (a reason, a new status) or the fields edited. */
  @Prop({ type: MongooseSchema.Types.Mixed, default: null })
  details: Record<string, unknown> | null;

  @Prop({ type: String, required: true })
  method: string;

  @Prop({ type: String, required: true })
  path: string;

  createdAt: Date;
}

export const ActivityEntrySchema = SchemaFactory.createForClass(ActivityEntry);
ActivityEntrySchema.index({ createdAt: -1 });
ActivityEntrySchema.index({ actor: 1, createdAt: -1 });
ActivityEntrySchema.index({ area: 1, createdAt: -1 });
ActivityEntrySchema.index({ 'target.id': 1, createdAt: -1 });
