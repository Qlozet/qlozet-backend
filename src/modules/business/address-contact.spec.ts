import { addressContact } from './business.service';

describe('addressContact (store address check contact)', () => {
  it("uses the store's own email and phone when set", () => {
    expect(
      addressContact(
        { business_email: 'shop@afra.ng', business_phone_number: '0801' },
        { email: 'owner@x.com', phone_number: '0902' },
      ),
    ).toEqual({ email: 'shop@afra.ng', phone: '0801' });
  });

  it("falls back to the owner's when a new store has none yet", () => {
    expect(addressContact({}, { email: 'owner@x.com', phone_number: '0902' })).toEqual({
      email: 'owner@x.com',
      phone: '0902',
    });
  });

  it('skips a malformed store email', () => {
    expect(addressContact({ business_email: 'not-an-email' }, { email: 'owner@x.com' }).email).toBe(
      'owner@x.com',
    );
  });
});
