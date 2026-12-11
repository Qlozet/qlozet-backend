import { hideMoneyUnlessAllowed, vendorRolesFor } from '../../common/access/vendor-access';
import { ProductDocument } from './schemas';
import {
  Controller,
  Post,
  Body,
  UsePipes,
  ValidationPipe,
  UseGuards,
  BadRequestException,
  Req,
  Get,
  Param,
  Delete,
  Query,
  Patch, UseInterceptors
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiParam,
  ApiQuery,
  ApiOkResponse,
  ApiBody,
} from '@nestjs/swagger';
import {
  CreateAccessoryDto,
  CreateClothingDto,
  CreateFabricDto,
  ProductListResponseDto,
} from './dto/product.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { VendorRoles } from '../../common/decorators/vendor-roles.decorator';
import { UserType } from '../auth/dto/base-login.dto';
import { VendorRole } from '../ums/schemas/role.schema';
import { ProductService } from './products.service';
import { DiscoverVendorsService } from './discover-vendors.service';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { RateProductDto } from './dto/rate-product.dto';
import { FindAllProductsDto } from './dto/find-all-products.dto';
import {
  ScheduleActivationDto,
  UpdateStatusDto,
  BulkProductActionDto,
} from './dto/update-status.dto';
import { UpdateAccessoryVariantStockDto } from './dto/accessory.dto';
import { Types } from 'mongoose';
import { FabricParamDto, UpdateFabricStockDto } from './dto/fabric.dto';
import { ModuleRef } from '@nestjs/core';
import { TokenService } from '../wallets/token.service';
import { StyleLibraryService } from '../style-library/style-library.service';
import { Public } from '../../common/decorators/public.decorator';
import { ListingPriceInterceptor } from './listing-price.service';

@ApiTags('Products')
@ApiBearerAuth('access-token')
@Controller('products')
@UseGuards(JwtAuthGuard, RolesGuard)
@UsePipes(new ValidationPipe({ transform: true }))
export class ProductsController {
  constructor(
    private readonly productService: ProductService,
    private readonly discoverVendors: DiscoverVendorsService,
    private moduleRef: ModuleRef,
  ) {}

  /**
   * Vendors who stock one kind of product, best first, each with a few items.
   *
   * Backs the home page's category rows. Two segments so it cannot be
   * swallowed by @Get(':id').
   *
   * One request per row, deliberately. The home page used to fetch the 50
   * newest products once and split them four ways, so the rows competed for
   * a shared budget: when recent uploads skewed to clothing, Fabric and
   * Accessories starved, and a starved row vanished from the page — not
   * because there was no stock, but because nobody had uploaded recently.
   */
  @Public()
  @UseInterceptors(ListingPriceInterceptor)
  @Get('discover/vendors')
  @ApiOperation({
    summary: 'Vendors stocking one product kind, ranked, with sample items',
  })
  async discoverVendorsForKind(
    @Query('kind') kind: 'clothing' | 'accessory' | 'fabric',
    @Query('clothing_type') clothingType?: 'customize' | 'non_customize',
    @Query('audience') audience?: string,
    @Query('limit') limit?: string,
    @Query('per_vendor') perVendor?: string,
  ) {
    return this.discoverVendors.vendorsForKind({
      kind,
      clothingType,
      audience,
      limit: Number(limit) || 8,
      perVendor: Number(perVendor) || 4,
    });
  }

  // ---------------- CATALOGUE STATS ----------------
  @Get('stats/sales-by-type')
  @Roles(UserType.VENDOR)
  @ApiOperation({
    summary: 'Revenue and order count per product type, for one product kind',
  })
  @ApiQuery({ name: 'kind', enum: ['clothing', 'fabric', 'accessory'] })
  @ApiQuery({
    name: 'days',
    required: false,
    description: 'Window in days (1-365, default 90)',
  })
  @ApiResponse({ status: 200, description: 'Sales broken down by product type' })
  async salesByProductType(
    @Req() req: any,
    @Query('kind') kind: 'clothing' | 'fabric' | 'accessory',
    @Query('days') days?: string,
  ) {
    const body = await this.productService.salesByProductType(
      req.business?.id,
      kind,
      days ? Number(days) : undefined,
    );
    // Order counts for everyone; revenue only for money.view roles.
    return hideMoneyUnlessAllowed(body, req.vendorRole, req.currentMember?.is_owner);
  }

  @Get('stats/counts')
  @Roles(UserType.VENDOR)
  @ApiOperation({ summary: 'Catalogue counts by status, for one product kind' })
  @ApiQuery({ name: 'kind', enum: ['clothing', 'fabric', 'accessory'] })
  @ApiResponse({ status: 200, description: 'Total, active, draft, archived' })
  async catalogueCounts(
    @Req() req: any,
    @Query('kind') kind: 'clothing' | 'fabric' | 'accessory',
  ) {
    return this.productService.catalogueCounts(req.business?.id, kind);
  }

