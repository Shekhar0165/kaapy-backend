import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionModule } from '../auth/session.module.js';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { FirebaseModule } from '../firebase/firebase.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { Shop, ShopSchema } from '../shop/schemas/shop.schema.js';
import { CreditReminderController, CreditReminderService } from './credit-reminder.js';
import { CustomerController } from './customer.controller.js';
import { CustomerService } from './customer.service.js';
import { Customer, CustomerSchema } from './schemas/customer.schema.js';

@Module({
  imports: [
    ConfigModule,
    SessionModule,
    CustomerAppModelsModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_SECRET'),
      }),
    }),
    FirebaseModule,
    RedisModule,
    MongooseModule.forFeature([
      { name: Customer.name, schema: CustomerSchema },
      { name: Shop.name, schema: ShopSchema },
    ]),
  ],
  controllers: [CustomerController, CreditReminderController],
  providers: [CustomerService, CreditReminderService, JwtAuthGuard],
})
export class CustomerModule {}
