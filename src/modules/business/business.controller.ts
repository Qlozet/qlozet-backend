import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe, UseInterceptors
} from '@nestjs/common';
import {
  BusinessService,
  type PublicVendorSort,
} from './business.service';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CreateWarehouseDto } from './dto/create-warehouse.dto';
import { Warehouse } from './schemas/warehouse.schema';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Roles } from '../../common/decorators/roles.decorator';
import { VendorRoles } from '../../common/decorators/vendor-roles.decorator';
import { VendorRole } from '../ums/schemas/role.schema';
import { ValidatedAddressResponseDto } from '../logistics/dto/shipping.dto';
import { CreateBusinessAddressDto } from './dto/create-address.dto';
import { UpdateBusinessProfileDto } from './dto/update-business-profile.dto';
import { UserType } from '../auth/dto/base-login.dto';
import { Public } from '../../common/decorators/public.decorator';
import { ListingPriceInterceptor } from '../products/listing-price.service';

@ApiTags('Business')
@ApiBearerAuth('access-token')
@Controller('business')
@UseGuards(JwtAuthGuard, RolesGuard)
@UsePipes(new ValidationPipe({ transform: true }))
export class BusinessController {
  constructor(private readonly businessService: BusinessService) {}

  // ─────────────────────────────────────────────────────────
  // PUBLIC — Storefront endpoints (no auth required)
  // ─────────────────────────────────────────────────────────

  @Public()
  @UseInterceptors(ListingPriceInterceptor)
  @Get('public')
  @ApiOperation({
    summary: 'List active vendors (Public)',
    description: 'Returns paginated list of active business profiles for the customer shop. No auth required.',
  })
  @ApiResponse({ status: 200, description: 'Paginated list of active vendors' })
  async getPublicVendors(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('bespoke') bespoke?: string,
    @Query('sort') sort?: string,
  ) {
    // An unknown value falls back to the default rather than 400ing: this is
    // a public browse endpoint, and a bad query string should not break a
    // storefront page.
    const allowed: PublicVendorSort[] = ['active', 'newest', 'name'];
    const chosen = allowed.includes(sort as PublicVendorSort)
      ? (sort as PublicVendorSort)
      : 'active';

    return this.businessService.getPublicVendors(
      Number(page) || 1,
      Number(limit) || 20,
      search,
      bespoke === 'true',
      chosen,
    );
  }

  @Public()
  @Get('public/showcase')
  @ApiOperation({
    summary: 'Home store showcase (Public)',
    description: 'A few random approved stores, each with up to 3 active products. Same shape as /users/vendors with no params, for signed-out shoppers (following is false).',
  })
  async getPublicShowcase() {
    return this.businessService.getRandomBusinesses(null);
  }

  @Public()
  @UseInterceptors(ListingPriceInterceptor)
  @Get('public/:id')
  @ApiOperation({
    summary: 'Get vendor storefront profile (Public)',
    description: 'Returns public profile for a single vendor: name, logo, description, rating, product count. No auth required.',
  })
  @ApiParam({ name: 'id', description: 'Business ID' })
  @ApiResponse({ status: 200, description: 'Vendor public profile' })
  @ApiResponse({ status: 404, description: 'Business not found' })
  async getPublicProfile(@Param('id') id: string) {
    return this.businessService.getPublicProfile(id);
  }

  // ─────────────────────────────────────────────────────────
  // VENDOR — Authenticated endpoints
  // ─────────────────────────────────────────────────────────

  @Roles(UserType.VENDOR)
  @Get('capacity')
  @ApiOperation({
    summary: "This vendor's live order capacity",
    description:
      'How many orders the vendor currently owes work on, against their ' +
      'max_open_orders setting. at_capacity is false when no cap is set.',
  })
  async getCapacity(@Req() req: any) {
    return this.businessService.getCapacity(req.business?.id);
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER)
  @Post('warehouse')
  @ApiOperation({ summary: 'Create a new warehouse' })
  @ApiResponse({ status: 201, description: 'Warehouse successfully created' })
  @ApiResponse({ status: 400, description: 'Invalid input data' })
  @UsePipes(new ValidationPipe({ whitelist: true }))
  async createWarehouse(
    @Body() dto: CreateWarehouseDto,
    @Req() req: any,
  ): Promise<Warehouse> {
    try {
      return await this.businessService.createWarehouse(dto, req.business?.id);
    } catch (error) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER)
  @Post('warehouse/:id/activate')
  @ApiOperation({ summary: 'Activate a warehouse (only one active at a time)' })
  @ApiResponse({ status: 200, description: 'Warehouse activated successfully' })
  @ApiResponse({ status: 404, description: 'Warehouse not found' })
  async activateWarehouse(@Param('id') id: string, @Req() req: any) {
    try {
      const businessId = req.user.business;
      const warehouse = await this.businessService.activateWarehouse(
        id,
        businessId,
      );
      return {
        data: warehouse,
        message:
          'Warehouse activated successfully. Other warehouses have been deactivated.',
      };
    } catch (error) {
      throw new HttpException(error.message, HttpStatus.BAD_REQUEST);
    }
  }

