// src/token/token.controller.ts
import {
  Controller,
  Post,
  Body,
  Get,
  UseGuards,
  Req,
  Param,
  BadRequestException,
} from '@nestjs/common';
import { TokenService } from './token.service';
import { PurchaseDto } from './dto/token.dto';
import { Roles } from 'src/common/decorators/roles.decorator';
import { VendorRoles } from 'src/common/decorators/vendor-roles.decorator';
import { UserType } from '../auth/dto/base-login.dto';
import { VendorRole } from '../ums/schemas/role.schema';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Public } from '../../common/decorators/public.decorator';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

@ApiTags('Tokens')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('token')
export class TokenController {
  constructor(private readonly service: TokenService) {}

  @Roles(UserType.VENDOR, UserType.CUSTOMER)
  @Get('balance')
  @ApiOperation({ summary: 'Get active token balance' })
  async getBalance(@Req() req: any) {
    const business = req.business?.id;
    const customer = req.user?.id;
    const tokens = await this.service.balance(business, customer);
    return { tokens };
  }

  // Public: the shop shows the packs before sign-in too.
  @Public()
  @Get('packs')
  @ApiOperation({ summary: 'Token packs on sale (admin-set), with how many AI designs each covers' })
  async packs() {
    return this.service.packs();
  }

  @Post('customer/checkout')
  @ApiOperation({
    summary: 'Buy a token pack by card',
    description:
      'Starts a card payment for the pack. Send the person to `authorization_url`; on return call GET /token/checkout/:reference. Tokens land once the payment is confirmed.',
  })
  async customerCheckout(@Body() dto: PurchaseDto, @Req() req: any) {
    if (!dto.pack_id) throw new BadRequestException('Choose a token pack.');
    return this.service.startCardPurchase(dto.pack_id, { customer: req.user.id }, req.user.email);
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER)
  @Post('vendor/checkout')
  @ApiOperation({ summary: 'Buy a token pack by card for the store' })
  async vendorCheckout(@Body() dto: PurchaseDto, @Req() req: any) {
    if (!dto.pack_id) throw new BadRequestException('Choose a token pack.');
    return this.service.startCardPurchase(dto.pack_id, { business: req.business.id }, req.user.email);
  }

  @Roles(UserType.VENDOR, UserType.CUSTOMER)
  @Get('checkout/:reference')
  @ApiOperation({ summary: 'Check a card token purchase and give the tokens once it is paid' })
  async checkoutStatus(@Param('reference') reference: string, @Req() req: any) {
    return this.service.confirmCardPurchase(reference, {
      customer: req.business ? undefined : req.user?.id,
      business: req.business?.id,
    });
  }

  @Post('customer/purchase')
  @ApiOperation({ summary: 'Buy a token pack (pack_id) for a customer, from the wallet' })
  async customerPurchase(@Body() dto: PurchaseDto, @Req() req: any) {
    return this.service.purchase(dto.amount, undefined, req.user.id, dto.pack_id);
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER)
  @Post('vendor/purchase')
  @ApiOperation({ summary: 'Purchase tokens for vendor business' })
  async VendorPurchase(@Body() dto: PurchaseDto, @Req() req: any) {
    return this.service.purchase(dto.amount, req.business.id, undefined, dto.pack_id);
  }
}
