jest.mock('@gradio/client', () => ({ Client: {}, handle_file: jest.fn() }));
import { ConflictException } from '@nestjs/common';
import { Types } from 'mongoose';
import { MemoryMongo } from '../../test-utils/memory-mongo';
import { JobStatusSchema, JobState } from '../../common/schemas/job-status.schema';
import { TokenService } from '../wallets/token.service';
import { TokenSchema, TokenTransactionSchema } from '../wallets/schema/token.schema';
import { JobStatusService } from './job-status.service';
import { OutfitQueueService } from './outfit-queue.service';
import { MeasurementController } from './measurement.controller';
import {
  EDIT_STILL_RUNNING_MESSAGE,
  GenerationGate,
  GateRedis,
  STALE_AFTER_MS,
  STILL_RUNNING_MESSAGE,
} from './generation-gate';

/**
 * Pressing Generate twice (double click, two tabs, two devices) makes and
 * charges ONE design: the second is refused before any charge while the first
 * is queued or running. Real Mongo for the job records and the token wallet.
 */

jest.setTimeout(60_000);

/** SET NX / DEL like Redis, in memory. */
class FakeRedis implements GateRedis {
  keys = new Set<string>();
  async set(key: string, _v: string, _px: 'PX', _ms: number, _nx: 'NX') {
    if (this.keys.has(key)) return null;
    this.keys.add(key);
    return 'OK' as const;
  }
  async del(key: string) {
    return this.keys.delete(key) ? 1 : 0;
  }
}

