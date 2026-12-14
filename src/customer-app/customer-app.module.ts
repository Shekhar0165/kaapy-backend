import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { EmailService } from '../auth/email.service.js';
import { Customer, CustomerSchema } from '../customer/schemas/customer.schema.js';
import { FirebaseModule } from '../firebase/firebase.module.js';
import { GeocodingModule } from '../geocoding/geocoding.module.js';
import { KhataRequestModule } from '../khata-request/khata-request.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { Shop, ShopSchema } from '../shop/schemas/shop.schema.js';
import { Transaction, TransactionSchema } from '../transaction/schemas/transaction.schema.js';
import { CustomerAppModelsModule } from './customer-app-models.module.js';
import { CustomerAppController } from './customer-app.controller.js';
import { CustomerAppService } from './customer-app.service.js';
import { CustomerShopsService } from './customer-shops.service.js';
import { CustomerAuthController } from './customer-auth.controller.js';
import { CustomerAuthService } from './customer-auth.service.js';
import { CustomerJwtAuthGuard } from './customer-jwt.guard.js';
import { SessionModule } from '../auth/session.module.js';
import { GoogleIdTokenVerifier } from './google-id-token.verifier.js';

/** The customer side of the app: email/Google sign-in, verified phone, khatas across shops, notifications. */
@Module({
  imports: [
    ConfigModule,
    RedisModule,
    SessionModule,
    FirebaseModule,
    GeocodingModule,
    KhataRequestModule,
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
      { name: Transaction.name, schema: TransactionSchema },
    ]),
  ],
  controllers: [CustomerAuthController, CustomerAppController],
  providers: [CustomerAuthService, CustomerAppService, CustomerShopsService, CustomerJwtAuthGuard, EmailService, GoogleIdTokenVerifier],
})
export class CustomerAppModule {}
