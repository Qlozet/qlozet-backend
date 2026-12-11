import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MemoryMongo } from '../../test-utils/memory-mongo';
import { UpdateUserDto } from './dto/users.dto';
import { UserSchema } from './schemas/user.schema';

/**
 * A shopper's chosen display currency is saved on the account so the web and
 * the app agree. Display only: nothing charges in it.
 */

jest.setTimeout(60_000);

const errorsFor = async (body: Record<string, unknown>) =>
  (await validate(plainToInstance(UpdateUserDto, body))).map((e) => e.property);

describe('display_currency', () => {
  it('accepts NGN, USD, or null to clear the choice', async () => {
    expect(await errorsFor({ display_currency: 'USD' })).toEqual([]);
    expect(await errorsFor({ display_currency: 'NGN' })).toEqual([]);
    expect(await errorsFor({ display_currency: null })).toEqual([]);
  });

  it('refuses a currency the shop cannot show', async () => {
    expect(await errorsFor({ display_currency: 'GBP' })).toEqual(['display_currency']);
  });

  describe('on the account', () => {
    const mongo = new MemoryMongo();
    let User: any;
    beforeAll(async () => {
      await mongo.start();
      User = mongo.model('User', UserSchema);
    });
    afterAll(() => mongo.stop());

    it('starts unset, saves a choice and clears it', async () => {
      const user = await User.create({ email: 'a@b.co', full_name: 'A', type: 'customer' });
      expect(user.toJSON().display_currency).toBeNull();

      await User.updateOne({ _id: user._id }, { $set: { display_currency: 'USD' } });
      expect((await User.findById(user._id).lean()).display_currency).toBe('USD');

      await User.updateOne({ _id: user._id }, { $set: { display_currency: null } });
      expect((await User.findById(user._id).lean()).display_currency).toBeNull();
    });
  });
});
