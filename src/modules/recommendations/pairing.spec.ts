import { coPurchasedIds, lookAudiences, sameStoreFirst } from './pairing';

describe('coPurchasedIds', () => {
  const o = (...ids: string[]) => ({ items: ids.map((product) => ({ product })) });

  it('keeps products bought with it in at least two orders, most often first', () => {
    const orders = [o('A', 'B', 'C'), o('A', 'B'), o('A', 'C', 'D'), o('A', 'B'), o('A', 'C')];
    expect(coPurchasedIds(orders, 'A')).toEqual(['B', 'C']);
  });

  it('one shared order is not enough', () => {
    expect(coPurchasedIds([o('A', 'B')], 'A')).toEqual([]);
  });

  it('a product twice in one order counts once', () => {
    expect(coPurchasedIds([o('A', 'B', 'B')], 'A')).toEqual([]);
  });

  it('ignores orders without the product and never returns the product itself', () => {
    expect(coPurchasedIds([o('B', 'C'), o('B', 'C'), o('A', 'A')], 'A')).toEqual([]);
  });
});

describe('lookAudiences', () => {
  it('men or women pieces take that side plus unisex', () => {
    expect(lookAudiences(['men'])).toEqual(['men', 'unisex']);
    expect(lookAudiences(['women', 'unisex'])).toEqual(['women', 'unisex']);
  });

  it('a mix or nothing known allows any', () => {
    expect(lookAudiences(['men', 'women'])).toBeNull();
    expect(lookAudiences([undefined])).toBeNull();
    expect(lookAudiences(['unisex'])).toBeNull();
  });
});

describe('sameStoreFirst', () => {
  it('puts the same store first and keeps the rest in order', () => {
    const items = [{ id: 1, vendor: 'x' }, { id: 2, vendor: 's' }, { id: 3 }, { id: 4, vendor: 's' }];
    expect(sameStoreFirst(items, new Set(['s'])).map((i) => i.id)).toEqual([2, 4, 1, 3]);
  });
});
