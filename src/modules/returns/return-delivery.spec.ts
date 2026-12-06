import { Types } from 'mongoose';
import { ReturnsService } from './returns.service';
import { ReturnSchema, ReturnStatus } from './schemas/return.schema';
import { OrderSchema } from '../orders/schemas/orders.schema';
import { BusinessEarningSchema } from '../business/schemas/business-earnings.schema';
import { MemoryMongo, stubLogger } from '../../test-utils/memory-mongo';
import { parcelDeliveryFee, returnDeliveryRefund, sendBackCapFrom } from './return-delivery';

/**
 * Who pays delivery on a return. Changed mind or wrong size: the customer
 * pays to send it back and gets the item price. The store got it wrong:
 * the customer also gets the parcel's delivery and (up to the limit) what
 * they paid to send it back, and the store pays from its balance.
 */
describe('returnDeliveryRefund', () => {
  const base = { parcelFee: 2_500, parcelAlreadyRefunded: false, sentBackCost: 3_000, cap: 5_000 };

  it('gives nothing back for delivery when the customer changed their mind', () => {
    expect(returnDeliveryRefund({ ...base, reason: 'changed_mind' }).total).toBe(0);
    expect(returnDeliveryRefund({ ...base, reason: 'wrong_size' }).total).toBe(0);
  });

  it('refunds the parcel and the cost of sending it back when the store got it wrong', () => {
    expect(returnDeliveryRefund({ ...base, reason: 'damaged' })).toEqual({ parcel: 2_500, sent_back: 3_000, total: 5_500 });
  });

  it('caps the send-back cost and refunds the parcel only once', () => {
    expect(
      returnDeliveryRefund({ ...base, reason: 'wrong_item', sentBackCost: 9_000, parcelAlreadyRefunded: true }),
    ).toEqual({ parcel: 0, sent_back: 5_000, total: 5_000 });
  });

  it('reads the cap from settings, 5000 when unset', () => {
    expect(sendBackCapFrom({})).toBe(5_000);
    expect(sendBackCapFrom({ return_send_back_cap: 0 })).toBe(0);
    expect(sendBackCapFrom({ return_send_back_cap: 8_000 })).toBe(8_000);
  });

  it('counts only that store’s parcel, not fabric legs', () => {
    const a = new Types.ObjectId();
    const order = {
      shipments: [
        { business: a, shipping_fee: 2_500 },
        { business: a, shipping_fee: 1_000, shipment_type: 'fabric_transfer' },
        { business: new Types.ObjectId(), shipping_fee: 4_000 },
      ],
    };
    expect(parcelDeliveryFee(order, String(a))).toBe(2_500);
  });
});

