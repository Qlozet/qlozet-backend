import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { MemoryMongo } from '../../test-utils/memory-mongo';
import { TokenService } from '../wallets/token.service';
import { TokenSchema, TokenTransactionSchema } from '../wallets/schema/token.schema';
import { StyleLibraryService } from '../style-library/style-library.service';
import { ProductsController } from './products.controller';

/**
 * A vendor drawing a custom style as a sketch pays from the STORE's token
 * wallet ({ business }), at the admin price style_sketch_token_price. The
 * charge comes before the (paid) image call and is given back if no image
 * comes out. Real Mongo, so a business-id/ObjectId mismatch would show.
 */

jest.setTimeout(60_000);

describe('vendor style sketch charges the store token wallet', () => {
  const mongo = new MemoryMongo();
  let Token: any;
  let TokenTx: any;
  let settings: any;
  let generate: jest.Mock;
  let controller: ProductsController;
  const BID = new Types.ObjectId().toString();

  beforeAll(async () => {
    await mongo.start();
    Token = mongo.model('Token', TokenSchema);
    TokenTx = mongo.model('TokenTransaction', TokenTransactionSchema);
  });
  afterAll(() => mongo.stop());

  beforeEach(async () => {
    await Token.deleteMany({});
    await TokenTx.deleteMany({});
    settings = { style_sketch_token_price: 12, edit_garment_token_price: 45 };
    generate = jest.fn().mockResolvedValue('https://img/sketch.png');

    const tokens = Object.create(TokenService.prototype) as any;
    Object.assign(tokens, {
      tokenModel: Token,
      tokenTransactionModel: TokenTx,
      platformService: { getSettings: async () => settings },
    });
    const styles = { generateStyleImage: generate };
    const moduleRef = {
      get: (cls: any) => (cls === TokenService ? tokens : cls === StyleLibraryService ? styles : null),
    };
    controller = Object.create(ProductsController.prototype) as any;
    Object.assign(controller, { moduleRef });
  });

  const draw = () =>
    controller.generateStyleImage(
      { name: 'Bishop Collar', category: 'collar' },
      { business: { id: BID } },
    );

  it('takes the admin-set price from the store wallet and records the spend', async () => {
    await Token.create({ business: new Types.ObjectId(BID), tokens: 100 });

    const res = await draw();

    const wallet = await Token.findOne({ business: new Types.ObjectId(BID) }).lean();
    expect(wallet.tokens).toBe(88);
    expect(wallet.lifetimeSpent).toBe(12);
    expect(res.data).toMatchObject({ tokens_deducted: 12, remaining_balance: 88 });
    expect(await TokenTx.countDocuments({ token: wallet._id, amount: 12 })).toBe(1);
  });

  it('refuses before paying for an image when the store cannot cover it', async () => {
    await Token.create({ business: new Types.ObjectId(BID), tokens: 5 });

    await expect(draw()).rejects.toBeInstanceOf(BadRequestException);
    expect(generate).not.toHaveBeenCalled();
    const wallet = await Token.findOne({ business: new Types.ObjectId(BID) }).lean();
    expect(wallet.tokens).toBe(5);
  });

  it('gives the tokens back when no image comes out', async () => {
    await Token.create({ business: new Types.ObjectId(BID), tokens: 100 });
    generate.mockResolvedValueOnce(undefined);

    await expect(draw()).rejects.toBeInstanceOf(BadRequestException);
    const wallet = await Token.findOne({ business: new Types.ObjectId(BID) }).lean();
    expect(wallet.tokens).toBe(100);
  });

  it('charges nothing when the admin sets the price to 0', async () => {
    settings.style_sketch_token_price = 0;
    await Token.create({ business: new Types.ObjectId(BID), tokens: 0 });

    const res = await draw();

    expect(res.data.tokens_deducted).toBe(0);
    const wallet = await Token.findOne({ business: new Types.ObjectId(BID) }).lean();
    expect(wallet.tokens).toBe(0);
  });

  it('falls back to 10 when the setting was never saved', async () => {
    delete settings.style_sketch_token_price;
    await Token.create({ business: new Types.ObjectId(BID), tokens: 100 });

    await draw();

    const wallet = await Token.findOne({ business: new Types.ObjectId(BID) }).lean();
    expect(wallet.tokens).toBe(90);
  });
});

describe('back view price lookup', () => {
  const tokens = (settings: any) => {
    const t = Object.create(TokenService.prototype) as any;
    t.platformService = { getSettings: async () => settings };
    return t as TokenService;
  };

  it('is the edit price until the admin sets one', async () => {
    expect(await tokens({ edit_garment_token_price: 45 }).priceFor('back_view')).toBe(45);
    expect(
      await tokens({ edit_garment_token_price: 45, back_view_token_price: null }).priceFor('back_view'),
    ).toBe(45);
  });

  it('uses the admin price, including 0', async () => {
    expect(
      await tokens({ edit_garment_token_price: 45, back_view_token_price: 15 }).priceFor('back_view'),
    ).toBe(15);
    expect(
      await tokens({ edit_garment_token_price: 45, back_view_token_price: 0 }).priceFor('back_view'),
    ).toBe(0);
  });
});
