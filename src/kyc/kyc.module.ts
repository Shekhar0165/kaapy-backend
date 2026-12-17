import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionModule } from '../auth/session.module.js';
import { AdminKeyGuard } from '../credit/admin-key.guard.js';
import { CustomerAppModelsModule } from '../customer-app/customer-app-models.module.js';
import { CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { RedisModule } from '../redis/redis.module.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { Shop, ShopSchema } from '../shop/schemas/shop.schema.js';
import { GeminiDocumentReader } from './gemini-document-reader.js';
import { KycConfig } from './kyc-config.js';
import { AdminKycController, CustomerKycController, ShopKycController } from './kyc.controller.js';
import { KycImageStorage } from './kyc-image-storage.js';
import { KycModelsModule } from './kyc-models.module.js';
import { KycService } from './kyc.service.js';

/** Aadhaar KYC for shops and customers (Gemini reads, Cloudinary stores, staff review). */
@Module({
  imports: [
    ConfigModule,
    RedisModule,
    SessionModule,
    CustomerAppModelsModule,
    KycModelsModule,
    MongooseModule.forFeature([{ name: Shop.name, schema: ShopSchema }]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ secret: config.getOrThrow<string>('JWT_SECRET') }),
    }),
  ],
  controllers: [ShopKycController, CustomerKycController, AdminKycController],
  providers: [KycService, KycConfig, GeminiDocumentReader, KycImageStorage, JwtAuthGuard, CustomerJwtAuthGuard, AdminKeyGuard],
})
export class KycModule {}
