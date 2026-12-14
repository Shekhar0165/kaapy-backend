import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionModule } from '../auth/session.module.js';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { Customer, CustomerSchema } from '../customer/schemas/customer.schema.js';
import { FirebaseModule } from '../firebase/firebase.module.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { Shop, ShopSchema } from '../shop/schemas/shop.schema.js';
import { CustomerKhataRequestController, ShopKhataRequestController } from './khata-request.controller.js';
import { KhataRequestService } from './khata-request.service.js';

/** Shop QR codes and customers' khata requests (the only way a khata starts). */
@Module({
  imports: [
    ConfigModule,
    SessionModule,
    FirebaseModule,
    CustomerAppModelsModule,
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
    ]),
  ],
  controllers: [CustomerKhataRequestController, ShopKhataRequestController],
  providers: [KhataRequestService, JwtAuthGuard, CustomerJwtAuthGuard],
  exports: [KhataRequestService],
})
export class KhataRequestModule {}
