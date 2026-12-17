import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionModule } from '../auth/session.module.js';
import { AdminKeyGuard } from '../credit/admin-key.guard.js';
import { CashOut, CashOutSchema } from '../credit/schemas/cash-out.schema.js';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { Customer, CustomerSchema } from '../customer/schemas/customer.schema.js';
import { Shop, ShopSchema } from '../shop/schemas/shop.schema.js';
import { Transaction, TransactionSchema } from '../transaction/schemas/transaction.schema.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { ScoreModule } from '../score/score.module.js';
import { HistoryModule } from '../history/history.module.js';
import { AdminController } from './admin.controller.js';
import { AdminService } from './admin.service.js';

/** Read models and staff actions for the Kaapy admin panel (all behind ADMIN_API_KEY). */
@Module({
  imports: [
    ConfigModule,
    SessionModule,
    CustomerAppModelsModule,
    PaymentsModule,
    ScoreModule,
    HistoryModule,
    MongooseModule.forFeature([
      { name: Customer.name, schema: CustomerSchema },
      { name: Shop.name, schema: ShopSchema },
      { name: Transaction.name, schema: TransactionSchema },
      { name: CashOut.name, schema: CashOutSchema },
    ]),
  ],
  controllers: [AdminController],
  providers: [AdminService, AdminKeyGuard],
})
export class AdminModule {}
