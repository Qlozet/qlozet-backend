import { User } from '../ums/schemas/user.schema';
import {
  signedUpKey,
  waitlistCsv,
  waitlistFilter,
  waitlistPaging,
  type WaitlistQuery,
  type WaitlistRow,
} from './waitlist-admin';
import { BOT_FILTER, botJoinReason, looksLikeBot } from './waitlist-bot';
import { codeFromName, isPaused, normaliseRef, summariseRefs, type RefPause } from './waitlist-ref';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ReferralLink, ReferralLinkDocument, ReferralLinkTarget } from './schema/referral-link.schema';
import { CreateReferralLinkDto, UpdateReferralLinkDto } from './dto/referral-link.dto';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Waitlist, WaitlistDocument, WaitlistType } from './schema/waitlist.schema';
import { CustomerWaitlistDto, VendorWaitlistDto } from './dto/waitlist.dto';

@Injectable()
export class WaitlistService {
  private readonly logger = new Logger(WaitlistService.name);

  constructor(
    @InjectModel(Waitlist.name) private waitlistModel: Model<WaitlistDocument>,
    @InjectModel(User.name) private userModel: Model<User>,
    @InjectModel(ReferralLink.name) private referralLinkModel: Model<ReferralLinkDocument>,
  ) {}

  // ── Admin console ──────────────────────────────────────────

  /** Mark each row signed_up when an account of the same type uses its email. */
  private async withSignedUp(rows: any[]): Promise<WaitlistRow[]> {
    if (!rows.length) return [];
    const emails = [...new Set(rows.map((r) => String(r.email).trim().toLowerCase()))];
    const users = await this.userModel
      .find({ email: { $in: emails }, type: { $in: ['customer', 'vendor'] } }, { email: 1, type: 1 })
      .lean<{ email: string; type: string }[]>();
    const have = new Set(users.map((u) => signedUpKey(u.email, u.type)));
    return rows.map((r) => ({
      type: r.type,
      fullName: r.fullName,
      email: r.email,
      phoneNumber: r.phoneNumber ?? null,
      businessName: r.businessName ?? null,
      businessType: r.businessType ?? null,
      createdAt: r.createdAt ?? null,
      ref: r.ref ?? null,
      signed_up: have.has(signedUpKey(r.email, r.type)),
      likely_bot: looksLikeBot(r),
    }));
  }

  async adminList(q: WaitlistQuery) {
    const filter = waitlistFilter(q);
    const { page, size, skip } = waitlistPaging(q);
    const weekAgo = new Date(Date.now() - 7 * 86_400_000);
    // Totals count people; likely bots are counted on their own.
    const people = { $nor: BOT_FILTER.$or };
    const [rows, matching, total, customers, vendors, thisWeek, bots] = await Promise.all([
      this.waitlistModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(size).lean(),
      this.waitlistModel.countDocuments(filter),
      this.waitlistModel.countDocuments(people),
      this.waitlistModel.countDocuments({ ...people, type: WaitlistType.CUSTOMER }),
      this.waitlistModel.countDocuments({ ...people, type: WaitlistType.VENDOR }),
      this.waitlistModel.countDocuments({ ...people, createdAt: { $gte: weekAgo } }),
      this.waitlistModel.countDocuments(BOT_FILTER),
    ]);
    return {
      data: await this.withSignedUp(rows),
      page,
      size,
      total_items: matching,
      has_next_page: skip + rows.length < matching,
      totals: { total, customers, vendors, this_week: thisWeek, likely_bots: bots },
    };
  }

  async adminExportCsv(q: WaitlistQuery): Promise<string> {
    const rows = await this.waitlistModel.find(waitlistFilter(q)).sort({ createdAt: -1 }).lean();
    return waitlistCsv(await this.withSignedUp(rows));
  }

  /** Sign-ups per referral link (waitlist-ref.ts), people and bots apart. */
  async adminRefs() {
    const [rows, accounts, links] = await Promise.all([
      this.waitlistModel
        .find({ ref: { $type: 'string' } }, { type: 1, email: 1, fullName: 1, ref: 1, createdAt: 1 })
        .lean(),
      this.userModel
        .find(
          { signup_ref: { $type: 'string' }, type: { $in: ['customer', 'vendor'] } },
          { signup_ref: 1, type: 1, createdAt: 1 },
        )
        .lean<{ signup_ref: string; type: string; createdAt?: Date }[]>(),
      this.referralLinkModel.find().lean(),
    ]);
    const byCode = new Map(links.map((l) => [l.code, l]));
    const pauses = new Map<string, RefPause[]>(links.map((l) => [l.code, l.pauses ?? []]));
    const counts = summariseRefs(
      await this.withSignedUp(rows),
      accounts.map((a) => ({ ref: a.signup_ref, type: a.type, createdAt: a.createdAt })),
      pauses,
      links.map((l) => l.code),
    );
    return { data: counts.map((c) => this.linkRow(c, byCode.get(c.ref))) };
  }

