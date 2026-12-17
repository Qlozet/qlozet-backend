import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

// One pack people can buy (wallets/token-packs.ts cleans and orders the list).
class TokenPackDto {
  @ApiPropertyOptional({ example: 'popular' })
  @IsOptional()
  @IsString()
  id?: string;

  @ApiPropertyOptional({ example: 'Popular' })
  @IsString()
  name: string;

  @ApiPropertyOptional({ example: 400, description: 'Tokens paid for' })
  @IsInt()
  @Min(1)
  tokens: number;

  @ApiPropertyOptional({ example: 40, description: 'Extra tokens given free' })
  @IsOptional()
  @IsInt()
  @Min(0)
  bonus_tokens?: number;

  @ApiPropertyOptional({ example: 5000, description: 'Price in whole naira' })
  @IsInt()
  @Min(100)
  price_ngn: number;

  @ApiPropertyOptional({ example: 'Most popular', nullable: true })
  @IsOptional()
  @IsString()
  tag?: string | null;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

// One side of the token price (USD base / NGN derived).
class TokenCurrencyDto {
  @ApiPropertyOptional({ description: 'Price amount', example: 0.01 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  amount?: number;

  @ApiPropertyOptional({ description: 'Currency code', example: 'USD' })
  @IsOptional()
  @IsString()
  currency?: string;
}

class TokenPriceDto {
  @ApiPropertyOptional({ type: TokenCurrencyDto, description: 'USD base price' })
  @IsOptional()
  @ValidateNested()
  @Type(() => TokenCurrencyDto)
  usd?: TokenCurrencyDto;

  @ApiPropertyOptional({
    type: TokenCurrencyDto,
    description: 'NGN price (normally derived from USD via the FX refresh)',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => TokenCurrencyDto)
  ngn?: TokenCurrencyDto;
}

/**
 * Update the platform settings singleton. Every field is optional — send only
 * what changes. Used with `whitelist: true` on the route, so unknown keys are
 * stripped rather than silently persisted.
 */
export class UpdatePlatformSettingsDto {
  // ── Payouts & earnings ──
  @ApiPropertyOptional({
    description: 'Payout cycle for vendors',
    enum: ['weekly', 'bi-weekly', 'monthly'],
    example: 'weekly',
  })
  @IsOptional()
  @IsIn(['weekly', 'bi-weekly', 'monthly'])
  payout_cycle?: string;

  @ApiPropertyOptional({
    description: 'Minimum balance (₦) before a payout can run',
    example: 2000,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  minimum_payout?: number;

  @ApiPropertyOptional({
    description: 'Days after completion before earnings become payout-eligible',
    example: 3,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  payout_delay_days?: number;

  @ApiPropertyOptional({
    description:
      'Safety-net: auto-release completion earnings this many days after dispatch',
    example: 10,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  auto_release_days?: number;

  @ApiPropertyOptional({
    description:
      'Milestone upfront % for custom/tailored orders (rest on delivery)',
    example: 65,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  tailored_order_upfront_percent?: number;

  @ApiPropertyOptional({
    description:
      'Share of a custom or bespoke item kept (and paid to the tailor) when the customer cancels after the tailor confirmed it. Before confirmation, cancelling is free. 0 = always free.',
    example: 30,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  custom_cancellation_fee_percent?: number;

  @ApiPropertyOptional({
    description:
      'Bespoke deposit: share of the quote paid at acceptance; the balance is paid when the tailor sends finished-piece photos. 0 or 100 = pay in full.',
    example: 50,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  bespoke_deposit_percent?: number;

  @ApiPropertyOptional({
    description:
      'Days the customer has to pay a bespoke balance after the photos arrive; unpaid, the order closes and the tailor keeps the deposit.',
    example: 14,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  bespoke_balance_days?: number;

  @ApiPropertyOptional({
    description:
      "How new listings reach the shop. 'review_first': hidden until approved. 'live_first': visible at once while awaiting review; a rejection takes it down.",
    enum: ['review_first', 'live_first'],
    example: 'review_first',
  })
  @IsOptional()
  @IsIn(['review_first', 'live_first'])
  listing_review_mode?: 'review_first' | 'live_first';

  @ApiPropertyOptional({
    description:
      "How vendors are verified. 'qoreid': hosted identity checks. 'manual': agreement + CAC number + payout account, checked by the team. Switching back to 'qoreid' gives manually approved vendors manual_verification_grace_days to finish the full checks.",
    enum: ['qoreid', 'manual'],
    example: 'manual',
  })
  @IsOptional()
  @IsIn(['qoreid', 'manual'])
  vendor_verification_mode?: 'qoreid' | 'manual';

  @ApiPropertyOptional({
    description: 'Days a manually approved vendor gets to finish the full checks once QoreID is back.',
    example: 30,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(180)
  manual_verification_grace_days?: number;

  @ApiPropertyOptional({
    description: 'Fabric reservation fee (%)',
    example: 10,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  reservation_fee_percent?: number;

  // ── Commission, fees & tax ──
  @ApiPropertyOptional({
    description: 'Commission percentage deducted by the platform',
    example: 10,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  platform_commission_percent?: number;

  @ApiPropertyOptional({
    description: 'Whether commission is a percentage or a flat ₦ amount',
    enum: ['percent', 'fixed'],
    example: 'percent',
  })
  @IsOptional()
  @IsIn(['percent', 'fixed'])
  platform_commission_type?: 'percent' | 'fixed';

  @ApiPropertyOptional({
    description: 'Flat commission (₦) when the type is "fixed"',
    example: 0,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  platform_commission_flat?: number;

  @ApiPropertyOptional({
    description: 'Percentage handling fee (payment gateway charges)',
    example: 1.5,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  payment_handling_fee_percent?: number;

  @ApiPropertyOptional({
    description: 'Flat handling fee (e.g. ₦100)',
    example: 100,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  payment_handling_fee_flat?: number;

  @ApiPropertyOptional({
    description: 'Tax applied to the order total (%)',
    example: 0.75,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  tax_percent?: number;

  // ── Order lifecycle timers ──
  @ApiPropertyOptional({
    description: 'Return eligibility window from delivery (days)',
    example: 7,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  return_window_days?: number;

  @ApiPropertyOptional({
    description: 'Auto-reject orders a vendor never confirms after N hours',
    example: 24,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  auto_reject_hours?: number;

  @ApiPropertyOptional({
    description:
      'Cancel a confirmed order the vendor has not shipped N days past its fulfilment deadline (0 = never)',
    example: 7,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  abandon_after_days?: number;

  @ApiPropertyOptional({
    description:
      "Days to ship an item with no turnaround of its own (fabric, accessories), counted from confirmation; also the window for auto-confirmed orders",
    example: 3,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  default_turnaround_days?: number;

  @ApiPropertyOptional({
    description:
      'Approve a return request automatically when the vendor has not answered it after this many days (0 = never)',
    example: 3,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(30)
  return_auto_approve_days?: number;

  @ApiPropertyOptional({
    description:
      'Most a customer gets back (naira) for sending a return back when the store got the order wrong. The store pays it.',
    example: 5000,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  return_send_back_cap?: number;

  @ApiPropertyOptional({
    description: 'Late-fulfilment penalty accrual per day (%)',
    example: 5,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  late_penalty_percent_per_day?: number;

  @ApiPropertyOptional({
    description: 'Cap on the late-fulfilment penalty (%)',
    example: 25,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  late_penalty_max_percent?: number;

  // ── Product image rules ──
  @ApiPropertyOptional({
    description:
      'Minimum short edge (px) for an uploaded product photo. 0 disables the ' +
      'check. Applies to product images only, not logos or AI references.',
    example: 800,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  product_image_min_short_edge?: number;

  @ApiPropertyOptional({
    description: 'Maximum size (MB) for an uploaded image.',
    example: 10,
  })
  @IsOptional()
  @IsNumber()
  @Min(1)
  product_image_max_mb?: number;

  // ── Inventory thresholds ──
  @ApiPropertyOptional({
    description: 'Units at/under which a variant is flagged "low stock"',
    example: 5,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  low_stock_threshold?: number;

  @ApiPropertyOptional({
    description: 'Yards under which fabric is "low" (0 → 2× the fabric min_cut)',
    example: 0,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  low_fabric_yards?: number;

  // ── AI / token pricing (cost per feature, in tokens) ──
  @ApiPropertyOptional({ description: 'Image measurement cost (tokens)', example: 25 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  image_measurement_token_price?: number;

  @ApiPropertyOptional({ description: 'Video measurement cost (tokens)', example: 45 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  video_measurement_token_price?: number;

  @ApiPropertyOptional({ description: 'Outfit generation cost (tokens)', example: 45 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  outfit_generation_token_price?: number;

  @ApiPropertyOptional({ description: 'Edit garment cost (tokens)', example: 45 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  edit_garment_token_price?: number;

  @ApiPropertyOptional({
    description:
      'Tokens charged for the no-photo measurement estimate (height, weight, gender and body shape). The model costs nothing to run; 0 makes it free.',
    example: 0,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  run_prediction_token_price?: number;

  @ApiPropertyOptional({ description: 'AI-ask cost (tokens)', example: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  ai_ask_token_price?: number;

  @ApiPropertyOptional({ description: 'Analyze reference cost (tokens)', example: 10 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  analyze_reference_token_price?: number;

  @ApiPropertyOptional({
    description:
      'Tokens a vendor pays to draw a custom style as a sketch. 0 makes it free.',
    example: 10,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  style_sketch_token_price?: number;

  @ApiPropertyOptional({
    description:
      'Tokens a customer pays to see the back of a design. Unset (null) charges the edit price; 0 makes it free.',
    example: 15,
    nullable: true,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  back_view_token_price?: number | null;

  @ApiPropertyOptional({
    description:
      "How style sketches are drawn: 'low' (about $0.006, 11s) or 'medium' (about $0.053, 30s). Null uses the server's STYLE_IMAGE_QUALITY.",
    enum: ['low', 'medium'],
    nullable: true,
  })
  @IsOptional()
  @IsIn(['low', 'medium'])
  style_sketch_quality?: 'low' | 'medium' | null;

  @ApiPropertyOptional({
    description: 'Require auth for the AI-ask feature',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  ai_ask_requires_auth?: boolean;

  // ── Token rewards (0 = reward off) ──
  @ApiPropertyOptional({
    description: 'Tokens granted to a customer on signup (0 = off)',
    example: 100,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  customer_signup_token_reward?: number;

  @ApiPropertyOptional({
    description:
      'Tokens granted to a vendor business when it is first approved (0 = off)',
    example: 0,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  vendor_signup_token_reward?: number;

  @ApiPropertyOptional({
    description:
      'Tokens granted to the customer once an order is delivered and its return window has closed (0 = off)',
    example: 0,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  order_payment_token_reward?: number;

  @ApiPropertyOptional({
    description:
      'Tokens given back when a customer orders a design they paid AI tokens to make, once it is delivered and its return window has closed. Once per design (0 = off)',
    example: 45,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  design_order_token_reward?: number;

  @ApiPropertyOptional({
    description:
      'Questions one shopper may ask the AI stylist in a day (0 = no limit)',
    example: 20,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  ai_ask_daily_limit?: number;

  @ApiPropertyOptional({
    description:
      'Questions one store may ask its assistant in a calendar month (0 = no limit)',
    example: 100,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  assistant_monthly_limit?: number;

  // ── Delivery estimate (PDP display) ──
  @ApiPropertyOptional({
    description: 'Courier transit buffer, optimistic end (days)',
    example: 2,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  delivery_transit_min_days?: number;

  @ApiPropertyOptional({
    description: 'Courier transit buffer, conservative end (days)',
    example: 5,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  delivery_transit_max_days?: number;

  // ── Bespoke quotes ──
  @ApiPropertyOptional({
    description: 'Max vendors with an active quote request per design',
    example: 5,
  })
  @IsOptional()
  @IsNumber()
  @Min(1)
  max_quote_vendors_per_design?: number;

  // ── Token packs ──
  @ApiPropertyOptional({
    type: [TokenPackDto],
    description: 'The packs people can buy (up to 8). Saved as sent; cleaned on read.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TokenPackDto)
  token_packs?: TokenPackDto[];

  // ── Token price (FX) ──
  @ApiPropertyOptional({
    type: TokenPriceDto,
    description:
      'Token price. Set usd.amount; ngn is normally derived via the FX refresh.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => TokenPriceDto)
  token_price?: TokenPriceDto;

  // ── Multi-currency ──
  @ApiPropertyOptional({
    description: 'Group/consolidation currency for platform revenue',
    example: 'USD',
  })
  @IsOptional()
  @IsString()
  base_currency?: string;

  @ApiPropertyOptional({
    description: 'Currencies customers can browse/pay in',
    example: ['NGN', 'USD'],
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  supported_currencies?: string[];

  @ApiPropertyOptional({
    description: 'FX spread over mid-market applied at checkout (%)',
    example: 2,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  fx_markup_percent?: number;

  @ApiPropertyOptional({
    description:
      "Processor per charge currency; 'default' covers the rest",
    example: { NGN: 'paystack', default: 'stripe' },
  })
  @IsOptional()
  @IsObject()
  currency_processor_map?: Record<string, string>;

  @ApiPropertyOptional({
    description: 'Enable Stripe charging (kill-switch for non-NGN payments)',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  stripe_enabled?: boolean;

  @ApiPropertyOptional({
    description: 'Provider naira checkouts try first; the other takes over if it fails',
    enum: ['paystack', 'flutterwave'],
    example: 'paystack',
  })
  @IsOptional()
  @IsIn(['paystack', 'flutterwave'])
  naira_processor?: 'paystack' | 'flutterwave';

  @ApiPropertyOptional({
    description: 'Let Flutterwave take naira payments (needs FLW_SECRET_KEY)',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  flutterwave_enabled?: boolean;

  @ApiPropertyOptional({
    description: 'Send a payout through Flutterwave when Paystack refuses it',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  flutterwave_payouts_enabled?: boolean;

  @ApiPropertyOptional({
    description:
      "How stores get paid: 'wallet' (Qlozet collects, pays later) or 'split' (each payment sends the store's share to its own subaccount; stores without one can't be sold from)",
    enum: ['wallet', 'split'],
    example: 'wallet',
  })
  @IsOptional()
  @IsIn(['wallet', 'split'])
  settlement_mode?: 'wallet' | 'split';

  @ApiPropertyOptional({
    description:
      "Split mode: a store owing more than this (₦, from refunds) can't be sold from until it pays. 0 = no limit",
    example: 50000,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  split_debt_limit?: number;
}
