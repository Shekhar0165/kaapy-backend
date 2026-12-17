import type { Server } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Model, Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionService } from '../src/auth/session.service.js';
import { createValidationPipe } from '../src/common/validation.js';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { CustomerAccount, type CustomerAccountDocument } from '../src/customer-app/schemas/customer-account.schema.js';
import { DeviceToken, type DeviceTokenDocument } from '../src/customer-app/schemas/device-token.schema.js';
import { CREDIT_REMINDER_MESSAGES } from '../src/customer/credit-reminder-message.js';
import { CreditReminderController, CreditReminderService } from '../src/customer/credit-reminder.js';
import { Customer, type CustomerDocument, CustomerSchema } from '../src/customer/schemas/customer.schema.js';
import { ENABLED_LANGUAGES, type LanguageCode } from '../src/common/languages.js';
import { FirebaseService } from '../src/firebase/firebase.service.js';
import { RedisService } from '../src/redis/redis.service.js';
import { JwtAuthGuard } from '../src/shop/jwt-auth.guard.js';
import { Shop, type ShopDocument, ShopSchema } from '../src/shop/schemas/shop.schema.js';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

describe('POST /customers/:id/credit-reminder', () => {
  let mongo: MongoMemoryServer;
  let app: INestApplication<Server>;
  let customers: Model<CustomerDocument>;
  let accounts: Model<CustomerAccountDocument>;
  let devices: Model<DeviceTokenDocument>;
  let shops: Model<ShopDocument>;
  let jwt: JwtService;
  let redis: FakeRedisService;
  const firebase = { isConfigured: true, sendToTokens: vi.fn() };

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    redis = new FakeRedisService();
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(mongo.getUri('kaapy-test')),
        MongooseModule.forFeature([
          { name: Customer.name, schema: CustomerSchema },
          { name: Shop.name, schema: ShopSchema },
        ]),
        CustomerAppModelsModule,
        JwtModule.register({ secret: JWT_SECRET }),
      ],
      controllers: [CreditReminderController],
      providers: [
        CreditReminderService,
        SessionService,
        JwtAuthGuard,
        { provide: RedisService, useValue: redis },
        { provide: FirebaseService, useValue: firebase },
      ],
    }).compile();

    app = moduleRef.createNestApplication<INestApplication<Server>>({ logger: false });
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    customers = moduleRef.get(getModelToken(Customer.name));
    accounts = moduleRef.get(getModelToken(CustomerAccount.name));
    devices = moduleRef.get(getModelToken(DeviceToken.name));
    shops = moduleRef.get(getModelToken(Shop.name));
    jwt = moduleRef.get(JwtService);
  }, 120000);

  afterAll(async () => {
    await app?.close();
    await mongo?.stop();
  });

  beforeEach(async () => {
    await Promise.all([customers.deleteMany({}), accounts.deleteMany({}), devices.deleteMany({})]);
    firebase.isConfigured = true;
    firebase.sendToTokens.mockReset();
    firebase.sendToTokens.mockResolvedValue({ invalidTokens: [], successCount: 1 });
  });

  const http = () => request(app.getHttpServer());

  let phoneCounter = 0;
  /** A shop with one khata whose customer uses the app (credit off, one phone signed in). */
  async function setup({
    language = 'hi' as LanguageCode,
    withApp = true,
    withDevice = true,
    creditOn = false,
  } = {}) {
    const shopId = new Types.ObjectId();
    await shops.collection.insertOne({ _id: shopId, gmail: `${shopId}@gmail.com`, shopName: 'Sharma General Store' });
    const token = await jwt.signAsync({ gmail: `${shopId}@gmail.com`, sub: shopId.toString(), type: 'access' }, { expiresIn: '1h' });
    phoneCounter += 1;
    const phone = `+9198765${String(10000 + phoneCounter).slice(-5)}`;
    const khata = await customers.create({ name: 'Ramesh', phone, shopId });
    if (withApp) {
      const account = await accounts.create({
        creditTermsAcceptedAt: creditOn ? new Date() : null,
        email: `ramesh${phoneCounter}@gmail.com`,
        language,
        phone,
      });
      if (withDevice) await devices.create({ accountId: account._id, platform: 'android', token: `token-${phoneCounter}` });
    }
    return { auth: { Authorization: `Bearer ${token}` }, khataId: khata.id as string, shopId: shopId.toString() };
  }

  const remind = (auth: Record<string, string>, khataId: string) => http().post(`/customers/${khataId}/credit-reminder`).set(auth);

  it('pushes a reminder in the customer’s language, once a day per khata', async () => {
    const { auth, khataId, shopId } = await setup();
    expect((await remind(auth, khataId).expect(200)).body).toEqual({ sent: true });
    expect(firebase.sendToTokens).toHaveBeenCalledWith(
      [expect.stringMatching(/^token-/)],
      {
        body: CREDIT_REMINDER_MESSAGES.hi.body.replace('{shop}', 'Sharma General Store'),
        data: { kind: 'credit_reminder', shopId },
        title: CREDIT_REMINDER_MESSAGES.hi.title.replace('{shop}', 'Sharma General Store'),
      },
    );

    const again = await remind(auth, khataId).expect(429);
    expect(again.body).toMatchObject({ code: 'reminder_too_soon' });
    expect(again.body.retryAfterSeconds).toBeGreaterThan(23 * 60 * 60);
    expect(firebase.sendToTokens).toHaveBeenCalledTimes(1);
  });

  it('refuses customers without the app, or who already turned credit on', async () => {
    const noApp = await setup({ withApp: false });
    expect((await remind(noApp.auth, noApp.khataId).expect(409)).body.code).toBe('customer_no_app');
    const on = await setup({ creditOn: true });
    expect((await remind(on.auth, on.khataId).expect(409)).body.code).toBe('credit_already_on');
    expect(firebase.sendToTokens).not.toHaveBeenCalled();
  });

  it('says so when the customer can’t get notifications, and lets the shop try again later', async () => {
    const noDevice = await setup({ withDevice: false });
    expect((await remind(noDevice.auth, noDevice.khataId).expect(409)).body.code).toBe('customer_unreachable');

    const failing = await setup();
    firebase.sendToTokens.mockResolvedValueOnce({ invalidTokens: ['token-x'], successCount: 0 });
    expect((await remind(failing.auth, failing.khataId).expect(409)).body.code).toBe('customer_unreachable');
    // Nothing reached them, so it doesn't count as today's reminder.
    await remind(failing.auth, failing.khataId).expect(200);
  });

  it("can't remind another shop's customer", async () => {
    const mine = await setup();
    const other = await setup();
    await remind(mine.auth, other.khataId).expect(404);
    await remind(mine.auth, 'not-an-id').expect(404);
  });

  it('has the message in every app language, with the shop name', () => {
    for (const language of ENABLED_LANGUAGES) {
      const message = CREDIT_REMINDER_MESSAGES[language];
      expect(message.title).toContain('{shop}');
      expect(message.body).toContain('{shop}');
    }
  });
});
