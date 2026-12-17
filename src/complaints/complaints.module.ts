import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionModule } from '../auth/session.module.js';
import { AdminKeyGuard } from '../credit/admin-key.guard.js';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { Customer, CustomerSchema } from '../customer/schemas/customer.schema.js';
import { FirebaseModule } from '../firebase/firebase.module.js';
import { HistoryModule } from '../history/history.module.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { Shop, ShopSchema } from '../shop/schemas/shop.schema.js';
import { ComplaintModelsModule } from './complaint-models.module.js';
import { ComplaintNotifier } from './complaint-notifier.js';
import { AdminComplaintsController, CustomerComplaintsController, ShopComplaintsController } from './complaints.controller.js';
import { ComplaintsService } from './complaints.service.js';

/** Complaints about records: customers to shops or Kaapy, shops to Kaapy, and Kaapy staff handling them. */
@Module({
  imports: [
    ConfigModule,
    SessionModule,
    FirebaseModule,
    CustomerAppModelsModule,
    ComplaintModelsModule,
    HistoryModule,
    MongooseModule.forFeature([
      { name: Customer.name, schema: CustomerSchema },
      { name: Shop.name, schema: ShopSchema },
    ]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ secret: config.getOrThrow<string>('JWT_SECRET') }),
    }),
  ],
  controllers: [CustomerComplaintsController, ShopComplaintsController, AdminComplaintsController],
  providers: [ComplaintsService, ComplaintNotifier, JwtAuthGuard, CustomerJwtAuthGuard, AdminKeyGuard],
})
export class ComplaintsModule {}
