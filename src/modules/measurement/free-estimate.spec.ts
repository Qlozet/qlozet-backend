jest.mock('@gradio/client', () => ({ Client: {}, handle_file: jest.fn() }));
import { Types } from 'mongoose';
import { MemoryMongo, stubLogger } from '../../test-utils/memory-mongo';
import { UserSchema } from '../ums/schemas/user.schema';
import { claimFreeEstimate, hasFreeEstimate, releaseFreeEstimate } from './free-estimate';
import { MeasurementService } from './measurement.service';

/**
 * The first quick estimate is free: it's offered at sign-up, when a new
 * shopper has no tokens. Once only, even with two estimates at once, and a
 * failed estimate gives it back.
 */

jest.setTimeout(60_000);

describe('free first estimate', () => {
  const mongo = new MemoryMongo();
  let Users: any;

  beforeAll(async () => {
    await mongo.start();
    Users = mongo.model('User', UserSchema);
  });
  afterAll(() => mongo.stop());

  const newShopper = async () => {
    const _id = new Types.ObjectId();
    await Users.collection.insertOne({ _id, email: `${_id}@x.test`, type: 'customer' });
    return String(_id);
  };

  it('is free once, even when two estimates start together', async () => {
    const id = await newShopper();
    expect(await hasFreeEstimate(Users, id)).toBe(true);
    const claims = await Promise.all([claimFreeEstimate(Users, id), claimFreeEstimate(Users, id)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await hasFreeEstimate(Users, id)).toBe(false);
    await releaseFreeEstimate(Users, id);
    expect(await hasFreeEstimate(Users, id)).toBe(true);
  });

  it('no id, no free estimate', async () => {
    expect(await claimFreeEstimate(Users, undefined)).toBe(false);
    expect(await hasFreeEstimate(Users, 'not-an-id')).toBe(false);
  });

  describe('runPrediction', () => {
    const build = (price: number, predict: () => Promise<any>) => {
      const spend = jest.fn().mockResolvedValue(undefined);
      const service = Object.create(MeasurementService.prototype) as MeasurementService;
      Object.assign(service, {
        logger: stubLogger,
        userModel: Users,
        platformService: { getSettings: async () => ({ run_prediction_token_price: price }) },
        tokenService: { balance: jest.fn().mockResolvedValue(0), spend },
        gradio: { getClient: async () => ({ predict }) },
        extractPrediction: async () => ({ cm: { chest: 96 } }),
        hbm: 'space',
      });
      return { service, spend };
    };

    it('the first estimate costs nothing; the second needs tokens', async () => {
      const id = await newShopper();
      const { service, spend } = build(45, async () => ({ data: [] }));
      expect(await service.estimateCost(id)).toEqual({ cost: 0, free_first: true });
      await expect(service.runPrediction({ customer: id, height_cm: 170, weight: 70 } as any)).resolves.toEqual({ cm: { chest: 96 } });
      expect(spend).not.toHaveBeenCalled();
      expect(await service.estimateCost(id)).toEqual({ cost: 45, free_first: false });
      await expect(service.runPrediction({ customer: id, height_cm: 170, weight: 70 } as any)).rejects.toThrow(/insufficient tokens/i);
    });

    it('a failed estimate gives the free one back', async () => {
      const id = await newShopper();
      const { service } = build(45, async () => {
        throw new Error('space down');
      });
      await expect(service.runPrediction({ customer: id, height_cm: 170, weight: 70 } as any)).rejects.toThrow();
      expect(await hasFreeEstimate(Users, id)).toBe(true);
    });

    it('at price 0 the flag is never used', async () => {
      const id = await newShopper();
      const { service } = build(0, async () => ({ data: [] }));
      await service.runPrediction({ customer: id, height_cm: 170, weight: 70 } as any);
      expect(await hasFreeEstimate(Users, id)).toBe(true);
      expect(await service.estimateCost(id)).toEqual({ cost: 0, free_first: false });
    });
  });
});