  @Roles(UserType.VENDOR)
  @Get('warehouse')
  @ApiOperation({ summary: 'Get all warehouses' })
  @ApiResponse({ status: 200, description: 'List of all warehouses' })
  async findAll(@Query() query: any, @Req() req: any) {
    return this.businessService.findAllWarehouse(req.business?.id, query);
  }

  @Roles(UserType.VENDOR)
  @Get(':id/warehouse')
  @ApiOperation({ summary: 'Get a warehouse by ID' })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiResponse({ status: 200, description: 'Warehouse found' })
  @ApiResponse({ status: 404, description: 'Warehouse not found' })
  async findOne(@Param('id') id: string): Promise<Warehouse> {
    return this.businessService.findOneWarehouse(id);
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER)
  @Put(':id/warehouse')
  @ApiOperation({ summary: 'Update warehouse details' })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiResponse({ status: 200, description: 'Warehouse updated successfully' })
  @ApiResponse({ status: 404, description: 'Warehouse not found' })
  async update(
    @Param('id') id: string,
    @Body() dto: CreateWarehouseDto,
  ): Promise<Warehouse> {
    return this.businessService.updateWarehouse(id, dto);
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER)
  @Delete(':id/warehouse')
  @ApiOperation({ summary: 'Delete a warehouse' })
  @ApiParam({ name: 'id', description: 'Warehouse ID' })
  @ApiResponse({ status: 200, description: 'Warehouse deleted successfully' })
  async delete(@Param('id') id: string): Promise<{ message: string }> {
    return this.businessService.deleteWarehouse(id);
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER)
  @Patch('address')
  @ApiOperation({ summary: 'Add or update business address' })
  @ApiOkResponse({
    description: 'Business address updated successfully',
    type: ValidatedAddressResponseDto,
  })
  async updateBusinessAddress(
    @Body() dto: CreateBusinessAddressDto,
    @Req() req: any,
  ) {
    return this.businessService.updateBusinessAddress(req.business, dto, req.user);
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER)
  @Patch('profile')
  @ApiOperation({
    summary: 'Update general business profile fields',
    description:
      'Updates non-address fields like business_name, logo, cover image, description, social handles, etc.',
  })
  @ApiOkResponse({ description: 'Business profile updated successfully' })
  // The service $sets the body as is, so only the DTO's own fields may get
  // through. Without whitelist a vendor could send status: 'verified' (or
  // slug, revenue, payout details …) and write it straight onto the store.
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async updateBusinessProfile(
    @Body() dto: UpdateBusinessProfileDto,
    @Req() req: any,
  ) {
    return this.businessService.updateBusinessProfile(req.business.id, dto);
  }

  // ─── Store address (shop.qlozet.app/s/<slug>) ───

  // ─── First steps (dashboard "Get your store ready") ───

  @Roles(UserType.VENDOR)
  @Get('setup-steps')
  @ApiOperation({
    summary: "This store's first steps",
    description:
      'What the store sells (offerings), whether it has answered, and each first step ' +
      'with done worked out from the real records. See offerings.ts.',
  })
  async getSetupSteps(@Req() req: any) {
    return this.businessService.getSetupSteps(req.business.id);
  }

  @Roles(UserType.VENDOR)
  @Post('setup-steps/dismiss')
  @HttpCode(200)
  @ApiOperation({ summary: 'Hide the first-steps card for this store' })
  async dismissSetupSteps(@Req() req: any) {
    return this.businessService.dismissSetupSteps(req.business.id);
  }

  @Roles(UserType.VENDOR)
  @Get('store-address')
  @ApiOperation({
    summary: "This store's shop address",
    description:
      'The slug in shop.qlozet.app/s/<slug>, plus old ones that still redirect. ' +
      'A store without one is given one from its name.',
  })
  async getStoreAddress(@Req() req: any) {
    return this.businessService.getStoreAddress(req.business.id);
  }

