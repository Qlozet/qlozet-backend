import { storeIdsOf, storesFromPicks } from './ask-stores';

const store = (id: string, extra: Record<string, any> = {}) => ({
  _id: id,
  business_name: `Store ${id}`,
  slug: `store-${id}`,
  business_logo_url: `https://img/${id}.png`,
  status: 'approved',
  city: 'Lekki',
  state: 'Lagos',
  ...extra,
});
const product = (id: string, business: any) => ({ _id: id, business });

describe('storesFromPicks', () => {
  it('lists each store once, in the order its first pick ranks, with its pick count', () => {
    const a = store('a');
    const b = store('b');
    const stores = storesFromPicks([product('p1', b), product('p2', a), product('p3', b)]);
    expect(stores.map((s) => s.business_id)).toEqual(['b', 'a']);
    expect(stores[0]).toMatchObject({ picks: 2, product_ids: ['p1', 'p3'], slug: 'store-b' });
    expect(stores[1].picks).toBe(1);
  });

  it('marks verified stores and carries made-to-measure and the area', () => {
    const [s] = storesFromPicks([product('p1', store('a', { status: 'verified', accepts_bespoke: true }))]);
    expect(s).toMatchObject({ verified: true, accepts_bespoke: true, city: 'Lekki', state: 'Lagos' });
  });

  it('adds ratings by store id, 0 when a store has none', () => {
    const stores = storesFromPicks(
      [product('p1', store('a')), product('p2', store('b'))],
      { a: { average: 4.6, count: 12 } },
    );
    expect(stores[0]).toMatchObject({ average_rating: 4.6, total_ratings: 12 });
    expect(stores[1]).toMatchObject({ average_rating: 0, total_ratings: 0 });
  });

  it('stops at the limit but keeps counting picks for stores already in', () => {
    const picks = [
      product('p1', store('a')),
      product('p2', store('b')),
      product('p3', store('c')),
      product('p4', store('a')),
    ];
    const stores = storesFromPicks(picks, {}, 2);
    expect(stores.map((s) => s.business_id)).toEqual(['a', 'b']);
    expect(stores[0].picks).toBe(2);
  });

  it('skips products whose store is missing, unpopulated, closed or switched off', () => {
    const stores = storesFromPicks([
      product('p1', null),
      product('p2', 'a-bare-id'),
      product('p3', store('x', { status: 'suspended' })),
      product('p4', store('y', { is_active: false })),
      product('p5', store('ok')),
    ]);
    expect(stores.map((s) => s.business_id)).toEqual(['ok']);
  });

  it('gives null, not empty strings, for missing pictures and places', () => {
    const [s] = storesFromPicks([
      product('p1', store('a', { business_logo_url: '', city: undefined, slug: undefined })),
    ]);
    expect(s).toMatchObject({ business_logo_url: null, cover_image_url: null, city: null, slug: null });
  });
});

describe('storeIdsOf', () => {
  it('collects each populated store id once', () => {
    expect(storeIdsOf([product('p1', store('a')), product('p2', store('a')), product('p3', null)])).toEqual(['a']);
  });
});
