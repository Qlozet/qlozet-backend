import { WebhookService } from './webhook.service';
import { PaymentService } from '../payment/payment.service';
import { SplitService } from '../payment/split.service';

/**
 * A signed Paystack webhook proves Paystack sent it, not that the customer
 * paid what we asked. The amount is checked before anything is given, and for
 * a split payment, whether Paystack really split it is saved before the
 * order is finalised (it decides how store earnings are recorded).
 */
describe('Paystack charge.success checks', () => {
  const quiet = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

  function setup(txExtra: any = {}) {
    const tx: any = {
      reference: 'QLZ-9',
      amount: 10_000,
      currency: 'NGN',
      status: 'pending',
      metadata: {},
      save: jest.fn(),
      ...txExtra,
    };
    const attachMetadata = jest.fn();
    const handleChargeSuccess = jest.fn(async () => false);
    const service: any = Object.create(WebhookService.prototype);
    Object.assign(service, {
      logger: quiet,
      transactionService: {
        findByReference: jest.fn(async () => tx),
        attachMetadata,
      },
      handleChargeSuccess,
    });
    return { service, tx, attachMetadata, handleChargeSuccess };
  }

  it('does not settle a payment for less than was asked', async () => {
    const { service, tx, handleChargeSuccess } = setup();
    await service.handlePaystackWebhook({
      event: 'charge.success',
      data: { reference: 'QLZ-9', amount: 10_000, currency: 'NGN' }, // ₦100, not ₦10,000
    });
    expect(handleChargeSuccess).not.toHaveBeenCalled();
    expect(tx.status).not.toBe('success');
    expect(tx.metadata.amount_mismatch).toEqual({
      paid_kobo: 10_000,
      currency: 'NGN',
    });
  });

  it('settles a full payment as before', async () => {
    const { service, handleChargeSuccess } = setup();
    await service.handlePaystackWebhook({
      event: 'charge.success',
      data: { reference: 'QLZ-9', amount: 1_000_000, currency: 'NGN' },
    });
    expect(handleChargeSuccess).toHaveBeenCalledTimes(1);
  });

  it('saves whether Paystack split the payment before finalising the order', async () => {
    const { service, attachMetadata, handleChargeSuccess } = setup({
      metadata: { split: { provider: 'paystack', applied: null } },
    });
    const order: string[] = [];
    attachMetadata.mockImplementation(async () => order.push('saved'));
    handleChargeSuccess.mockImplementation(async () => {
      order.push('finalised');
      return false;
    });
    await service.handlePaystackWebhook({
      event: 'charge.success',
      data: {
        reference: 'QLZ-9',
        amount: 1_000_000,
        currency: 'NGN',
        split: {
          id: 4,
          shares: {
            subaccounts: [{ subaccount_code: 'ACCT_A', amount: 900000 }],
          },
        },
      },
    });
    expect(attachMetadata).toHaveBeenCalledWith('QLZ-9', {
      'split.applied': true,
    });
    expect(order).toEqual(['saved', 'finalised']);
  });

  it('a payment Paystack did not split is marked so', async () => {
    const { service, attachMetadata } = setup({
      metadata: { split: { provider: 'paystack' } },
    });
    await service.handlePaystackWebhook({
      event: 'charge.success',
      data: { reference: 'QLZ-9', amount: 1_000_000, currency: 'NGN' },
    });
    expect(attachMetadata).toHaveBeenCalledWith('QLZ-9', {
      'split.applied': false,
    });
  });
});

describe('PaymentService.paidEnough', () => {
  it('needs the full amount in kobo, in the right currency', () => {
    const tx = { amount: 10_000.5, currency: 'NGN' };
    expect(
      PaymentService.paidEnough(tx, { amount: 1_000_050, currency: 'NGN' }),
    ).toBe(true);
    expect(
      PaymentService.paidEnough(tx, { amount: 1_000_049, currency: 'NGN' }),
    ).toBe(false);
    expect(
      PaymentService.paidEnough(tx, { amount: 1_000_050, currency: 'USD' }),
    ).toBe(false);
    expect(PaymentService.paidEnough(tx, { currency: 'NGN' })).toBe(false);
  });
});

describe('SplitService.paystackApplied', () => {
  it('reads the split Paystack reports back', () => {
    expect(
      SplitService.paystackApplied({
        split: { shares: { subaccounts: [{}] } },
      }),
    ).toBe(true);
    expect(SplitService.paystackApplied({ split: { id: 3 } })).toBe(true);
    expect(
      SplitService.paystackApplied({
        subaccount: { subaccount_code: 'ACCT_A' },
      }),
    ).toBe(true);
    expect(SplitService.paystackApplied({ split: {} })).toBe(false);
    expect(SplitService.paystackApplied({})).toBe(false);
  });
});
