import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionModule } from '../auth/session.module.js';
import { AdminKeyGuard } from '../credit/admin-key.guard.js';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { Customer, CustomerSchema } from '../customer/schemas/customer.schema.js';
import { Transaction, TransactionSchema } from '../transaction/schemas/transaction.schema.js';
import { ScoreEvent, ScoreEventSchema, ScoreStatement, ScoreStatementSchema } from './schemas/score.schema.js';
import { AdminScoreController, CustomerScoreController } from './score.controller.js';
import { CreditCycleModule } from './credit-cycle.module.js';
import { ScoreService } from './score.service.js';

/** Kaapy score: monthly statements, reviews and the score history. */
@Module({
  imports: [
    ConfigModule,
    SessionModule,
    CustomerAppModelsModule,
    CreditCycleModule,
    MongooseModule.forFeature([
      { name: Customer.name, schema: CustomerSchema },
      { name: Transaction.name, schema: TransactionSchema },
      { name: ScoreStatement.name, schema: ScoreStatementSchema },
      { name: ScoreEvent.name, schema: ScoreEventSchema },
    ]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ secret: config.getOrThrow<string>('JWT_SECRET') }),
    }),
  ],
  controllers: [CustomerScoreController, AdminScoreController],
  providers: [ScoreService, AdminKeyGuard, CustomerJwtAuthGuard],
  exports: [ScoreService, CreditCycleModule],
})
export class ScoreModule {}