describe('ReturnsService - delivery on returns', () => {
  const mongo = new MemoryMongo();
  let returnModel: any;
  let orderModel: any;
  let earningsModel: any;
  let service: any;
  let refundToCustomerWallet: jest.Mock;
  let reconcileBusinessWallet: jest.Mock;

  const customer = new Types.ObjectId();
  const vendor = new Types.ObjectId();
  const productA = new Types.ObjectId();
  const productB = new Types.ObjectId();

  beforeAll(async () => {
    await mongo.start();
    returnModel = mongo.model('Return', ReturnSchema);
    orderModel = mongo.model('Order', OrderSchema);
    earningsModel = mongo.model('BusinessEarning', BusinessEarningSchema);
  }, 120_000);
  afterAll(async () => {
    await mongo.stop();
  });

  beforeEach(async () => {
    await Promise.all([returnModel.deleteMany({}), orderModel.deleteMany({}), earningsModel.deleteMany({})]);
    refundToCustomerWallet = jest.fn().mockResolvedValue({ walletId: 'w' });
    reconcileBusinessWallet = jest.fn().mockResolvedValue({});
    service = Object.create(ReturnsService.prototype);
    Object.assign(service, {
      logger: stubLogger,
      returnModel,
      orderModel,
      businessEarningsModel: earningsModel,
      platformSettingsModel: { findOne: () => ({ lean: async () => ({ return_send_back_cap: 5_000 }) }) },
      productService: { restoreInventory: jest.fn().mockResolvedValue({}) },
      recEventModel: { insertMany: jest.fn().mockResolvedValue([]) },
      notificationsService: { create: jest.fn().mockResolvedValue({}) },
      vendorRecipients: { resolve: jest.fn().mockResolvedValue([]) },
      walletsService: { refundToCustomerWallet, reconcileBusinessWallet },
    });
  });

  const seed = async (reason: string, items = [productA]) => {
    const order = await orderModel.create({
      customer,
      reference: 'QLZ-DEL1',
      status: 'completed',
      payment_status: 'paid',
      items: [
        { product: productA, business: vendor, total_price: 10_000 },
        { product: productB, business: vendor, total_price: 6_000 },
      ],
      shipments: [{ business: vendor, status: 'delivered', delivered_at: new Date(), shipping_fee: 2_500 }],
      subtotal: 16_000,
      shipping_fee: 2_500,
      total: 18_500,
    });
    const ret = await returnModel.create({
      order: order._id,
      order_reference: order.reference,
      customer,
      business: vendor,
      items,
      reason,
      status: ReturnStatus.VENDOR_APPROVED,
    });
    return { order, ret };
  };

  it('a damaged item: customer gets items, parcel and capped send-back; the store pays the delivery', async () => {
    const { ret } = await seed('damaged');
    await service.markSent(ret._id.toString(), customer.toString(), {
      cost: 7_000,
      receipt_url: 'https://cdn.example/receipt.jpg',
      tracking_number: 'GIG123',
    });
    await service.markReceived(ret._id.toString(), vendor.toString());

    expect(refundToCustomerWallet.mock.calls[0][0].amount).toBe(10_000 + 2_500 + 5_000);
    const delivery = reconcileBusinessWallet.mock.calls.find((c) => c[2]?.metadata?.reason === 'return_delivery');
    expect(delivery[1]).toEqual({ balance: -7_500 });
    const saved = await returnModel.findById(ret._id).lean();
    expect(saved.delivery_refund).toEqual({ parcel: 2_500, sent_back: 5_000 });
    expect(saved.refund_amount).toBe(17_500);
    expect(saved.return_shipping_paid_by).toBe('vendor');
  });

  it('changed mind: items only, and the send-back cost is not kept', async () => {
    const { ret } = await seed('changed_mind');
    await service.markSent(ret._id.toString(), customer.toString(), { cost: 3_000, receipt_url: 'https://cdn.example/r.jpg' });
    await service.markReceived(ret._id.toString(), vendor.toString());

    expect(refundToCustomerWallet.mock.calls[0][0].amount).toBe(10_000);
    expect(reconcileBusinessWallet.mock.calls.some((c) => c[2]?.metadata?.reason === 'return_delivery')).toBe(false);
    const saved = await returnModel.findById(ret._id).lean();
    expect(saved.return_shipping_fee).toBe(0);
    expect(saved.return_shipping_paid_by).toBe('customer');
  });

  it('the parcel delivery is refunded once across two returns', async () => {
    const { order, ret } = await seed('wrong_item');
    await service.markReceived(ret._id.toString(), vendor.toString());
    const second = await returnModel.create({
      order: order._id,
      order_reference: order.reference,
      customer,
      business: vendor,
      items: [productB],
      reason: 'not_as_described',
      status: ReturnStatus.VENDOR_APPROVED,
    });
    await service.markReceived(second._id.toString(), vendor.toString());

    expect(refundToCustomerWallet.mock.calls[0][0].amount).toBe(10_000 + 2_500);
    expect(refundToCustomerWallet.mock.calls[1][0].amount).toBe(6_000);
  });

  it('asks for a receipt when a cost is given, and only after the store approves', async () => {
    const { ret } = await seed('damaged');
    await expect(service.markSent(ret._id.toString(), customer.toString(), { cost: 2_000 })).rejects.toThrow(/receipt/);

    await returnModel.updateOne({ _id: ret._id }, { status: ReturnStatus.REQUESTED });
    await expect(service.markSent(ret._id.toString(), customer.toString(), {})).rejects.toThrow(/approve/);
  });

  it('only the customer who asked can mark it sent', async () => {
    const { ret } = await seed('damaged');
    await expect(
      service.markSent(ret._id.toString(), new Types.ObjectId().toString(), {}),
    ).rejects.toThrow(/not found/);
  });
});
