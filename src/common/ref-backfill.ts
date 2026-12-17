import { Injectable, Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { CashOut, CashOutDocument, CashOutSchema } from '../credit/schemas/cash-out.schema.js';
import { Payment, PaymentDocument, PaymentSchema } from '../payments/schemas/payment.schema.js';
import { Withdrawal, WithdrawalDocument, WithdrawalSchema } from '../payments/schemas/withdrawal.schema.js';
import { Transaction, TransactionDocument, TransactionSchema } from '../transaction/schemas/transaction.schema.js';
import { newRef, REF_INDEX_NAME, REF_INDEX_OPTIONS, type RefPrefix } from './ref.js';

const BATCH_SIZE = 500;
const DUPLICATE_KEY_ERROR = 11000;

type AnyModel = Model<TransactionDocument> | Model<PaymentDocument> | Model<WithdrawalDocument> | Model<CashOutDocument>;

/**
 * Gives a ref to every record saved before refs existed (khata entries,
 * online payments, withdrawals, cash-outs). Runs once when the app starts;
 * finds nothing to do after the first time.
 *
 * Safe with several app instances starting together: a ref is only set where
 * there is none yet (the filter), so whichever instance writes first wins and
 * the other's write matches nothing; the unique index rejects a duplicate ref.
 */
@Injectable()
export class RefBackfillService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RefBackfillService.name);

  constructor(
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(Payment.name) private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Withdrawal.name) private readonly withdrawalModel: Model<WithdrawalDocument>,
    @InjectModel(CashOut.name) private readonly cashOutModel: Model<CashOutDocument>,
  ) {}

  onApplicationBootstrap(): void {
    // In the background: the app starts serving at once.
    void this.run().catch((error: unknown) => this.logger.error(`Ref backfill failed: ${(error as Error).message}`));
  }

  /** Backfills all four collections; returns how many refs were set in each. */
  async run(): Promise<Record<string, number>> {
    const targets: [string, AnyModel, RefPrefix][] = [
      ['transactions', this.transactionModel, 'KP'],
      ['payments', this.paymentModel, 'KP'],
      ['withdrawals', this.withdrawalModel, 'WD'],
      ['cash_outs', this.cashOutModel, 'KP'],
    ];
    const counts: Record<string, number> = {};
    for (const [name, model, prefix] of targets) {
      await this.ensureIndex(model);
      counts[name] = await this.backfill(model, prefix);
      if (counts[name] > 0) this.logger.log(`Gave refs to ${counts[name]} ${name}`);
    }
    return counts;
  }

  /** The unique ref index, also where autoIndex is off (same spec as the schema: a no-op when it exists). */
  private async ensureIndex(model: AnyModel): Promise<void> {
    try {
      await model.collection.createIndex({ ref: 1 }, { ...REF_INDEX_OPTIONS, name: REF_INDEX_NAME });
    } catch (error) {
      this.logger.warn(`Could not create ${model.collection.collectionName}.${REF_INDEX_NAME}: ${(error as Error).message}`);
    }
  }

  private async backfill(model: AnyModel, prefix: RefPrefix): Promise<number> {
    // The native driver: these are one-off writes of a new field, outside the
    // schema's update guards (ledger entries can't be updated through Mongoose).
    const collection = model.collection;
    const missing = { ref: { $exists: false } };
    if (!(await collection.findOne(missing, { projection: { _id: 1 } }))) return 0;

    let total = 0;
    const cursor = collection.find(missing, { projection: { _id: 1 } }).batchSize(BATCH_SIZE);
    let batch: unknown[] = [];
    const flush = async () => {
      if (batch.length === 0) return;
      total += await this.write(collection, batch, prefix);
      batch = [];
    };
    for await (const doc of cursor) {
      batch.push(doc._id);
      if (batch.length >= BATCH_SIZE) await flush();
    }
    await flush();
    return total;
  }

  private async write(collection: AnyModel['collection'], ids: unknown[], prefix: RefPrefix, attempt = 1): Promise<number> {
    const operations = ids.map((_id) => ({
      updateOne: { filter: { _id, ref: { $exists: false } }, update: { $set: { ref: newRef(prefix) } } },
    }));
    try {
      return (await collection.bulkWrite(operations as never, { ordered: false })).modifiedCount;
    } catch (error) {
      // A new ref already taken (astronomically rare): the rest of the batch was written.
      // Again with fresh refs; the filter skips the documents that got one.
      const failure = error as { code?: number; result?: { modifiedCount?: number } };
      if (failure.code !== DUPLICATE_KEY_ERROR || attempt >= 3) throw error;
      return (failure.result?.modifiedCount ?? 0) + (await this.write(collection, ids, prefix, attempt + 1));
    }
  }
}

/** Startup backfill of refs on older records. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Transaction.name, schema: TransactionSchema },
      { name: Payment.name, schema: PaymentSchema },
      { name: Withdrawal.name, schema: WithdrawalSchema },
      { name: CashOut.name, schema: CashOutSchema },
    ]),
  ],
  providers: [RefBackfillService],
  exports: [RefBackfillService],
})
export class RefBackfillModule {}

