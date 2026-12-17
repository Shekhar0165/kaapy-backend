import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { KycRecord, KycRecordSchema } from './schemas/kyc-record.schema.js';

/** The KYC collection, shared with modules that check it (KycGate). */
const models = MongooseModule.forFeature([{ name: KycRecord.name, schema: KycRecordSchema }]);

@Module({ imports: [models], exports: [models] })
export class KycModelsModule {}
