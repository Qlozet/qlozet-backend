import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Types } from 'mongoose';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserType } from '../ums/schemas';
import { SubaccountService } from './subaccounts.service';

/**
 * Admin tools for split-payment subaccounts. Stores normally get theirs when
 * they link a bank; these set up stores that linked before split payments
 * existed, or repair one whose setup failed.
 */
@ApiTags('Admin')
@Controller('admin/payments/subaccounts')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
export class SubaccountsController {
  constructor(private readonly subaccounts: SubaccountService) {}

  @Get('readiness')
  @Roles(UserType.PLATFORM)
  @ApiOperation({
    summary: 'How many stores could still sell in split mode',
    description:
      "Of the stores that can sell now (approved or verified, active): `ready` have a working Flutterwave subaccount, `backup_ready` also have Paystack's. The rest would stop taking orders in split mode; `stores` lists up to 50 of them with the reason (no_bank, setup_failed, waiting). Also returns the current `settlement_mode`.",
  })
  async readiness() {
    return this.subaccounts.readiness();
  }

  @Post('sync')
  @Roles(UserType.PLATFORM)
  @ApiOperation({
    summary: 'Set up split-payment subaccounts for stores that need them',
    description:
      'Creates or repairs the Flutterwave and Paystack subaccounts of up to `limit` stores that have a payout bank but no working subaccount. Call again while `remaining` is above 0.',
  })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  async syncPending(@Query('limit') limit?: string) {
    const n = limit ? Number(limit) : 50;
    if (!Number.isFinite(n) || n < 1)
      throw new BadRequestException('limit must be a positive number');
    return this.subaccounts.syncPending(n);
  }

  @Post(':businessId/sync')
  @Roles(UserType.PLATFORM)
  @ApiOperation({
    summary: "Set up or repair one store's split-payment subaccounts",
  })
  @ApiParam({ name: 'businessId', description: 'Business ID', type: String })
  async syncOne(@Param('businessId') businessId: string) {
    if (!Types.ObjectId.isValid(businessId))
      throw new BadRequestException('Invalid business id');
    return this.subaccounts.syncForBusiness(businessId);
  }
}
