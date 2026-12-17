import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserType } from '../ums/schemas';
import { TransactionService } from '../transactions/transactions.service';
import { FloatService } from '../payment/float.service';

/**
 * Refunds a split-paid card could not take (the card was closed, the refund
 * was refused, or it was more than the charge). With split payments Qlozet
 * never holds shoppers' money in a wallet, so these are paid by bank transfer
 * by hand and marked paid here.
 */
@ApiTags('Admin')
@Controller('admin/payments/refunds')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ManualRefundsController {
  constructor(
    private readonly transactions: TransactionService,
    private readonly floatService: FloatService,
  ) {}

  @Get('float')
  @Roles(UserType.PLATFORM)
  @ApiOperation({
    summary: "Qlozet's provider balances for paying refunds",
    description:
      "With split payments a refund is paid from Qlozet's own Flutterwave or Paystack balance until the store repays it. `low` lists providers under the minimum.",
  })
  async floatCheck() {
    return this.floatService.check();
  }

  @Get()
  @Roles(UserType.PLATFORM)
  @ApiOperation({ summary: 'Refunds waiting to be paid by bank transfer' })
  @ApiQuery({ name: 'status', required: false, enum: ['pending', 'paid'] })
  async list(@Query('status') status?: string) {
    if (status && status !== 'pending' && status !== 'paid')
      throw new BadRequestException("status must be 'pending' or 'paid'");
    const rows = await this.transactions.manualRefunds(
      (status as any) || 'pending',
    );
    return { data: rows };
  }

  @Patch(':reference/paid')
  @Roles(UserType.PLATFORM)
  @ApiOperation({
    summary: 'Mark a held refund as paid by bank transfer',
    description:
      'Say which account it went to, or the transfer reference, in `note`.',
  })
  async markPaid(
    @Param('reference') reference: string,
    @Body() body: { note?: string },
    @Req() req: any,
  ) {
    const note =
      typeof body?.note === 'string'
        ? body.note.trim().slice(0, 500)
        : undefined;
    if (!note)
      throw new BadRequestException(
        'Add a note: the account paid or the transfer reference.',
      );
    const by = {
      id: req.user?.id,
      name:
        [req.user?.first_name, req.user?.last_name].filter(Boolean).join(' ') ||
        undefined,
    };
    const tx = await this.transactions.markManualRefundPaid(
      reference,
      by,
      note,
    );
    return { message: 'Refund marked as paid.', data: tx };
  }
}
