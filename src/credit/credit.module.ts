import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionModule } from '../auth/session.module.js';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { KycGate } from '../kyc/kyc.gate.js';
import { KycModelsModule } from '../kyc/kyc-models.module.js';
import { CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { Customer, CustomerSchema } from '../customer/schemas/customer.schema.js';
import { FirebaseModule } from '../firebase/firebase.module.js';
import { CreditCycleModule } from '../score/credit-cycle.module.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { Shop, ShopSchema } from '../shop/schemas/shop.schema.js';
import { Transaction, TransactionSchema } from '../transaction/schemas/transaction.schema.js';
import { AdminKeyGuard } from './admin-key.guard.js';
import { CashOutService } from './cash-out.service.js';
import { AdminCreditController, CustomerCreditController } from './credit.controller.js';
import { InterestService } from './interest.service.js';
import { Withdrawal, WithdrawalSchema } from '../payments/schemas/withdrawal.schema.js';
import { CashOut, CashOutSchema } from './schemas/cash-out.schema.js';

/** Kaapy credit: monthly interest, shop cash-outs, Kaapy debts and the admin routes. */
@Module({
  imports: [
    ConfigModule,
    SessionModule,
    FirebaseModule,
    CreditCycleModule,
    CustomerAppModelsModule,
    KycModelsModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_SECRET'),
      }),
    }),
    MongooseModule.forFeature([
      { name: Customer.name, schema: CustomerSchema },
      { name: Shop.name, schema: ShopSchema },
      { name: Transaction.name, schema: TransactionSchema },
      { name: CashOut.name, schema: CashOutSchema },
      { name: Withdrawal.name, schema: WithdrawalSchema },
    ]),
  ],
  controllers: [CustomerCreditController, AdminCreditController],
  providers: [CashOutService, InterestService, KycGate, AdminKeyGuard, JwtAuthGuard, CustomerJwtAuthGuard],
})
export class CreditModule {}
