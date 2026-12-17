import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { WalletsService } from './wallets.service';
import { WalletsController } from './wallets.controller';
import { Wallet, WalletSchema } from './schema/wallet.schema';
import { Token, TokenSchema, TokenTransaction, TokenTransactionSchema } from './schema/token.schema';
import { Business, BusinessSchema } from '../business/schemas/business.schema';
import { PlatformSettings, PlatformSettingsSchema } from '../platform/schema/platformSettings.schema';
import { Return, ReturnSchema } from '../returns/schemas/return.schema';
import { BusinessEarning, BusinessEarningSchema } from '../business/schemas/business-earnings.schema';
import { JwtService } from '@nestjs/jwt';
import { TokenService } from './token.service';
import { TokenController } from './token.controller';
import { ManualRefundsController } from './manual-refunds.controller';
import { AiUsage, AiUsageSchema } from './ai-usage.schema';
import { AiUsageService } from './ai-usage.service';

// Import modules instead of directly listing their services
import { TransactionsModule } from '../transactions/transactions.module';
import { PaymentModule } from '../payment/payment.module';
import { CurrencyModule } from '../currency/currency.module';
import { PlatformModule } from '../platform/platform.module';
import { PaymentProvidersModule } from '../payment-providers/payment-providers.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Wallet.name, schema: WalletSchema },
      { name: Token.name, schema: TokenSchema },
      { name: TokenTransaction.name, schema: TokenTransactionSchema },
      { name: Business.name, schema: BusinessSchema },
      { name: PlatformSettings.name, schema: PlatformSettingsSchema },
      // Withdrawal hold: money under an open return stays in the wallet.
      { name: Return.name, schema: ReturnSchema },
      { name: BusinessEarning.name, schema: BusinessEarningSchema },
      { name: AiUsage.name, schema: AiUsageSchema },
    ]),
    TransactionsModule,  // provides TransactionService
    PaymentModule,       // provides PaymentService
    CurrencyModule,      // provides CurrencyService
    PaymentProvidersModule, // provides StripeProvider (dollar refunds go back to the card)
    forwardRef(() => PlatformModule),      // forwardRef: avoids circular dep WalletsModule ↔ PlatformModule ↔ OrdersModule
  ],
  controllers: [WalletsController, TokenController, ManualRefundsController],
  providers: [
    WalletsService,
    JwtService,
    TokenService,
    AiUsageService,
  ],
  exports: [
    WalletsService,
    TokenService,
    AiUsageService,
    MongooseModule,
  ],
})
export class WalletsModule {}
