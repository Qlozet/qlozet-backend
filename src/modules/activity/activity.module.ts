import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';
import { ActivityEntry, ActivityEntrySchema } from './activity-entry.schema';
import { ActivityService } from './activity.service';
import { ActivityController } from './activity.controller';
import { ActivityInterceptor } from './activity.interceptor';
import { Business, BusinessSchema } from '../business/schemas/business.schema';
import { Product, ProductSchema } from '../products/schemas/product.schema';
import { User, UserSchema } from '../ums/schemas/user.schema';
import { Ticket, TicketSchema } from '../ticket/schema/ticket.schema';

/** The admin activity log: a global interceptor that records, and a read-only API. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ActivityEntry.name, schema: ActivityEntrySchema },
      { name: Business.name, schema: BusinessSchema },
      { name: Product.name, schema: ProductSchema },
      { name: User.name, schema: UserSchema },
      { name: Ticket.name, schema: TicketSchema },
    ]),
  ],
  controllers: [ActivityController],
  providers: [
    ActivityService,
    { provide: APP_INTERCEPTOR, useClass: ActivityInterceptor },
  ],
})
export class ActivityModule {}
