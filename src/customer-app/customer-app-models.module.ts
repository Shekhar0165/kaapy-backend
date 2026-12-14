import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { CustomerAccount, CustomerAccountSchema } from './schemas/customer-account.schema.js';
import {
  CustomerNotification,
  CustomerNotificationSchema,
} from './schemas/customer-notification.schema.js';
import { KaapyDebt, KaapyDebtSchema } from '../credit/schemas/kaapy-debt.schema.js';
import { KhataRequest, KhataRequestSchema } from '../khata-request/schemas/khata-request.schema.js';
import { DeviceToken, DeviceTokenSchema } from './schemas/device-token.schema.js';

/** The customer-app collections, shared with the shop side (entries notify customers). */
const models = MongooseModule.forFeature([
  { name: CustomerAccount.name, schema: CustomerAccountSchema },
  { name: CustomerNotification.name, schema: CustomerNotificationSchema },
  { name: DeviceToken.name, schema: DeviceTokenSchema },
  { name: KhataRequest.name, schema: KhataRequestSchema },
  { name: KaapyDebt.name, schema: KaapyDebtSchema },
]);

@Module({ imports: [models], exports: [models] })
export class CustomerAppModelsModule {}