describe('one design generation at a time', () => {
  const mongo = new MemoryMongo();
  let Job: any;
  let Token: any;
  let TokenTx: any;
  let controller: MeasurementController;
  let queueAdd: jest.Mock;
  const CUSTOMER = new Types.ObjectId().toString();
  const PRICE = 20;
  const EDIT = 7;
  const BACK = 5;

  beforeAll(async () => {
    await mongo.start();
    Job = mongo.model('JobStatus', JobStatusSchema);
    Token = mongo.model('Token', TokenSchema);
    TokenTx = mongo.model('TokenTransaction', TokenTransactionSchema);
  });
  afterAll(() => mongo.stop());

  beforeEach(async () => {
    await Job.deleteMany({});
    await Token.deleteMany({});
    await TokenTx.deleteMany({});
    await Token.create({ customer: CUSTOMER, tokens: 100 });

    const settings = { outfit_generation_token_price: PRICE, edit_garment_token_price: EDIT, back_view_token_price: BACK };
    const tokens = Object.create(TokenService.prototype) as any;
    Object.assign(tokens, {
      tokenModel: Token,
      tokenTransactionModel: TokenTx,
      platformService: { getSettings: async () => settings },
    });
    const jobService = new JobStatusService(Job);
    queueAdd = jest.fn().mockResolvedValue(undefined);
    const outfitService = new OutfitQueueService({ add: queueAdd } as any, jobService);
    const gate = new GenerationGate(Job);
    gate.useRedis(new FakeRedis());

    controller = Object.create(MeasurementController.prototype) as any;
    Object.assign(controller, {
      outfitService,
      jobService,
      tokenService: tokens,
      platformService: { getSettings: async () => settings },
      userService: { findById: async () => ({ type: 'customer' }) },
      generationGate: gate,
    });
  });

  const generate = () =>
    controller.generateOutfit({ garmentType: 'female_dress' } as any, { user: { id: CUSTOMER } });
  const balance = async () => (await Token.findOne({ customer: CUSTOMER }).lean()).tokens;

  it('two presses at the same moment: one design, one charge', async () => {
    const results = await Promise.allSettled([generate(), generate()]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(ConflictException);
    expect(refused[0].reason.message).toBe(STILL_RUNNING_MESSAGE);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(await balance()).toBe(100 - PRICE);
  });

  it('a second press while the first is still being made is refused, uncharged', async () => {
    await generate();
    await expect(generate()).rejects.toThrow(STILL_RUNNING_MESSAGE);
    await Job.updateMany({}, { status: JobState.RUNNING });
    await expect(generate()).rejects.toThrow(ConflictException);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(await balance()).toBe(100 - PRICE);
  });

  it('once the design is done (or failed), the next one goes through', async () => {
    await generate();
    await Job.updateMany({}, { status: JobState.COMPLETED });
    await generate();
    await Job.updateMany({ status: JobState.QUEUED }, { status: JobState.FAILED });
    await generate();
    expect(queueAdd).toHaveBeenCalledTimes(3);
    expect(await balance()).toBe(100 - 3 * PRICE);
  });

  it('a job left queued by a stopped machine does not block forever', async () => {
    await Job.collection.insertOne({
      job_id: 'old',
      payload: { type: 'generateOutfit', customer: CUSTOMER },
      status: JobState.QUEUED,
      createdAt: new Date(Date.now() - STALE_AFTER_MS - 60_000),
    });
    await generate();
    expect(queueAdd).toHaveBeenCalledTimes(1);
  });

  it("another shopper's running design does not block this one", async () => {
    await Job.create({
      job_id: 'other',
      payload: { type: 'generateOutfit', customer: new Types.ObjectId().toString() },
      status: JobState.RUNNING,
    });
    await generate();
    expect(queueAdd).toHaveBeenCalledTimes(1);
  });

  it('charged but the queue failed: the tokens come back and the door reopens', async () => {
    queueAdd.mockRejectedValueOnce(new Error('redis down'));
    await expect(generate()).rejects.toThrow('redis down');
    expect(await balance()).toBe(100);
    await generate();
    expect(await balance()).toBe(100 - PRICE);
  });

  it('admins are not gated (they build several templates at once)', async () => {
    (controller as any).userService = { findById: async () => ({ type: 'platform' }) };
    await Promise.all([generate(), generate()]);
    await Promise.all([edit(), edit(), edit({ view: 'back' })]);
    expect(queueAdd).toHaveBeenCalledTimes(5);
  });

  // Refine, back view and the product page's customization all change a
  // picture through edit-garment-image.
  const edit = (extra: Record<string, unknown> = {}) =>
    controller.editGarmentImage(
      { base_image_url: 'https://x/a.png', style_notes: 'longer sleeves', ...extra } as any,
      { user: { id: CUSTOMER } },
    );

  it('two quick refines (or applies): one change, one charge', async () => {
    const results = await Promise.allSettled([edit(), edit()]);
    const refused = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(ConflictException);
    expect(refused[0].reason.message).toBe(EDIT_STILL_RUNNING_MESSAGE);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(await balance()).toBe(100 - EDIT);
  });

  it('a back view while a refine is still being made is refused, uncharged', async () => {
    await edit();
    await expect(edit({ view: 'back' })).rejects.toThrow(EDIT_STILL_RUNNING_MESSAGE);
    expect(await balance()).toBe(100 - EDIT);
    await Job.updateMany({}, { status: JobState.COMPLETED });
    await edit({ view: 'back' });
    expect(await balance()).toBe(100 - EDIT - BACK);
  });

  it('a change and a new design are gated separately', async () => {
    await generate();
    await edit();
    expect(queueAdd).toHaveBeenCalledTimes(2);
    await expect(generate()).rejects.toThrow(STILL_RUNNING_MESSAGE);
    await expect(edit()).rejects.toThrow(EDIT_STILL_RUNNING_MESSAGE);
  });

  it('an edit charged but never queued gives back exactly what it took', async () => {
    queueAdd.mockRejectedValueOnce(new Error('redis down'));
    await expect(edit({ view: 'back' })).rejects.toThrow('redis down');
    expect(await balance()).toBe(100);
    await edit({ view: 'back' });
    expect(await balance()).toBe(100 - BACK);
  });

  it('a body field named type cannot change which job runs', async () => {
    await edit({ type: 'runPrediction' });
    expect(queueAdd.mock.calls[0][1].type).toBe('editGarment');
    const rec = await Job.findOne({}).lean();
    expect(rec.payload.type).toBe('editGarment');
  });
});
