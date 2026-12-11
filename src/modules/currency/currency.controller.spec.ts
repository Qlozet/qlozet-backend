import { BadRequestException } from '@nestjs/common';
import { parseRateQuery } from './currency.controller';

/** The public rates route answers only for the shop's currencies. */
describe('parseRateQuery', () => {
  it('accepts the shop currencies, in any case, without repeats', () => {
    expect(parseRateQuery('ngn', 'usd, USD')).toEqual({ base: 'NGN', symbols: ['USD'] });
    expect(parseRateQuery('USD', 'NGN,GBP')).toEqual({ base: 'USD', symbols: ['NGN', 'GBP'] });
  });

  it('refuses anything else, and a missing symbol list, before the paid rate service is called', () => {
    expect(() => parseRateQuery('NGN', 'JPY')).toThrow(BadRequestException);
    expect(() => parseRateQuery('XYZ', 'USD')).toThrow(BadRequestException);
    expect(() => parseRateQuery('NGN', undefined)).toThrow(BadRequestException);
    expect(() => parseRateQuery(undefined, 'USD')).toThrow(BadRequestException);
  });
});