  @Roles(UserType.VENDOR)
  @Get('store-address/check')
  @ApiOperation({
    summary: 'Can this store take an address?',
    description:
      'Returns { slug, available, reason, suggestion? }. Never errors on a bad value - ' +
      'reason says what to fix.',
  })
  async checkStoreAddress(@Query('slug') slug: string, @Req() req: any) {
    return this.businessService.checkStoreSlug(req.business.id, slug);
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER)
  @Patch('store-address')
  @ApiOperation({
    summary: "Change this store's shop address",
    description:
      'Body { slug }. The old address keeps redirecting. 400 with the reason ' +
      'when the format is wrong, 409 when another store has it.',
  })
  async updateStoreAddress(@Body('slug') slug: string, @Req() req: any) {
    return this.businessService.updateStoreSlug(req.business.id, slug);
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(
    VendorRole.OWNER,
    VendorRole.OPERATIONS,
    VendorRole.DATA_ANALYST,
    VendorRole.SALES,
  )
  @Get('earnings/upcoming')
  async getUpcomingEarnings(
    @Req() req: any,
    @Query('page') page?: string,
    @Query('size') size?: string,
  ) {
    return this.businessService.getUpcomingEarnings(req.business.id, {
      page: page ? Number(page) : undefined,
      size: size ? Number(size) : undefined,
    });
  }
  @Roles(UserType.VENDOR)
  @Get()
  async getBusinessProfile(@Req() req: any) {
    return this.businessService.findBusinessById(req.business?.id);
  }
  @Roles(UserType.VENDOR)
  @VendorRoles(
    VendorRole.OWNER,
    VendorRole.OPERATIONS,
    VendorRole.DATA_ANALYST,
    VendorRole.SALES,
  )
  @Get('earnings-chart')
  async getEarningChart(@Req() req: any, @Query('range') range?: string) {
    return this.businessService.getEarningsChart(req.business?.id, range);
  }

  // Admin-only one-time repair: record earnings for paid orders that are
  // missing them (e.g. missed Paystack webhooks). Idempotent — safe to re-run.
  @Roles(UserType.ADMIN)
  @Post('earnings/backfill')
  @ApiOperation({
    summary: 'Backfill vendor earnings for paid orders missing them (admin)',
  })
  async backfillEarnings() {
    return this.businessService.backfillBusinessEarnings();
  }

  // Admin-only one-time repair: write the CREDIT ledger transaction for every
  // already-released earning that predates the vendor ledger. Idempotent.
  @Roles(UserType.ADMIN)
  @Post('earnings/backfill-transactions')
  @ApiOperation({
    summary: 'Backfill vendor ledger credits for released earnings (admin)',
  })
  async backfillEarningTransactions() {
    return this.businessService.backfillEarningTransactions();
  }

  @Roles(UserType.VENDOR)
  @Get('customers')
  @ApiOperation({ summary: 'Get paginated list of vendor customers' })
  @ApiResponse({ status: 200, description: 'Paginated list of customers with stats and orders' })
  async getVendorCustomers(
    @Req() req: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('orders_limit') ordersLimit?: string,
  ) {
    return this.businessService.getVendorCustomers(
      req.business?.id,
      Number(page) || 1,
      Number(limit) || 20,
      Number(ordersLimit) || 5,
    );
  }

  @Roles(UserType.VENDOR)
  @Get('customers/demographics')
  @ApiOperation({ summary: 'Get customer demographics: locations, gender, and wears preference distribution' })
  @ApiResponse({ status: 200, description: 'Customer demographics data for charts' })
  async getCustomerDemographics(@Req() req: any) {
    return this.businessService.getCustomerDemographics(req.business?.id);
  }

  @Roles(UserType.VENDOR)
  @Get('customers/:id/stats')
  @ApiOperation({ summary: "Get a single customer's order stats with this vendor" })
  @ApiResponse({ status: 200, description: 'total_orders / total_spent / last_order_at scoped to this vendor' })
  async getVendorCustomerStats(@Req() req: any, @Param('id') id: string) {
    return this.businessService.getVendorCustomerStats(req.business?.id, id);
  }

  @Roles(UserType.VENDOR)
  @Get('customers/:id/wishlist')
  @ApiOperation({ summary: 'Get a specific customer\'s wishlist items that belong to this vendor' })
  @ApiResponse({ status: 200, description: 'List of wishlist products belonging to the vendor' })
  async getVendorCustomerWishlist(
    @Req() req: any,
    @Param('id') customerId: string,
  ) {
    return this.businessService.getVendorCustomerWishlist(req.business?.id, customerId);
  }
}
