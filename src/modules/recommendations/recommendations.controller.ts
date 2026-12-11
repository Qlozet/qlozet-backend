import {
  Controller,
  Get,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe, UseInterceptors
} from '@nestjs/common';
import { RecommendationsService } from './recommendations.service';
import { ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { JwtAuthGuard, RolesGuard } from 'src/common/guards';
import { Public } from 'src/common/decorators/public.decorator';
import { ListingPriceInterceptor } from '../products/listing-price.service';

@UseInterceptors(ListingPriceInterceptor)
@Controller('recommends')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@UsePipes(new ValidationPipe({ transform: true }))
export class RecommendationsController {
  constructor(
    private readonly recommendationsService: RecommendationsService,
  ) {}

  @Get('feed')
  @ApiQuery({ name: 'sessionId', required: false })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'budgetMax', required: false, type: Number })
  @ApiQuery({ name: 'deadlineDays', required: false, type: Number })
  @ApiQuery({ name: 'category', required: false })
  @ApiQuery({ name: 'gender', required: false })
  @ApiQuery({ name: 'userId', required: false })
  @ApiQuery({
    name: 'onSale',
    required: false,
    type: Boolean,
    description: "Only products on sale (the listing's on_sale rule), still ranked for this shopper",
  })
  async getFeed(
    @Req() req: any,
    @Query('sessionId') sessionId?: string,
    @Query('limit') limit: number = 30,
    @Query('budgetMax') budgetMax?: number,
    @Query('deadlineDays') deadlineDays?: number,
    @Query('category') category?: string,
    @Query('gender') gender?: string,
    @Query('userId') userId?: string,
    @Query('onSale') onSale?: string,
  ) {
    // Prefer the authenticated user; fall back to an explicit query param.
    const uid = req.user?.id ?? userId;
    if (!uid) {
      return { error: 'userId required' };
    }

    return this.recommendationsService.getHomeFeed({
      userId: uid,
      sessionId,
      limit: Number(limit),
      budgetMax: budgetMax ? Number(budgetMax) : undefined,
      deadlineDays: deadlineDays ? Number(deadlineDays) : undefined,
      category,
      gender,
      onSale: onSale === 'true' || onSale === '1',
    });
  }

  /** "Fits your measurements" on the shop's For You page. */
  @Get('fits-me')
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async getFitsMe(@Req() req: any, @Query('limit') limit: number = 24) {
    const uid = req.user?.id;
    if (!uid) {
      return { items: [] };
    }
    return this.recommendationsService.getFitsMeFeed({
      userId: uid,
      limit: Math.min(Math.max(Number(limit) || 24, 1), 60),
    });
  }

  @Get('vendors')
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'productsPerVendor', required: false, type: Number })
  @ApiQuery({ name: 'userId', required: false })
  async getVendorFeed(
    @Req() req: any,
    @Query('limit') limit: number = 10,
    @Query('productsPerVendor') productsPerVendor: number = 3,
    @Query('userId') userId?: string,
  ) {
    const uid = req.user?.id ?? userId;
    if (!uid) {
      return { error: 'userId required' };
    }

    return this.recommendationsService.getVendorFeed({
      userId: uid,
      limit: Number(limit),
      productsPerVendor: Number(productsPerVendor),
    });
  }

  @Public()
  @Get('trending')
  async getTrending(@Query('limit') limit: number = 30) {
    return this.recommendationsService.getTrendingFeed({
      limit: Number(limit),
    });
  }
  @Public()
  @Get('new')
  async getNewArrivals(
    @Query('limit') limit: number = 30,
    @Query('days') days: number = 30,
  ) {
    return this.recommendationsService.getNewArrivalsFeed({
      limit: Number(limit),
      days: Number(days),
    });
  }

  // Product page rows: open to signed-out shoppers (guest browsing).
  @Public()
  @Get('bought-together')
  @ApiQuery({ name: 'itemId', required: true })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async getBoughtTogether(
    @Query('itemId') itemId: string,
    @Query('limit') limit: number = 10,
  ) {
    if (!itemId) {
      return { error: 'itemId required' };
    }

    return this.recommendationsService.getBoughtTogether({
      itemId,
      limit: Number(limit),
    });
  }

  @Public()
  @Get('complete-look')
  @ApiQuery({ name: 'itemIds', required: true })
  @ApiQuery({ name: 'userId', required: false })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async getCompleteTheLook(
    @Req() req: any,
    @Query('itemIds') itemIds: string,
    @Query('userId') userId?: string,
    @Query('limit') limit: number = 10,
  ) {
    if (!itemIds) {
      return { error: 'itemIds required' };
    }

    const itemIdArray = itemIds.split(',').map((id) => id.trim());

    return this.recommendationsService.getCompleteTheLook({
      itemIds: itemIdArray,
      userId: req.user?.id ?? userId,
      limit: Number(limit),
    });
  }
}
