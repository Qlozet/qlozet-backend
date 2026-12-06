import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { WebhookService } from './webhook.service';
import { WebhookController } from './webhook.controller';
import { OrderTokenRewardCron } from './order-token-reward.cron';
import { JobStatusService } from '../measurement/job-status.service';
import { JobStatus, JobStatusSchema } from '../../common/schemas/job-status.schema';
import { BusinessEarning, BusinessEarningSchema } from '../business/schemas/business-earnings.schema';
import { PlatformSettings, PlatformSettingsSchema } from '../platform/schema/platformSettings.schema';
import { BespokeDesign, BespokeDesignSchema } from '../bespoke/schemas/bespoke-design.schema';
import { BespokeQuote, BespokeQuoteSchema } from '../bespoke/schemas/bespoke-quote.schema';
import { EventSchema } from '../recommendations/events/schemas/event.schema';
import {
  FabricReservation,
  FabricReservationSchema,
} from '../fabric-reservation/schemas/fabric-reservation.schema';
import {
  FabricClaim,
  FabricClaimSchema,
} from '../fabric-reservation/schemas/fabric-claim.schema';

// Import modules instead of directly listing their services
import { TransactionsModule } from '../transactions/transactions.module';
import { WalletsModule } from '../wallets/wallets.module';
import { BusinessModule } from '../business/business.module';
import { ProductModule } from '../products/products.module';
import { OrdersModule } from '../orders/orders.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PaymentModule } from '../payment/payment.module';
import { PaymentProvidersModule } from '../payment-providers/payment-providers.module';
import { TopUpReconcileCron } from './topup-reconcile.cron';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: JobStatus.name, schema: JobStatusSchema },
      { name: BusinessEarning.name, schema: BusinessEarningSchema },
      { name: PlatformSettings.name, schema: PlatformSettingsSchema },
      { name: BespokeDesign.name, schema: BespokeDesignSchema },
      { name: BespokeQuote.name, schema: BespokeQuoteSchema },
      { name: 'Event', schema: EventSchema }, // purchase-signal emission on finalisation
      // Reservation fee settlement (fee_paid) + claim settlement (paid)
      { name: FabricReservation.name, schema: FabricReservationSchema },
      { name: FabricClaim.name, schema: FabricClaimSchema },
    ]),
    TransactionsModule,  // provides TransactionService
    PaymentProvidersModule, // StripeProvider (webhook signature + events)
    WalletsModule,       // provides WalletsService, PaymentService, etc.
    BusinessModule,      // provides BusinessService
    ProductModule,       // provides ProductService
    OrdersModule,        // provides Order model (MongooseModule)
    NotificationsModule, // provides NotificationsService
    PaymentModule,       // provides PaymentService (verifyPaystackPayment)
  ],
  controllers: [WebhookController],
  providers: [
    WebhookService,
    JobStatusService,
    OrderTokenRewardCron, // order token reward after delivery + return window
    TopUpReconcileCron, // credits paid top-ups whose webhook/confirm never came
  ],
})
export class WebhookModule {}
