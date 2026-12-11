import { Schema, Types } from 'mongoose';
import { OrderService } from './orders.service';
import { OrderSchema } from './schemas/orders.schema';
import { MemoryMongo } from '../../test-utils/memory-mongo';

/**
 * A customer's order list shows what they paid for. An order is written
 * before the card page opens, so an abandoned or declined checkout leaves an
 * unpaid order behind; it must not show up as a "Pending" order.
 */

jest.setTimeout(60_000);

describe('OrderService.findCustomerOrdersWithFilters: unpaid checkouts', () => {
  const mongo = new MemoryMongo();
  let Order: any;
  let service: OrderService;
  const customer = new Types.ObjectId();

  beforeAll(async () => {
    await mongo.start();
    Order = mongo.model('Order', OrderSchema);
    // The list populates these; empty is enough here.
    for (const name of ['Product', 'Business', 'User', 'BespokeDesign']) {
      mongo.model(name, new Schema({}, { strict: false }));
    }
    service = Object.create(OrderService.prototype) as OrderService;
    Object.assign(service, { orderModel: Order });
  });
  afterAll(() => mongo.stop());
  beforeEach(() => Order.collection.deleteMany({}));

  /** Written raw so a missing payment_status stays missing. */
  const order = (reference: string, fields: Record<string, unknown>) =>
    Order.collection.insertOne({ customer, reference, items: [], createdAt: new Date(), ...fields });

  it('leaves out unpaid checkouts, keeps paid and legacy orders', async () => {
    await order('ABANDONED', { status: 'pending', payment_status: 'unpaid' });
    await order('CANCELLED-UNPAID', { status: 'cancelled', payment_status: 'unpaid' });
    await order('PAID', { status: 'processing', payment_status: 'paid' });
    await order('PAID-STUCK', { status: 'pending', payment_status: 'paid' });
    await order('LEGACY', { status: 'completed' });
    await Order.collection.insertOne({
      customer: new Types.ObjectId(), reference: 'SOMEONE-ELSE', items: [], status: 'processing', payment_status: 'paid',
    });

    const res: any = await service.findCustomerOrdersWithFilters(customer, 1, 20);
    expect(res.data.map((o: any) => o.reference).sort()).toEqual(['LEGACY', 'PAID', 'PAID-STUCK']);
    expect(res.total_items).toBe(3);

    // The status filter narrows the same list: only the paid order that is stuck at pending.
    const pending: any = await service.findCustomerOrdersWithFilters(customer, 1, 20, 'pending');
    expect(pending.data.map((o: any) => o.reference)).toEqual(['PAID-STUCK']);
  });

  it('a lookup by reference still finds an unpaid order (the payment return page)', async () => {
    await order('ABANDONED', { status: 'pending', payment_status: 'unpaid' });
    const res: any = await service.findCustomerOrdersWithFilters(customer, 1, 10, undefined, 'ABANDONED');
    expect(res.data.map((o: any) => o.reference)).toEqual(['ABANDONED']);
  });
});
