import { Module, forwardRef } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { PaymentService } from './payment.service';
import { FlutterwaveService } from './flutterwave.service';
import { NairaGatewayService } from './naira-gateway.service';
import { SubaccountService } from './subaccounts.service';
import { SplitService } from './split.service';
import { DebtRecoveryService } from './debt-recovery.service';
import { FloatService } from './float.service';
import { SubaccountsController } from './subaccounts.controller';
import { TransactionsModule } from '../transactions/transactions.module';
import { PlatformModule } from '../platform/platform.module';
import { BusinessModule } from '../business/business.module';

@Module({
  imports: [
    HttpModule,
    TransactionsModule,
    forwardRef(() => PlatformModule),  // forwardRef: OrdersModule → PaymentModule → PlatformModule → OrdersModule
    BusinessModule,
  ],
  controllers: [SubaccountsController],
  providers: [PaymentService, FlutterwaveService, NairaGatewayService, SubaccountService, SplitService, DebtRecoveryService, FloatService],
  exports: [PaymentService, FlutterwaveService, NairaGatewayService, SubaccountService, SplitService, DebtRecoveryService, FloatService],
})
export class PaymentModule {}
