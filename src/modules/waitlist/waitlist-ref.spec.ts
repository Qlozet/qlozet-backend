import { codeFromName, isPaused, joinedWhilePaused, normaliseRef, summariseRefs } from './waitlist-ref';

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
      while_paused: 0,
    });
  });

  it('counts accounts made through a link, even with nobody on the waitlist from it', () => {
    const out = summariseRefs(
      [{ ref: 'tolu', type: 'customer', signed_up: false }],
      [
        { ref: 'ada', type: 'vendor' },
        { ref: 'ada', type: 'vendor' },
        { ref: 'ada', type: 'vendor' },
        { ref: 'ada', type: 'customer' },
        { ref: 'ada', type: 'customer' },
        { ref: 'tolu', type: 'customer' },
      ],
    );
    expect(out.map((r) => r.ref)).toEqual(['ada', 'tolu']);
    expect(out[0]).toMatchObject({ people: 0, shopper_accounts: 2, store_accounts: 3 });
    expect(out[1]).toMatchObject({ people: 1, shopper_accounts: 1, store_accounts: 0 });
  });

  it('lists saved links with nothing counted yet', () => {
    const out = summariseRefs([], [], new Map(), ['new-one']);
    expect(out).toEqual([expect.objectContaining({ ref: 'new-one', people: 0, store_accounts: 0 })]);
  });

  it('does not count joins while a link is paused, and keeps what came before', () => {
    const pauses = new Map([
      ['amaka', [{ from: '2026-12-05T00:00:00Z', to: '2026-12-10T00:00:00Z' }, { from: '2026-12-20T00:00:00Z', to: null }]],
    ]);
    const out = summariseRefs(
      [
        { ref: 'amaka', type: 'customer', signed_up: false, createdAt: '2026-12-01T00:00:00Z' }, // before
        { ref: 'amaka', type: 'customer', signed_up: false, createdAt: '2026-12-06T00:00:00Z' }, // paused
        { ref: 'amaka', type: 'customer', signed_up: false, createdAt: '2026-12-12T00:00:00Z' }, // running again
        { ref: 'amaka', type: 'customer', signed_up: false, createdAt: '2026-12-21T00:00:00Z' }, // paused now
      ],
      [{ ref: 'amaka', type: 'vendor', createdAt: '2026-12-22T00:00:00Z' }],
      pauses,
    );
    expect(out[0]).toMatchObject({ people: 2, store_accounts: 0, while_paused: 3, last_joined: '2026-12-12T00:00:00Z' });
  });

  it('knows when a link is paused right now', () => {
    expect(isPaused([])).toBe(false);
    expect(isPaused([{ from: '2026-12-01', to: '2026-12-02' }])).toBe(false);
    expect(isPaused([{ from: '2026-12-01', to: null }])).toBe(true);
    expect(joinedWhilePaused([{ from: '2026-12-01', to: null }], null)).toBe(false);
  });

  it('makes a code from a name', () => {
    expect(codeFromName('Amaka Okafor!')).toBe('amaka-okafor');
    expect(codeFromName(' @style.by.tolu ')).toBe('stylebytolu');
    expect(codeFromName('!')).toBeNull();
  });
});
