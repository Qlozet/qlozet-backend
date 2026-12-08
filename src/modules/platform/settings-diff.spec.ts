import { actorName, diffSettings } from './settings-diff';

describe('diffSettings (settings history)', () => {
  it('records only the settings that moved, with old and new values', () => {
    expect(
      diffSettings(
        { commission_rate: 10, minimum_payout: 2000 },
        { commission_rate: 12, minimum_payout: 2000 },
        ['commission_rate', 'minimum_payout'],
      ),
    ).toEqual([{ key: 'commission_rate', from: 10, to: 12 }]);
  });

  it('names nested changes by path and skips bookkeeping fields', () => {
    expect(
      diffSettings(
        { token_price: { usd: { amount: 0.05, last_updated: 'a' }, ngn: { amount: 80 } } },
        { token_price: { usd: { amount: 0.06, last_updated: 'b' }, ngn: { amount: 80 } } },
        ['token_price'],
      ),
    ).toEqual([{ key: 'token_price.usd.amount', from: 0.05, to: 0.06 }]);
  });

  it('compares lists whole', () => {
    const before = [{ id: 'a', naira: 1000, tokens: 10 }];
    const after = [{ id: 'a', naira: 1500, tokens: 10 }];
    expect(diffSettings({ token_packs: before }, { token_packs: after }, ['token_packs'])).toEqual([
      { key: 'token_packs', from: before, to: after },
    ]);
  });

  it('treats a first-time value as a change from nothing', () => {
    expect(diffSettings({}, { listing_review_mode: 'live_first' }, ['listing_review_mode'])).toEqual([
      { key: 'listing_review_mode', from: null, to: 'live_first' },
    ]);
  });

  it('records nothing when a save sent unchanged values', () => {
    expect(diffSettings({ a: 1 }, { a: 1 }, ['a'])).toEqual([]);
  });
});

describe('actorName', () => {
  it('prefers the full name, then username, then email', () => {
    expect(actorName({ full_name: 'Ada Obi', email: 'a@x.com' })).toBe('Ada Obi');
    expect(actorName({ email: 'a@x.com' })).toBe('a@x.com');
    expect(actorName(undefined)).toBe('An admin');
  });
});
