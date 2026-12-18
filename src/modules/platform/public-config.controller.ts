import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { PlatformService } from './platform.service';

/**
 * Public, harmless display configuration for the storefront — ONLY fields
 * that are safe for anyone to read. Platform economics (commissions, fees,
 * penalties) stay behind the admin-gated settings endpoint.
 */
@ApiTags('Config')
@Controller('config')
export class PublicConfigController {
  constructor(private readonly platformService: PlatformService) {}

  @Public()
  @Get('public')
  @ApiOperation({
    summary: 'Public storefront display config',
    description:
      'Delivery-estimate transit buffer used by the PDP ("Estimated delivery" range), and settlement_mode (wallet|split) so apps pick card-only payments in split mode. Add future public display knobs here rather than exposing the settings document.',
  })
  async getPublicConfig() {
    const s: any = await this.platformService.getSettings();
    return {
      message: 'Public config',
      data: {
        delivery_transit_min_days: s?.delivery_transit_min_days ?? 2,
        delivery_transit_max_days: s?.delivery_transit_max_days ?? 5,
        // Shipping window for items with no making time of their own, so the
        // PDP estimate for fabric and accessories includes it.
        default_turnaround_days: s?.default_turnaround_days ?? 3,
        // What is kept when a custom piece is cancelled after the tailor
        // confirms. Shown on the product page before anyone buys, so guests
        // read it too.
        custom_cancellation_fee_percent: s?.custom_cancellation_fee_percent ?? 30,
        max_quote_vendors_per_design: s?.max_quote_vendors_per_design ?? 5,
        // Image rules, so the vendor console can reject a bad photo at pick
        // time using the SAME numbers the upload endpoint enforces — rather
        // than hardcoding a copy that drifts when an admin retunes them.
        product_image_min_short_edge: s?.product_image_min_short_edge ?? 800,
        product_image_max_mb: s?.product_image_max_mb ?? 10,
        // 'split' = stores are paid at the sale: shoppers pay by card, buy
        // tokens by card and can't add money to the wallet. Apps read this to
        // pick the card path instead of waiting for a refusal.
        settlement_mode: s?.settlement_mode === 'split' ? 'split' : 'wallet',
      },
    };
  }
}
