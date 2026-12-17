import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { createObserveModule } from '@nestjs/observe';
import Joi from 'joi';
import { LoggerModule } from 'nestjs-pino';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuthModule } from './auth/auth.module.js';
import { CustomerAppModule } from './customer-app/customer-app.module.js';
import { CustomerModule } from './customer/customer.module.js';
import { KhataRequestModule } from './khata-request/khata-request.module.js';
import { AdminModule } from './admin/admin.module.js';
import { CreditModule } from './credit/credit.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { ScoreModule } from './score/score.module.js';
import { HistoryModule } from './history/history.module.js';
import { TransactionModule } from './transaction/transaction.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { HealthController } from './health.controller.js';
import { redisProvider } from './redis.provider.js';
import { ShopModule } from './shop/shop.module.js';
import { KycModule } from './kyc/kyc.module.js';
import { RefBackfillModule } from './common/ref-backfill.js';
import { ComplaintsModule } from './complaints/complaints.module.js';

export const { ObserveModule, ObserveInstrument } = createObserveModule();

/**
 * Observe runs only with real credentials. Read after ConfigModule.forRoot has
 * loaded .env (it is evaluated first in the imports below, and main.ts calls
 * this after importing AppModule).
 */
export function isObserveEnabled(): boolean {
  return Boolean(process.env.OBSERVE_APP_KEY && process.env.OBSERVE_APP_SECRET);
}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: Joi.object({
        GOOGLE_WEB_CLIENT_ID: Joi.string().required(),
        JWT_SECRET: Joi.string().min(32).required(),
        JWT_EXPIRES_IN: Joi.string().required(),
        // Testing only: a fixed code that confirms any customer mobile number without an SMS.
        CUSTOMER_PHONE_TEST_OTP: Joi.string().pattern(/^\d{6}$/).optional().allow(''),
        // Testing only: one fixed code accepted for sign-up, forgot password and mobile numbers.
        MASTER_OTP: Joi.string().pattern(/^\d{6}$/).optional().allow(''),
        // Kaapy staff routes (/admin/*): payouts, repayments. Unset: those routes 404.
        ADMIN_API_KEY: Joi.string().min(32).optional().allow(''),
        // Razorpay (customers paying online). Unset: online payments are off (503 payments_unavailable).
        RAZORPAY_KEY_ID: Joi.string().optional().allow(''),
        RAZORPAY_KEY_SECRET: Joi.string().optional().allow(''),
        RAZORPAY_WEBHOOK_SECRET: Joi.string().optional().allow(''),
        // Encrypts shops' bank account numbers. Unset: bank details can't be saved (503).
        BANK_DETAILS_KEY: Joi.string().min(32).optional().allow(''),
        // Aadhaar KYC. Without Cloudinary, Gemini and KYC_HASH_KEY, KYC can't be sent (503 kyc_unavailable).
        CLOUDINARY_CLOUD_NAME: Joi.string().optional().allow(''),
        CLOUDINARY_API_KEY: Joi.string().optional().allow(''),
        CLOUDINARY_API_SECRET: Joi.string().optional().allow(''),
        GEMINI_API_KEY: Joi.string().optional().allow(''),
        GEMINI_MODEL: Joi.string().optional().allow(''),
        KYC_HASH_KEY: Joi.string().min(32).optional().allow(''),
        // true: withdrawals, bank details and Kaapy credit need a verified KYC.
        KYC_REQUIRED: Joi.string().valid('true', 'false', '').optional(),
      }),
    }),
    ...(process.env.NODE_ENV === 'test' ? [] : [AuthModule, ShopModule, CustomerModule, TransactionModule, ReportsModule, CustomerAppModule, KhataRequestModule, CreditModule, PaymentsModule, ScoreModule, HistoryModule, AdminModule, KycModule, RefBackfillModule, ComplaintsModule]),
    LoggerModule.forRoot({
      pinoHttp: {
        level: process.env.LOG_LEVEL ?? 'info',
        redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-admin-key"]'],
      },
    }),
    ...(process.env.NODE_ENV === 'test'
      ? []
      : [
          MongooseModule.forRootAsync({
            imports: [ConfigModule],
            inject: [ConfigService],
            useFactory: (config: ConfigService) => ({
              uri: config.getOrThrow<string>('MONGO_URI'),
            }),
          }),
        ]),
    // NestJS Observe (tracing, metrics, error telemetry): only when real credentials
    // from https://observe.nestjs.com are set. Without them the collector rejects
    // every batch with 401, so the module is left out entirely.
    ...(isObserveEnabled()
      ? [
          ObserveModule.forRoot({
            appKey: process.env.OBSERVE_APP_KEY as string,
            appSecret: process.env.OBSERVE_APP_SECRET as string,
            serviceId: 'kaapy',
          }),
        ]
      : []),
  ],
  controllers: [AppController, HealthController],
  providers: [AppService, redisProvider],
})
export class AppModule {}
