import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ActivityEntry } from './activity-entry.schema';
import type { ActivityDraft } from './build-activity';
import { Business } from '../business/schemas/business.schema';
import { Product } from '../products/schemas/product.schema';
import { User } from '../ums/schemas/user.schema';
import { Ticket } from '../ticket/schema/ticket.schema';

export interface ActivityActor {
  id: string;
  name: string;
  email: string | null;
  role: string | null;
}

export interface ActivityQuery {
  actor?: string;
  area?: string;
  /** Everything about one record (a store, a listing…). */
  target?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

@Injectable()
export class ActivityService {
  private readonly logger = new Logger(ActivityService.name);

  constructor(
    @InjectModel(ActivityEntry.name)
    private readonly model: Model<ActivityEntry>,
    @InjectModel(Business.name) private readonly businessModel: Model<Business>,
    @InjectModel(Product.name) private readonly productModel: Model<Product>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(Ticket.name) private readonly ticketModel: Model<Ticket>,
  ) {}

  /** The signed-in staff member, or null when the user isn't staff. */
  async staffActor(userId: string): Promise<ActivityActor | null> {
    if (!Types.ObjectId.isValid(userId)) return null;
    const user: any = await this.userModel
      .findById(userId)
      .select('type full_name username email role')
      .populate('role', 'name')
      .lean();
    if (!user || user.type !== 'platform') return null;
    return {
      id: String(user._id),
      name: (
        user.full_name ||
        user.username ||
        user.email ||
        'Staff member'
      ).trim(),
      email: user.email ?? null,
      role: user.role?.name ?? null,
    };
  }

  /**
   * The name of the record an action is about, read BEFORE the change runs:
   * a deleted store or customer would otherwise have no name to show.
   */
  async targetName(
    type: string | undefined,
    id: string | null | undefined,
  ): Promise<string | null> {
    if (!type || !id || !Types.ObjectId.isValid(id)) return null;
    try {
      switch (type) {
        case 'store': {
          const b: any = await this.businessModel
            .findById(id)
            .select('business_name')
            .lean();
          return b?.business_name ?? null;
        }
        case 'listing': {
          const p: any = await this.productModel.findById(id).lean();
          return (p && (p[p.kind]?.name || p.name)) ?? null;
        }
        case 'customer':
        case 'staff': {
          const u: any = await this.userModel
            .findById(id)
            .select('full_name username email')
            .lean();
          return u ? u.full_name || u.username || u.email || null : null;
        }
        case 'ticket': {
          const t: any = await this.ticketModel
            .findById(id)
            .select('issue_type')
            .lean();
          return t?.issue_type ?? null;
        }
        default:
          return null;
      }
    } catch {
      return null;
    }
  }

  /** Never throws: the change already happened and must not look failed. */
  async record(draft: ActivityDraft, actor: ActivityActor): Promise<void> {
    try {
      await this.model.create({
        ...draft,
        actor: actor.id,
        actor_name: actor.name,
        actor_email: actor.email,
        actor_role: actor.role,
      });
    } catch (err) {
      this.logger.error(
        `Could not record admin activity ${draft.action}: ${(err as Error).message}`,
      );
    }
  }

  async list(q: ActivityQuery) {
    const page = Math.max(1, Math.floor(q.page || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(q.limit || 30)));
    const filter: Record<string, unknown> = {};
    if (q.actor && Types.ObjectId.isValid(q.actor))
      filter.actor = new Types.ObjectId(q.actor);
    if (q.area) filter.area = q.area;
    if (q.target) filter['target.id'] = q.target;
    const range: Record<string, Date> = {};
    if (q.from && !isNaN(Date.parse(q.from))) range.$gte = new Date(q.from);
    if (q.to && !isNaN(Date.parse(q.to))) range.$lte = new Date(q.to);
    if (Object.keys(range).length) filter.createdAt = range;

    const [rows, total] = await Promise.all([
      this.model
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      this.model.countDocuments(filter),
    ]);
    return {
      items: rows.map((r: any) => ({
        id: String(r._id),
        at: r.createdAt,
        by: {
          id: String(r.actor),
          name: r.actor_name,
          email: r.actor_email,
          role: r.actor_role,
        },
        action: r.action,
        label: r.label,
        area: r.area,
        target: r.target,
        details: r.details,
      })),
      total,
      page,
      limit,
    };
  }

  /** Everyone who has an entry, for the "Person" filter. */
  async people() {
    const rows = await this.model.aggregate([
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: '$actor',
          name: { $first: '$actor_name' },
          email: { $first: '$actor_email' },
          last_at: { $first: '$createdAt' },
          count: { $sum: 1 },
        },
      },
      { $sort: { name: 1 } },
    ]);
    return rows.map((r) => ({
      id: String(r._id),
      name: r.name,
      email: r.email,
      last_at: r.last_at,
      count: r.count,
    }));
  }
}
