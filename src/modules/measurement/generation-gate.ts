import { ConflictException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  JobStatus,
  JobStatusDocument,
  JobState,
} from '../../common/schemas/job-status.schema';
import { sharedRedis } from '../../common/redis/shared-redis';

/** The job record type a design generation is saved under. */
export const OUTFIT_JOB_TYPE = 'generateOutfit';
/** ...and a change to a picture: refine, back view, product customization. */
export const EDIT_JOB_TYPE = 'editGarment';

export type GatedJob = typeof OUTFIT_JOB_TYPE | typeof EDIT_JOB_TYPE;

/** A job older than this is treated as dead (its machine stopped), not running. */
export const STALE_AFTER_MS = 10 * 60 * 1000;

/** How long the request itself holds the door while it charges and queues. */
const REQUEST_LOCK_MS = 30 * 1000;

export const STILL_RUNNING_MESSAGE =
  "Your last design is still being made. It'll be ready in a moment.";
export const EDIT_STILL_RUNNING_MESSAGE =
  "Your last change is still being made. It'll be ready in a moment.";

const MESSAGE: Record<GatedJob, string> = {
  [OUTFIT_JOB_TYPE]: STILL_RUNNING_MESSAGE,
  [EDIT_JOB_TYPE]: EDIT_STILL_RUNNING_MESSAGE,
};

/** The parts of a Redis client the gate uses. */
export interface GateRedis {
  set(key: string, value: string, px: 'PX', ms: number, nx: 'NX'): Promise<'OK' | null>;
  del(key: string): Promise<number>;
}

/**
 * One design generation, and one picture change, at a time per shopper (or
 * store). Each kind is gated on its own: a refine while a new design is
 * drawing is allowed, a second refine is not.
 *
 * A double click, two tabs or two devices would otherwise each be charged and
 * each make an image. Two checks, because either alone has a gap:
 *  - a short Redis lock held while the request charges and queues, so two
 *    requests arriving together can't both get through;
 *  - a queued or running job in job_status, so a second request while the
 *    first is being drawn is refused too.
 * Refused before any charge. Generating again once one has finished is fine.
 */
@Injectable()
export class GenerationGate {
  private redisOverride?: GateRedis;

  constructor(
    @InjectModel(JobStatus.name) private readonly jobModel: Model<JobStatusDocument>,
  ) {}

  /** Tests pass a fake; the app uses the shared connection. */
  useRedis(redis: GateRedis) {
    this.redisOverride = redis;
  }

  private redis(): GateRedis {
    return this.redisOverride ?? (sharedRedis() as unknown as GateRedis);
  }

  /**
   * Runs `work` (charge + queue) only if no job of this kind is running for
   * this shopper; throws 409 with that kind's message otherwise.
   */
  async run<T>(
    kind: GatedJob,
    who: { business?: string; customer?: string },
    work: () => Promise<T>,
  ): Promise<T> {
    const key = `ai-gate:${kind}:${who.business ?? '-'}:${who.customer ?? '-'}`;
    const redis = this.redis();
    const got = await redis.set(key, '1', 'PX', REQUEST_LOCK_MS, 'NX');
    if (got !== 'OK') throw new ConflictException(MESSAGE[kind]);
    try {
      if (await this.hasRunningJob(kind, who)) {
        throw new ConflictException(MESSAGE[kind]);
      }
      return await work();
    } finally {
      // The job record now guards; free the door either way.
      await redis.del(key).catch(() => 0);
    }
  }

  async hasRunningJob(
    kind: GatedJob,
    who: { business?: string; customer?: string },
  ): Promise<boolean> {
    if (!who.business && !who.customer) return false;
    const filter: Record<string, unknown> = {
      'payload.type': kind,
      status: { $in: [JobState.QUEUED, JobState.RUNNING] },
      createdAt: { $gte: new Date(Date.now() - STALE_AFTER_MS) },
    };
    if (who.business) filter['payload.business'] = who.business;
    if (who.customer) filter['payload.customer'] = who.customer;
    return !!(await this.jobModel.exists(filter));
  }
}
