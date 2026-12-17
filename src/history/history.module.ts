import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionModule } from '../auth/session.module.js';
import { CashOut, CashOutSchema } from '../credit/schemas/cash-out.schema.js';
import { ComplaintModelsModule } from '../complaints/complaint-models.module.js';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { Customer, CustomerSchema } from '../customer/schemas/customer.schema.js';
import { Payment, PaymentSchema } from '../payments/schemas/payment.schema.js';
import { Withdrawal, WithdrawalSchema } from '../payments/schemas/withdrawal.schema.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { Shop, ShopSchema } from '../shop/schemas/shop.schema.js';
import { Transaction, TransactionSchema } from '../transaction/schemas/transaction.schema.js';
import { CustomerHistoryController, ShopHistoryController } from './history.controller.js';
import { HistoryService } from './history.service.js';
import { RecordDetailsService } from './record-details.service.js';

/** The History tabs of the shop and customer apps. */
@Module({
  imports: [
    ConfigModule,
    SessionModule,
    CustomerAppModelsModule,
    ComplaintModelsModule,
    MongooseModule.forFeature([
      { name: Customer.name, schema: CustomerSchema },
      { name: Shop.name, schema: ShopSchema },
      { name: Transaction.name, schema: TransactionSchema },
      { name: Withdrawal.name, schema: WithdrawalSchema },
      { name: CashOut.name, schema: CashOutSchema },
      { name: Payment.name, schema: PaymentSchema },
    ]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ secret: config.getOrThrow<string>('JWT_SECRET') }),
    }),
  ],
  controllers: [ShopHistoryController, CustomerHistoryController],
  providers: [HistoryService, RecordDetailsService, JwtAuthGuard, CustomerJwtAuthGuard],
  exports: [RecordDetailsService],
})
export class HistoryModule {}
