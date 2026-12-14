import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { Customer, CustomerSchema } from '../customer/schemas/customer.schema.js';
import { FirebaseModule } from '../firebase/firebase.module.js';
import { CreditCycleService } from './credit-cycle.service.js';
import { CreditCycle, CreditCycleSchema, LimitEvent, LimitEventSchema } from './schemas/credit-cycle.schema.js';
import { ScoreEvent, ScoreEventSchema } from './schemas/score.schema.js';

/** Repayment cycles and the credit limit; used by entries, payments, cash-outs, the score review and admin. */
@Module({
  imports: [
    FirebaseModule,
    CustomerAppModelsModule,
    MongooseModule.forFeature([
      { name: CreditCycle.name, schema: CreditCycleSchema },
      { name: LimitEvent.name, schema: LimitEventSchema },
      { name: ScoreEvent.name, schema: ScoreEventSchema },
      { name: Customer.name, schema: CustomerSchema },
    ]),
  ],
  providers: [CreditCycleService],
  exports: [CreditCycleService],
})
export class CreditCycleModule {}
