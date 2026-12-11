import { Controller, Get, INestApplication, Module, UseInterceptors } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { ListingPriceInterceptor, ListingPriceModule } from './listing-price.service';

/**
 * The interceptor as the app uses it: a route in another module, decorated,
 * with ListingPriceModule global. Proves it resolves and the price reaches
 * the JSON the shop receives.
 */

jest.setTimeout(60_000);

const PRODUCT = new Types.ObjectId();

@Controller('cards')
class CardsController {
  @UseInterceptors(ListingPriceInterceptor)
  @Get()
  list() {
    return { rows: [{ _id: PRODUCT, kind: 'clothing', base_price: 9000 }] };
  }
}

@Module({ controllers: [CardsController] })
class CardsModule {}

describe('ListingPriceInterceptor on a route', () => {
  let mongo: MongoMemoryServer;
  let app: INestApplication;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    const conn = await mongoose.createConnection(mongo.getUri()).asPromise();
    await conn.collection('products').insertOne({
      _id: PRODUCT,
      kind: 'clothing',
      base_price: 9000,
      clothing: {
        type: 'ready_to_wear',
        color_variants: [{ _id: new Types.ObjectId(), name: 'Blue', variants: [{ _id: new Types.ObjectId(), size: 'L', price: 750 }] }],
      },
    });
    await conn.close();

    const moduleRef = await Test.createTestingModule({
      imports: [MongooseModule.forRoot(mongo.getUri()), ListingPriceModule, CardsModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await mongo?.stop();
  });

  it('adds the opening price to the JSON the shop receives', async () => {
    const res = await request(app.getHttpServer()).get('/cards').expect(200);
    expect(res.body.rows[0]).toMatchObject({
      _id: String(PRODUCT),
      listing_price: 9750,
      listing_price_before_discount: 9750,
    });
  });
});