  // ---------------- CLOTHING ----------------
  @Post('clothing')
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.SALES)
  @ApiOperation({ summary: 'Create a new clothing product' })
  @ApiResponse({ status: 201, description: 'Clothing product created' })
  async createClothing(
    @Body() clothingDto: CreateClothingDto,
    @Req() req: any,
  ) {
    return this.productService.upsert(
      clothingDto,
      req.business?.id,
      'clothing',
    );
  }

  @Post('clothing/styles/generate-image')
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.SALES)
  @ApiOperation({ summary: 'Generate an AI image for a custom style' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string', example: 'Bishop Collar' },
        category: { type: 'string', example: 'collar' },
        description: { type: 'string', example: 'A tall, stand-up collar' },
      },
      required: ['name', 'category'],
    },
  })
  async generateStyleImage(
    @Body() body: { name: string; category: string; description?: string },
    @Req() req: any,
  ) {
    const businessId = req.business?.id || req.business?._id;
    if (!businessId) {
      throw new BadRequestException('Vendor business ID is missing from your session.');
    }

    // Lazily load services to avoid circular dependency
    const tokenService = this.moduleRef.get(TokenService, { strict: false });
    const styleLibraryService = this.moduleRef.get(StyleLibraryService, { strict: false });

    // The price is an admin setting (style_sketch_token_price); 0 = free.
    const tokenPrice = Number(await tokenService.priceFor('generate_style')) || 0;

    // Charge the store's token wallet BEFORE generating. spend() is atomic
    // (only takes tokens if the balance covers them), so two sketches at once
    // can't overdraw it, and we never pay for an image we then can't charge.
    let remaining = await tokenService.balance(businessId, undefined);
    if (tokenPrice > 0) {
      if (remaining < tokenPrice) {
        throw new BadRequestException(`Insufficient tokens. This feature costs ${tokenPrice} tokens. Please fund your wallet.`);
      }
      try {
        const wallet = await tokenService.spend('generate_style', businessId, undefined, tokenPrice);
        remaining = wallet?.tokens ?? remaining - tokenPrice;
      } catch (e: any) {
        if (e instanceof BadRequestException) {
          throw new BadRequestException(`Insufficient tokens. This feature costs ${tokenPrice} tokens. Please fund your wallet.`);
        }
        throw e;
      }
    }

    let imageUrl: string | undefined;
    try {
      imageUrl = await styleLibraryService.generateStyleImage(
        body.name,
        body.category,
        body.description,
      );
    } catch {
      imageUrl = undefined;
    }

    if (!imageUrl) {
      // No sketch: give the tokens back.
      if (tokenPrice > 0) {
        await tokenService
          .refund('generate_style', businessId, undefined, tokenPrice)
          .catch(() => undefined);
      }
      throw new BadRequestException('Failed to generate image. Please try again. Your tokens were not used.');
    }

    return {
      message: 'Image generated successfully',
      data: {
        url: imageUrl,
        tokens_deducted: tokenPrice,
        remaining_balance: remaining,
      },
    };
  }

  // ---------------- FABRIC ----------------
  @Post('fabric')
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.SALES)
  @ApiOperation({ summary: 'Create a new fabric product' })
  @ApiResponse({ status: 201, description: 'Fabric product created' })
  async createFabric(@Body() fabricDto: CreateFabricDto, @Req() req: any) {
    return this.productService.upsert(fabricDto, req.business?.id, 'fabric');
  }

  // ---------------- ACCESSORY ----------------
  @Post('accessory')
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.SALES)
  @ApiOperation({ summary: 'Create a new accessory product' })
  @ApiResponse({ status: 201, description: 'Accessory product created' })
  async createAccessory(
    @Body() accessoryDto: CreateAccessoryDto,
    @Req() req: any,
  ) {
    return this.productService.upsert(
      accessoryDto,
      req.business?.id,
      'accessory',
    );
  }
  // Stock by hand: the store's own listings only, by the roles that manage
  // products (products.manage in common/access/vendor-access.ts).
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.SALES)
  @Patch(':product_id/accessories/:accessory_id/variants')
  @ApiOperation({ summary: 'Update accessory variant stock' })
  @ApiParam({ name: 'product_id', required: true })
  @ApiParam({ name: 'accessory_id', required: true })
  @ApiBody({
    type: UpdateAccessoryVariantStockDto,
  })
  async updateAccessoryVariantStock(
    @Param('product_id') product_id: Types.ObjectId,
    @Param('accessory_id') accessory_id: Types.ObjectId,
    @Body() body: UpdateAccessoryVariantStockDto,
    @Req() req: any,
  ) {
    return this.productService.updateAccessoryVariantStockForVendor(
      { ...body, accessory_id, product_id },
      req.business?.id,
    );
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.SALES)
  @Patch(':product_id/fabrics/:fabric_id/stock')
  @ApiOperation({ summary: 'Update fabric yard length stock' })
  async updateFabricStock(
    @Param() params: FabricParamDto,
    @Body() body: UpdateFabricStockDto,
    @Req() req: any,
  ) {
    const { product_id, fabric_id } = params;
    return this.productService.updateFabricStockForVendor(
      String(product_id),
      String(fabric_id),
      body.new_yard_length,
      req.business?.id,
    );
  }
  @UseInterceptors(ListingPriceInterceptor)
  @Public()
  @Get()
  @ApiOkResponse({ type: ProductListResponseDto })
  @ApiOperation({
    summary: 'Get all products with pagination and optional filters/search',
    description: 'Public endpoint. Returns only active products when no business context is present.',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    description: 'Page number',
    type: Number,
  })
  @ApiQuery({
    name: 'size',
    required: false,
    description: 'Number of items per page',
    type: Number,
  })
  @ApiQuery({
    name: 'kind',
    required: false,
    description:
      'Filter by product kind (clothing, accessory, fabric), sort and pagination',
    type: String,
  })
  @ApiQuery({
    name: 'search',
    required: false,
    description: 'Search by product name or title',
    type: String,
  })
  @ApiResponse({
    status: 200,
    description: 'Paginated list of products',
  })
  async findAll(@Query() query: FindAllProductsDto) {
    const { page, size, kind, search, status, sortBy, order, business_id } =
      query;
    return this.productService.findAll(query);
  }
  @Get('by-vendor')
  @Roles(UserType.VENDOR)
  @ApiOperation({
    summary:
      'Get all products by vendor with optional kind filter and pagination',
  })
  @ApiQuery({
    name: 'kind',
    required: false,
    description: 'Filter by product kind (clothing, fabric, accessory)',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    description: 'Page number',
    type: Number,
  })
  @ApiQuery({
    name: 'size',
    required: false,
    description: 'Page size',
    type: Number,
  })
  @ApiResponse({
    status: 200,
    description: 'Paginated list of products',
    type: Object,
  })
  async findByVendor(
    @Req() req: any,
    @Query('kind') kind: string,
    @Query('page') page = 1,
    @Query('size') size = 10,
    @Query('search') search?: string,
    @Query('sortBy') sortBy?: string,
    @Query('order') order?: string,
  ) {
    const businessId = req.business?.id || req.business?._id;
    if (!businessId) {
      throw new BadRequestException('Vendor business ID is missing from your session. Make sure you are logged in as a Vendor.');
    }

    return this.productService.findByVendor(
      businessId.toString(),
      kind,
      Number(page),
      Number(size),
      { search, sortBy, order },
    );
  }
  @Public()
  @Get(':id')
  @ApiOperation({ summary: 'Get product by ID (Public)' })
  @ApiParam({ name: 'id', description: 'Product ID' })
  @ApiResponse({
    status: 200,
    description: 'Product found',
  })
  @ApiResponse({ status: 404, description: 'Product not found' })
  @ApiQuery({
    name: 'preview',
    required: false,
    description:
      'A preview token from POST /products/:id/preview-link: shows the listing even when it is not live',
  })
  async findById(@Param('id') id: string, @Query('preview') preview?: string) {
    return this.productService.findByIdWithAvailability(id, preview);
  }

  @Post(':id/preview-link')
  @Roles(UserType.VENDOR)
  @ApiOperation({
    summary:
      'A 30-minute link token to view one of your listings on the shop, live or not',
  })
  async createPreviewLink(@Param('id') id: string, @Req() req: any) {
    return {
      message: 'Preview link ready',
      data: await this.productService.createPreviewLink(id, req.business?.id),
    };
  }

  @Get(':id/manage')
  @Roles(UserType.VENDOR)
  @ApiOperation({
    summary: "One of your store's listings, live or not (for editing)",
    description:
      'GET /products/:id is the shop view and 404s drafts and listings in review; vendor editors load from here.',
  })
  async findOwn(@Param('id') id: string, @Req() req: any) {
    return this.productService.findOwnForVendor(id, req.business?.id);
  }

  @Delete(':id')
  @Roles(UserType.VENDOR, UserType.ADMIN)
  @VendorRoles(...vendorRolesFor('products.manage'))
  @ApiOperation({ summary: 'Delete a product by ID' })
  @ApiParam({ name: 'id', description: 'Product ID' })
  @ApiResponse({ status: 200, description: 'Product deleted successfully' })
  @ApiResponse({ status: 404, description: 'Product not found' })
  async delete(@Param('id') id: string, @Req() req: any) {
    // `req.user.type`, not `user_type`: the User schema field is `type` (see
    // ums/schemas/user.schema) and RolesGuard attaches the document as-is.
    // `user_type` was the only reference to that name in the codebase and
    // always read undefined, so delete() matched neither of its branches and
    // 404'd every caller, admin and vendor alike.
    await this.productService.delete(
      id,
      req.user.id,
      req.user.type,
      req.business?.id,
    );
    return { message: 'Product deleted successfully' };
  }
  @Post(':id/rate')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Rate a product (1–5 stars)' })
  async rateProduct(
    @Param('id') id: string,
    @Body() dto: RateProductDto,
    @Req() req,
  ) {
    const userId = req.user.id;
    const product = await this.productService.rateProduct(
      id,
      userId,
      dto.value,
      dto.comment,
    );
    return {
      message: 'Product rated successfully',
      data: product.toJSON(),
    };
  }

  // ✅ Get Rating Summary for a Product
  @Public()
  @Get(':id/ratings')
  @ApiOperation({ summary: 'Get product rating summary and reviews (Public)' })
  async getProductRatings(@Param('id') id: string) {
    const ratingSummary = await this.productService.getProductRating(id);
    return {
      message: 'Product ratings fetched successfully',
      data: ratingSummary,
    };
  }

  @Public()
  @Get('ratings/vendor')
  @ApiOperation({
    summary: 'Get all reviews for a vendor (Public). Pass business_id query param.',
  })
  @ApiQuery({ name: 'business_id', required: false, type: String, description: 'Vendor business ID (required for customers)' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'size', required: false, type: Number })
  @ApiQuery({
    name: 'sort',
    required: false,
    enum: ['recent', 'highest', 'lowest'],
  })
  async getVendorReviews(
    @Req() req: any,
    @Query('business_id') businessId?: string,
    @Query('page') page?: number,
    @Query('size') size?: number,
    @Query('sort') sort?: 'recent' | 'highest' | 'lowest',
  ) {
    // Vendors use their own business; customers must pass business_id
    const resolvedBusinessId = req.business?.id || businessId;
    if (!resolvedBusinessId) {
      throw new BadRequestException('business_id query parameter is required');
    }

    const reviews = await this.productService.getVendorReviews(
      resolvedBusinessId,
      page || 1,
      size || 20,
      sort || 'recent',
    );
    return {
      message: 'Vendor reviews fetched successfully',
      data: reviews,
    };
  }
  @Roles(UserType.CUSTOMER)
  @Post(':id/wishlist')
  async toggleWishlist(@Param('id') id: string, @Req() req: any) {
    const result = await this.productService.toggleWishlist(req.user.id, id);
    return result;
  }

  @Roles(UserType.CUSTOMER)
  @UseInterceptors(ListingPriceInterceptor)
  @Get('wishlist/customizable')
  @ApiOperation({
    summary: 'Get customizable clothing items from wishlist (for Use Fabric modal)',
  })
  @ApiResponse({
    status: 200,
    description: 'List of customizable clothing products from wishlist',
  })
  async getCustomizableWishlist(@Req() req: any) {
    return this.productService.getCustomizableWishlist(req.user.id);
  }

  @Roles(UserType.CUSTOMER)
  @Get('/trending/week')
  @ApiOkResponse({
    description: 'Trending products this week',
    schema: {
      example: [
        {
          id: '690f834c4d38e9188cc62f1a',
          kind: 'clothing',
          base_price: 616320,
          average_rating: 4.8,
          business: {
            _id: '69049d408ac6f362e6cf2cfa',
            business_name: 'Qlozet Fashion',
            business_logo_url: 'https://res.cloudinary.com/.../logo.png',
          },
          createdAt: '2025-11-08T17:52:12.060Z',
        },
      ],
    },
  })
  async getTrendingProductsThisWeek() {
    return this.productService.getTrendingProductsThisWeek();
  }

  // Activate, archive or delete several products at once (Products tables).
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.SALES)
  @Post('bulk')
  @ApiOperation({ summary: 'Activate, archive or delete several products at once' })
  async bulkAction(@Body() dto: BulkProductActionDto, @Req() req: any) {
    return this.productService.bulkAction(
      req.business.id,
      dto.product_ids,
      dto.action,
    );
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.SALES)
  @Patch(':product_id/status')
  async updateStatus(
    @Param('product_id') productId: string,
    @Body() dto: UpdateStatusDto,
    @Req() req: any,
  ) {
    return this.productService.updateStatus(
      productId,
      req.business.id,
      dto.status,
    );
  }

  // Schedule automatic activation
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS)
  @Patch(':product_id/schedule-activation')
  async scheduleActivation(
    @Param('product_id') productId: string,
    @Body() dto: ScheduleActivationDto,
    @Req() req: any,
  ) {
    return this.productService.scheduleActivation(
      productId,
      req.business.id,
      new Date(dto.activation_date),
    );
  }
}