  /** A row of the Referral links table: counts plus the saved link, if any. */
  private linkRow<T extends { ref: string }>(counts: T, link?: any) {
    return {
      ...counts,
      saved: !!link,
      name: link?.name ?? null,
      target: link?.target ?? ReferralLinkTarget.CUSTOMER,
      note: link?.note ?? '',
      paused: isPaused(link?.pauses),
      created_by_name: link?.created_by_name || null,
      created_at: link?.createdAt ?? null,
    };
  }

  /** Save an influencer's link. The code must be free; it is made from the name when left out. */
  async adminCreateLink(dto: CreateReferralLinkDto, staffId?: string) {
    const name = String(dto.name ?? '').trim();
    if (!name) throw new BadRequestException('Enter who the link is for.');
    const code = dto.code?.trim() ? normaliseRef(dto.code) : codeFromName(name);
    if (!code) {
      throw new BadRequestException(
        'The code needs 2 to 40 letters or numbers (dashes and underscores are fine), starting with a letter or number.',
      );
    }
    const taken = await this.referralLinkModel.findOne({ code }).lean();
    if (taken) {
      throw new ConflictException(`The code "${code}" is already the link for ${taken.name}. Pick another.`);
    }
    const staff = staffId
      ? await this.userModel.findById(staffId, { full_name: 1 }).lean<{ full_name?: string }>()
      : null;
    try {
      const link = await this.referralLinkModel.create({
        code,
        name,
        target: dto.target ?? ReferralLinkTarget.CUSTOMER,
        note: dto.note?.trim() ?? '',
        created_by: staffId,
        created_by_name: staff?.full_name ?? '',
      });
      return { data: link.toObject() };
    } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException(`The code "${code}" is already taken. Pick another.`);
      throw e;
    }
  }

  /** Rename, retarget, note, or pause / start again. Pausing keeps past counts. */
  async adminUpdateLink(rawCode: string, dto: UpdateReferralLinkDto) {
    const code = normaliseRef(rawCode);
    const link = code ? await this.referralLinkModel.findOne({ code }) : null;
    if (!link) throw new NotFoundException('That link is not saved.');
    if (dto.name !== undefined) link.name = dto.name.trim();
    if (dto.target !== undefined) link.target = dto.target;
    if (dto.note !== undefined) link.note = dto.note.trim();
    if (dto.paused !== undefined && dto.paused !== isPaused(link.pauses)) {
      const now = new Date();
      if (dto.paused) {
        link.pauses.push({ from: now, to: null });
      } else {
        const open = link.pauses.find((p) => p.to == null);
        if (open) open.to = now;
      }
      link.markModified('pauses');
    }
    await link.save();
    return { data: link.toObject() };
  }

  /** Delete every likely-bot entry (waitlist-bot.ts). People are never touched. */
  async adminDeleteBots(): Promise<{ deleted: number }> {
    const res = await this.waitlistModel.deleteMany(BOT_FILTER);
    this.logger.log(`Deleted ${res.deletedCount} likely-bot waitlist entries`);
    return { deleted: res.deletedCount ?? 0 };
  }

  /** A bot gets the same success reply, so it cannot tell it was dropped. */
  private droppedBot(dto: { fullName?: string; website?: string; form_ms?: number }, email: string, type: string): boolean {
    const reason = botJoinReason({ ...dto, email });
    if (reason) this.logger.warn(`Dropped ${type} waitlist bot (${reason}): ${email}`);
    return !!reason;
  }

  async joinCustomerWaitlist(dto: CustomerWaitlistDto) {
    try {
      if (this.droppedBot(dto, dto.email, 'customer')) {
        return { message: 'Successfully joined the customer waitlist!' };
      }
      const existing = await this.waitlistModel.findOne({ email: dto.email });
      if (existing) {
        // Return success even if they already joined to avoid leaking emails
        return { message: 'Successfully joined the customer waitlist!' };
      }

      await this.waitlistModel.create({
        type: WaitlistType.CUSTOMER,
        fullName: dto.fullName,
        email: dto.email,
        ref: normaliseRef(dto.ref) ?? undefined,
      });

      return { message: 'Successfully joined the customer waitlist!' };
    } catch (error) {
      this.logger.error(`Error joining customer waitlist: ${error.message}`);
      throw error;
    }
  }

  async joinVendorWaitlist(dto: VendorWaitlistDto) {
    try {
      if (this.droppedBot(dto, dto.businessEmail, 'vendor')) {
        return { message: 'Successfully joined the vendor waitlist!' };
      }
      const existing = await this.waitlistModel.findOne({ email: dto.businessEmail });
      if (existing) {
        return { message: 'Successfully joined the vendor waitlist!' };
      }

      await this.waitlistModel.create({
        type: WaitlistType.VENDOR,
        fullName: dto.fullName,
        email: dto.businessEmail, // mapping businessEmail to the schema's email field
        businessName: dto.businessName,
        phoneNumber: dto.phoneNumber,
        businessType: dto.businessType,
        ref: normaliseRef(dto.ref) ?? undefined,
      });

      return { message: 'Successfully joined the vendor waitlist!' };
    } catch (error) {
      this.logger.error(`Error joining vendor waitlist: ${error.message}`);
      throw error;
    }
  }
}
