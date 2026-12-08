import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { JwtService } from '@nestjs/jwt';
import { PlatformController } from './platform.controller';
import { PublicConfigController } from './public-config.controller';
import { PlatformService } from './platform.service';
import { PlatformSettings, PlatformSettingsSchema } from './schema/platformSettings.schema';
import { SettingsChange, SettingsChangeSchema } from './schema/settings-change.schema';

// Import modules for controller dependencies
import { UmsModule } from '../ums/ums.module';
import { CurrencyModule } from '../currency/currency.module';
import { TicketModule } from '../ticket/ticket.module';
import { BusinessModule } from '../business/business.module';
import { OrdersModule } from '../orders/orders.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { ProductModule } from '../products/products.module';
import { WalletsModule } from '../wallets/wallets.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: PlatformSettings.name, schema: PlatformSettingsSchema },
      { name: SettingsChange.name, schema: SettingsChangeSchema },
    ]),
    forwardRef(() => UmsModule),  // forwardRef: UmsModule ↔ PlatformModule circular
    CurrencyModule,     // provides CurrencyService (needed by PlatformService)
    TicketModule,       // provides TicketService (needed by PlatformController)
    BusinessModule,     // provides BusinessService (needed by PlatformController)
    forwardRef(() => OrdersModule),  // forwardRef: OrdersModule → PaymentModule → PlatformModule
    TransactionsModule,  // provides TransactionService (vendor ledger for the admin console)
    ProductModule,      // provides ProductService (product notes / escalation resolve the vendor)
    forwardRef(() => WalletsModule), // provides WalletsService (admin vendor wallet); WalletsModule imports this module back
  ],
  controllers: [PlatformController, PublicConfigController],
  providers: [PlatformService, JwtService],
  exports: [PlatformService, MongooseModule],
})
export class PlatformModule {}
