import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionModule } from '../auth/session.module.js';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { Customer, CustomerSchema } from '../customer/schemas/customer.schema.js';
import { FirebaseModule } from '../firebase/firebase.module.js';
import { CreditCycleModule } from '../score/credit-cycle.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { Shop, ShopSchema } from '../shop/schemas/shop.schema.js';
import { NotificationEmailService } from './notification-email.service.js';
import { NotificationService } from './notification.service.js';
import { Transaction, TransactionSchema } from './schemas/transaction.schema.js';
import { TransactionController } from './transaction.controller.js';
import { TransactionService } from './transaction.service.js';

@Module({
  imports: [
    ConfigModule,
    RedisModule,
    SessionModule,
    FirebaseModule,
    CreditCycleModule,
    CustomerAppModelsModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_SECRET'),
      }),
    }),
    MongooseModule.forFeature([
      { name: Transaction.name, schema: TransactionSchema },
      { name: Customer.name, schema: CustomerSchema },
      { name: Shop.name, schema: ShopSchema },
    ]),
  ],
  controllers: [TransactionController],
  providers: [TransactionService, NotificationService, NotificationEmailService, JwtAuthGuard],
})
export class TransactionModule {}
