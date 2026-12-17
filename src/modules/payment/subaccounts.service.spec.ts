import { of, throwError } from 'rxjs';
import { SubaccountService } from './subaccounts.service';

/**
 * Store subaccounts follow the payout bank: made once, moved when the bank
 * changes, made again when the key changes from test to live, and never left
 * pointing at an old bank when a provider fails.
 */
describe('SubaccountService.syncForBusiness', () => {
  const ID = '507f1f77bcf86cd799439011';
  let stored: any;
  let saved: Record<string, any>;
  let env: Record<string, string | undefined>;
  let flutterwave: any;
  let http: any;

  const make = () =>
    new SubaccountService(
      http,
      { get: (k: string) => env[k] } as any,
      flutterwave,
      { getSettings: async () => ({ platform_commission_percent: 10 }) } as any,
      {
        findById: () => ({ lean: async () => stored }),
        updateOne: async (_q: any, u: any) => {
          saved = u.$set;
        },
      } as any,
    );

  beforeEach(() => {
    saved = {};
    env = { FLW_SECRET_KEY: 'FLWSECK-live', PAYSTACK_SECRET_KEY: 'sk_live_x' };
    stored = {
      _id: ID,
      business_name: 'Himba',
      business_email: 'hello@himba.test',
      business_phone_number: '08030000000',
      payout_bank_name: 'Access Bank',
      payout_bank_code: '044',
      payout_account_number: '0123456789',
    };
    flutterwave = {
      isConfigured: () => !!env.FLW_SECRET_KEY,
      bankCodeFor: jest.fn(async (code: string) => code),
      createSubaccount: jest.fn(async () => ({
        id: 55,
        subaccountId: 'RS_NEW',
      })),
      deleteSubaccount: jest.fn(async () => undefined),
    };
    http = {
      post: jest.fn(() =>
        of({ data: { status: true, data: { subaccount_code: 'ACCT_new' } } }),
      ),
      put: jest.fn(() =>
        of({ data: { status: true, data: { subaccount_code: 'ACCT_old' } } }),
      ),
    };
  });

  it('sets a store up on both providers the first time', async () => {
    const status = await make().syncForBusiness(ID);
    expect(status).toEqual({
      split_ready: true,
      split_backup_ready: true,
      error: null,
    });
    expect(flutterwave.createSubaccount).toHaveBeenCalledWith(
      expect.objectContaining({
        bankCode: '044',
        accountNumber: '0123456789',
        businessMobile: '08030000000',
        defaultCommission: 0.1,
      }),
    );
    expect(http.post).toHaveBeenCalledWith(
      'https://api.paystack.co/subaccount',
      expect.objectContaining({
        settlement_bank: '044',
        account_number: '0123456789',
        percentage_charge: 10,
      }),
      expect.anything(),
    );
    expect(saved).toMatchObject({
      flutterwave_subaccount_id: 'RS_NEW',
      flutterwave_subaccount_ref: 55,
      flutterwave_subaccount_for: 'live:044:0123456789',
      paystack_subaccount_code: 'ACCT_new',
      paystack_subaccount_for: 'live:044:0123456789',
      split_ready: true,
      split_backup_ready: true,
      subaccount_error: null,
    });
  });

  it('leaves a store alone when its subaccounts already match', async () => {
    Object.assign(stored, {
      flutterwave_subaccount_id: 'RS_OLD',
      flutterwave_subaccount_ref: 7,
      flutterwave_subaccount_for: 'live:044:0123456789',
      paystack_subaccount_code: 'ACCT_old',
      paystack_subaccount_for: 'live:044:0123456789',
    });
    const status = await make().syncForBusiness(ID);
    expect(status.split_ready && status.split_backup_ready).toBe(true);
    expect(flutterwave.createSubaccount).not.toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled();
    expect(http.put).not.toHaveBeenCalled();
  });

  it('moves both to a new bank: new Flutterwave one, old one removed; Paystack updated', async () => {
    Object.assign(stored, {
      payout_bank_code: '058',
      flutterwave_subaccount_id: 'RS_OLD',
      flutterwave_subaccount_ref: 7,
      flutterwave_subaccount_for: 'live:044:0123456789',
      paystack_subaccount_code: 'ACCT_old',
      paystack_subaccount_for: 'live:044:0123456789',
    });
    const status = await make().syncForBusiness(ID);
    expect(status.split_ready).toBe(true);
    expect(flutterwave.deleteSubaccount).toHaveBeenCalledWith(7);
    expect(http.put).toHaveBeenCalledWith(
      'https://api.paystack.co/subaccount/ACCT_old',
      expect.objectContaining({ settlement_bank: '058' }),
      expect.anything(),
    );
    expect(saved.flutterwave_subaccount_for).toBe('live:058:0123456789');
    expect(saved.paystack_subaccount_for).toBe('live:058:0123456789');
  });

  it('never leaves a store "ready" on a subaccount for its old bank', async () => {
    Object.assign(stored, {
      payout_bank_code: '058',
      flutterwave_subaccount_id: 'RS_OLD',
      flutterwave_subaccount_ref: 7,
      flutterwave_subaccount_for: 'live:044:0123456789',
    });
    flutterwave.createSubaccount.mockRejectedValueOnce(
      new Error('Flutterwave is down'),
    );
    const status = await make().syncForBusiness(ID);
    expect(status.split_ready).toBe(false);
    expect(status.error).toMatch(/Flutterwave: Flutterwave is down/);
    expect(flutterwave.deleteSubaccount).not.toHaveBeenCalled();
  });

  it('makes a new Paystack subaccount when the key moves from test to live', async () => {
    Object.assign(stored, {
      paystack_subaccount_code: 'ACCT_testonly',
      paystack_subaccount_for: 'test:044:0123456789',
    });
    await make().syncForBusiness(ID);
    expect(http.put).not.toHaveBeenCalled();
    expect(http.post).toHaveBeenCalled();
    expect(saved.paystack_subaccount_code).toBe('ACCT_new');
  });

  it('a Paystack failure still lets the store sell through Flutterwave', async () => {
    http.post.mockReturnValueOnce(
      throwError(() => ({ response: { data: { message: 'Invalid key' } } })),
    );
    const status = await make().syncForBusiness(ID);
    expect(status).toEqual({
      split_ready: true,
      split_backup_ready: false,
      error: 'Paystack: Invalid key',
    });
  });

  it('says why when the store has no phone number for Flutterwave', async () => {
    stored.business_phone_number = undefined;
    const status = await make().syncForBusiness(ID);
    expect(status.split_ready).toBe(false);
    expect(status.error).toMatch(/no phone number/);
    expect(flutterwave.createSubaccount).not.toHaveBeenCalled();
  });

  it('does nothing for a store without a payout bank yet', async () => {
    stored.payout_account_number = null;
    const status = await make().syncForBusiness(ID);
    expect(status).toEqual({
      split_ready: false,
      split_backup_ready: false,
      error: 'No payout bank account linked yet',
    });
    expect(flutterwave.createSubaccount).not.toHaveBeenCalled();
  });
});
