import { normaliseRef, summariseRefs } from './waitlist-ref';

describe('waitlist referral links', () => {
  it('keeps plain codes, lower-cased, and drops anything else', () => {
    expect(normaliseRef(' Amaka ')).toBe('amaka');
    expect(normaliseRef('style_by-tolu2')).toBe('style_by-tolu2');
    expect(normaliseRef('a')).toBeNull();
    expect(normaliseRef('-amaka')).toBeNull();
    expect(normaliseRef('amaka okafor')).toBeNull();
    expect(normaliseRef('x'.repeat(41))).toBeNull();
    expect(normaliseRef({ $ne: null })).toBeNull();
    expect(normaliseRef(undefined)).toBeNull();
  });

  it('counts people, sign-ups and bots per link, most people first', () => {
    const out = summariseRefs([
      { ref: 'tolu', type: 'customer', signed_up: false, createdAt: '2026-12-01T09:00:00Z' },
      { ref: 'amaka', type: 'customer', signed_up: true, createdAt: '2026-12-01T10:00:00Z' },
      { ref: 'amaka', type: 'vendor', signed_up: false, createdAt: '2026-12-02T08:00:00Z' },
      { ref: 'amaka', type: 'customer', signed_up: false, likely_bot: true, createdAt: '2026-12-03T08:00:00Z' },
      { ref: null, type: 'customer', signed_up: false },
    ]);
    expect(out.map((r) => r.ref)).toEqual(['amaka', 'tolu']);
    expect(out[0]).toEqual({
      ref: 'amaka',
      people: 2,
      customers: 1,
      vendors: 1,
      signed_up: 1,
      likely_bots: 1,
      last_joined: '2026-12-02T08:00:00Z',
      shopper_accounts: 0,
      store_accounts: 0,
    });
  });

  it('counts accounts made through a link, even with nobody on the waitlist from it', () => {
    const out = summariseRefs(
      [{ ref: 'tolu', type: 'customer', signed_up: false }],
      [
        { ref: 'ada', type: 'vendor', count: 3 },
        { ref: 'ada', type: 'customer', count: 2 },
        { ref: 'tolu', type: 'customer', count: 1 },
      ],
    );
    expect(out.map((r) => r.ref)).toEqual(['ada', 'tolu']);
    expect(out[0]).toMatchObject({ people: 0, shopper_accounts: 2, store_accounts: 3 });
    expect(out[1]).toMatchObject({ people: 1, shopper_accounts: 1, store_accounts: 0 });
  });
});
