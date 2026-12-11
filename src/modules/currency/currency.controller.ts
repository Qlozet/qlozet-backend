import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator';
import { CurrencyService } from './currency.service';

/**
 * Currencies anyone may ask a rate for. The rates route is public (a guest
 * abroad sees prices in dollars too), so it only answers for these: each new
 * pair is a call to the paid rate service.
 */
export const PUBLIC_RATE_CURRENCIES = ['NGN', 'USD', 'GBP', 'EUR'];

export function parseRateQuery(base?: string, symbols?: string) {
  const b = String(base ?? '').trim().toUpperCase();
  const s = [
    ...new Set(
      String(symbols ?? '')
        .split(',')
        .map((x) => x.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
  const ok = (c: string) => PUBLIC_RATE_CURRENCIES.includes(c);
  if (!ok(b) || !s.length || !s.every(ok)) {
    throw new BadRequestException(
      `Rates are available for ${PUBLIC_RATE_CURRENCIES.join(', ')} only.`,
    );
  }
  return { base: b, symbols: s };
}

@Controller('currency')
export class CurrencyController {
  constructor(private readonly service: CurrencyService) {}

  @Public()
  @Get('rates')
  async rates(@Query('base') base: string, @Query('symbols') symbols: string) {
    const q = parseRateQuery(base, symbols);
    return this.service.getRates(q.base, q.symbols);
  }

  @Get('convert')
  async convert(
    @Query('amount') amount: number,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.service.convert(Number(amount), from, to);
  }
}
