import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AiUsage } from './ai-usage.schema';

export const DEFAULT_ASK_DAILY_LIMIT = 20;
export const DEFAULT_ASSISTANT_MONTHLY_LIMIT = 100;

/**
 * A visitor who isn't signed in is only known by their address, and Nigerian
 * mobile networks put many people behind one. They share this many accounts'
 * worth of questions.
 */
export const GUEST_LIMIT_MULTIPLIER = 5;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The day (2026-12-14) or month (2026-12) in Lagos, which is UTC+1 all year. */
export function lagosPeriod(per: 'day' | 'month', now: Date): string {
  const iso = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  return iso.slice(0, per === 'day' ? 10 : 7);
}

/** A limit as saved by the admin: 0 = no limit, missing = the default. */
const limitFrom = (saved: unknown, fallback: number): number => {
  const n = Number(saved ?? fallback);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

const questions = (n: number) => `${n} question${n === 1 ? '' : 's'}`;

/** One counted use. `giveBack` undoes it when the person got no answer. */
export interface AiUse {
  giveBack(): Promise<void>;
}

const UNCOUNTED: AiUse = { giveBack: async () => undefined };

/**
 * Limits on the AI features that are free to use but cost us money: the shop
 * stylist (per day) and the vendor assistant (per month). Both limits are
 * admin settings. Counted here, not from saved messages, so deleting a
 * conversation doesn't give the questions back.
 *
 * Refusals are 400, not 429: the web shop retries every 429 three times, which
 * would leave the shopper waiting on a limit that lasts until tomorrow.
 */
@Injectable()
export class AiUsageService {
  private readonly logger = new Logger(AiUsageService.name);

  constructor(
    @InjectModel(AiUsage.name) private readonly usage: Model<AiUsage>,
  ) {}

  /** One question to the shop stylist. Throws once today's are used up. */
  async useAsk(
    who: { user?: string; ip?: string },
    settings: any,
    now: Date = new Date(),
  ): Promise<AiUse> {
    const perAccount = limitFrom(
      settings?.ai_ask_daily_limit,
      DEFAULT_ASK_DAILY_LIMIT,
    );
    const limit = who.user ? perAccount : perAccount * GUEST_LIMIT_MULTIPLIER;
    const caller = who.user ? `user:${who.user}` : `ip:${who.ip || 'unknown'}`;
    return this.use(
      `ask:${caller}:${lagosPeriod('day', now)}`,
      limit,
      new Date(now.getTime() + 2 * DAY_MS),
      who.user
        ? `You've asked all ${questions(limit)} for today. You can ask again tomorrow.`
        : "That's all the questions for today. Sign in to keep asking, or come back tomorrow.",
    );
  }

  /** One question to the vendor assistant, shared by everyone at the store. */
  async useAssistant(
    business: string,
    settings: any,
    now: Date = new Date(),
  ): Promise<AiUse> {
    const limit = limitFrom(
      settings?.assistant_monthly_limit,
      DEFAULT_ASSISTANT_MONTHLY_LIMIT,
    );
    return this.use(
      `assistant:${business}:${lagosPeriod('month', now)}`,
      limit,
      new Date(now.getTime() + 40 * DAY_MS),
      `Your store has asked all ${questions(limit)} for this month. You can ask again from the 1st.`,
    );
  }

  private async use(
    id: string,
    limit: number,
    expires_at: Date,
    message: string,
  ): Promise<AiUse> {
    if (limit <= 0) return UNCOUNTED;
    let allowed: boolean;
    try {
      allowed = await this.take(id, limit, expires_at);
    } catch (e: any) {
      // The count is a cost guard; a fault in it shouldn't stop an answer.
      this.logger.error(`Could not count AI use ${id}: ${e?.message}`);
      return UNCOUNTED;
    }
    if (!allowed) throw new BadRequestException(message);

    let given = false;
    return {
      giveBack: async () => {
        if (given) return;
        given = true;
        await this.usage
          .updateOne({ _id: id, count: { $gt: 0 } }, { $inc: { count: -1 } })
          .catch((e) =>
            this.logger.error(`Could not give back AI use ${id}: ${e?.message}`),
          );
      },
    };
  }

  /**
   * Adds one in a single write, only while under the limit, so questions sent
   * together can't pass it. At the limit the upsert tries to insert a second
   * row with the same id and fails as a duplicate. Two first questions at once
   * fail the same way, so a duplicate is tried once more against the saved row.
   */
  private async take(id: string, limit: number, expires_at: Date) {
    const under = { _id: id, count: { $lt: limit } };
    const add = { $inc: { count: 1 }, $setOnInsert: { expires_at } };
    try {
      await this.usage.updateOne(under, add, { upsert: true });
      return true;
    } catch (e: any) {
      if (e?.code !== 11000) throw e;
      const again = await this.usage.updateOne(under, { $inc: { count: 1 } });
      return again.modifiedCount === 1;
    }
  }
}
