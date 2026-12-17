import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionModule } from '../auth/session.module.js';
import { AdminKeyGuard } from '../credit/admin-key.guard.js';
import { CashOut, CashOutSchema } from '../credit/schemas/cash-out.schema.js';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { KycGate } from '../kyc/kyc.gate.js';
import { KycModelsModule } from '../kyc/kyc-models.module.js';
import { CreditCycleModule } from '../score/credit-cycle.module.js';
import { CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { Customer, CustomerSchema } from '../customer/schemas/customer.schema.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { Shop, ShopSchema } from '../shop/schemas/shop.schema.js';
import { Transaction, TransactionSchema } from '../transaction/schemas/transaction.schema.js';
import { BankCrypto } from './bank-crypto.js';
import { IfscService } from './ifsc.service.js';
import {
  AdminPaymentsController,
  CustomerPaymentsController,
  RazorpayWebhookController,
  ShopWithdrawalsController,
} from './payments.controller.js';
import { PaymentsService } from './payments.service.js';
import { RazorpayClient } from './razorpay.client.js';
import { Payment, PaymentSchema } from './schemas/payment.schema.js';
import { Withdrawal, WithdrawalSchema } from './schemas/withdrawal.schema.js';
import { WithdrawalsService } from './withdrawals.service.js';

const models = MongooseModule.forFeature([
  { name: Customer.name, schema: CustomerSchema },
  { name: Shop.name, schema: ShopSchema },
  { name: Transaction.name, schema: TransactionSchema },
  { name: CashOut.name, schema: CashOutSchema },
  { name: Payment.name, schema: PaymentSchema },
  { name: Withdrawal.name, schema: WithdrawalSchema },
]);

/** Razorpay payments, the Kaapy wallet, shop bank details and withdrawals. */
@Module({
  imports: [
    ConfigModule,
    SessionModule,
    CustomerAppModelsModule,
    KycModelsModule,
    CreditCycleModule,
    models,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ secret: config.getOrThrow<string>('JWT_SECRET') }),
    }),
  ],
  controllers: [CustomerPaymentsController, RazorpayWebhookController, ShopWithdrawalsController, AdminPaymentsController],
  providers: [
    PaymentsService,
    WithdrawalsService,
    RazorpayClient,
    BankCrypto,
    IfscService,
    KycGate,
    AdminKeyGuard,
    JwtAuthGuard,
    CustomerJwtAuthGuard,
  ],
  exports: [PaymentsService, WithdrawalsService, models],
})
export class PaymentsModule {}
