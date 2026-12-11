import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ConfigModule } from '@nestjs/config';
import { MailerModule } from '@nestjs-modules/mailer';
import { HandlebarsAdapter } from '@nestjs-modules/mailer/dist/adapters/handlebars.adapter';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { AuthModule } from './modules/auth/auth.module';
import { DatabaseModule } from './database/database.module';
import { APP_GUARD } from '@nestjs/core';
import { ConsoleAccessGuard, JwtAuthGuard } from './common/guards';
import { MongooseModule } from '@nestjs/mongoose';
import { User, UserSchema } from './modules/ums/schemas/user.schema';
import { Role, RoleSchema } from './modules/ums/schemas/role.schema';
import { Permission, PermissionSchema } from './modules/ums/schemas/permission.schema';
import { join } from 'path';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { PushModule } from './modules/push/push.module';
import { ProductModule } from './modules/products/products.module';
import { UmsModule } from './modules/ums/ums.module';
import { CloudinaryModule } from './modules/cloudinary/cloudinary.module';
import { BusinessModule } from './modules/business/business.module';
import { AssistantModule } from './modules/assistant/assistant.module';
import { TransactionsModule } from './modules/transactions/transactions.module';
import { CartModule } from './modules/cart/cart.module';
import { OrdersModule } from './modules/orders/orders.module';
import { WebhookModule } from './modules/webhook/webhook.module';
import { WalletsModule } from './modules/wallets/wallets.module';
import { MeasurementModule } from './modules/measurement/measurement.module';
import { LogisticsModule } from './modules/logistics/logistics.module';
import { TicketModule } from './modules/ticket/ticket.module';
import { PlatformModule } from './modules/platform/platform.module';
import { CurrencyModule } from './modules/currency/currency.module';
import { ScheduleModule } from '@nestjs/schedule';
import { BullModule } from '@nestjs/bullmq';
import { RecommendationsModule } from './modules/recommendations/recommendations.module';
import { DisputesModule } from './modules/disputes/disputes.module';
import { ReturnsModule } from './modules/returns/returns.module';
import { WaitlistModule } from './modules/waitlist/waitlist.module';
import { BespokeModule } from './modules/bespoke/bespoke.module';
import { HelpCenterModule } from './modules/help-center/help-center.module';
import { QoreIdModule } from './modules/qoreid/qoreid.module';
import { MessagingModule } from './modules/messaging/messaging.module';
import { PaymentProvidersModule } from './modules/payment-providers/payment-providers.module';
import { FabricReservationModule } from './modules/fabric-reservation/fabric-reservation.module';
import { StyleLibraryModule } from './modules/style-library/style-library.module';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TaxonomyModule } from './modules/taxonomy/taxonomy.module';
import { SizeGuideModule } from './modules/size-guide/size-guide.module';
import { ActivityModule } from './modules/activity/activity.module';
import { ListingPriceModule } from './modules/products/listing-price.service';
import { OnApplicationShutdown } from '@nestjs/common';
import { closeSharedRedis, sharedRedis } from './common/redis/shared-redis';

@Module({
  imports: [
    // The root-level ConsoleAccessGuard reads users and roles; register the
    // models here rather than relying on what an imported module re-exports.
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: Role.name, schema: RoleSchema },
      { name: Permission.name, schema: PermissionSchema },
    ]),
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    // One shared connection for all queues (see shared-redis.ts).
    BullModule.forRootAsync({
      useFactory: () => ({ connection: sharedRedis() }),
    }),

    ScheduleModule.forRoot({}),
    EventEmitterModule.forRoot(),
    // Per client address. The vendor dashboard alone makes ~25 requests as it
    // opens, and many Nigerian phones share one carrier address, so the old
    // 3/s and 20/10s refused normal use. Sign-in, codes and uploads keep
    // their own strict @Throttle limits.
    ThrottlerModule.forRoot([
      {
        name: 'short',
        ttl: 1000,   // 1 second
        limit: 15,
      },
      {
        name: 'medium',
        ttl: 10000,  // 10 seconds
        limit: 120,
      },
      {
        name: 'long',
        ttl: 60000,  // 1 minute
        limit: 400,
      },
    ]),
    MailerModule.forRoot({
      transport: {
        host: process.env.MAIL_HOST,
        port: parseInt(process.env.MAIL_PORT || '587'),
        secure: process.env.MAIL_PORT === '465', // true for 465, false for other ports
        auth: {
          user: process.env.MAIL_USERNAME,
          pass: process.env.MAIL_PASSWORD,
        },
      },
      defaults: {
        from: process.env.MAIL_SENDER,
      },
      template: {
        dir: join(process.cwd(), 'src/modules/notifications/mail'),
        adapter: new HandlebarsAdapter(),
        options: {
          partialsDir: join(__dirname, 'templates/partials'),
          strict: true,
        },
      },
    }),
    DatabaseModule,
    AuthModule,
    ProductModule,
    NotificationsModule,
    PushModule,
    UmsModule,
    CloudinaryModule,
    BusinessModule,
    TransactionsModule,
    CartModule,
    OrdersModule,
    WebhookModule,
    MeasurementModule,
    WalletsModule,
    LogisticsModule,
    TicketModule,
    PlatformModule,
    RecommendationsModule,
    WaitlistModule,
    BespokeModule,
    HelpCenterModule,
    QoreIdModule,
    MessagingModule,
    PaymentProvidersModule,
    FabricReservationModule,
    CurrencyModule,
    StyleLibraryModule,
    TaxonomyModule,
    SizeGuideModule,
    // Admin activity log: records every staff change (global interceptor).
    ActivityModule,
    // listing_price on shop cards (products/listing-price.service.ts).
    ListingPriceModule,
    DisputesModule,
    ReturnsModule,
    AssistantModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    // After the JWT guard: enforces the admin console's permission grid for
    // staff accounts and keeps customers and vendors out of /admin.
    {
      provide: APP_GUARD,
      useClass: ConsoleAccessGuard,
    },
  ],
})
export class AppModule implements OnApplicationShutdown {
  async onApplicationShutdown() {
    await closeSharedRedis();
  }
}
