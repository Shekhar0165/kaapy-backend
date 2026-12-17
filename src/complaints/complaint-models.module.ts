import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Complaint, ComplaintSchema } from './schemas/complaint.schema.js';

/** The complaints collection, shared with History (record details show the viewer's complaints). */
const models = MongooseModule.forFeature([{ name: Complaint.name, schema: ComplaintSchema }]);

@Module({ imports: [models], exports: [models] })
export class ComplaintModelsModule {}
