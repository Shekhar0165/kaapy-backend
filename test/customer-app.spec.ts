import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Model, Types } from 'mongoose';
import request from 'supertest';
import { EmailService } from '../src/auth/email.service.js';
import { SessionService } from '../src/auth/session.service.js';
import { createValidationPipe } from '../src/common/validation.js';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { CustomerAppController } from '../src/customer-app/customer-app.controller.js';
import { CustomerAppService } from '../src/customer-app/customer-app.service.js';
import { CustomerShopsService } from '../src/customer-app/customer-shops.service.js';
import { GeocodingService } from '../src/geocoding/geocoding.service.js';
import { CustomerAuthController } from '../src/customer-app/customer-auth.controller.js';
import { CustomerAuthService } from '../src/customer-app/customer-auth.service.js';
import { CustomerJwtAuthGuard } from '../src/customer-app/customer-jwt.guard.js';
import { GoogleIdTokenVerifier } from '../src/customer-app/google-id-token.verifier.js';
import {
  CustomerAccount,
  CustomerAccountDocument,
} from '../src/customer-app/schemas/customer-account.schema.js';
import {
  CustomerNotification,
  CustomerNotificationDocument,
} from '../src/customer-app/schemas/customer-notification.schema.js';
import { DeviceToken, DeviceTokenDocument } from '../src/customer-app/schemas/device-token.schema.js';
import { CustomerController } from '../src/customer/customer.controller.js';
import { CustomerService } from '../src/customer/customer.service.js';
import { Customer, CustomerDocument, CustomerSchema } from '../src/customer/schemas/customer.schema.js';
import { FirebaseNotConfiguredError, FirebaseService } from '../src/firebase/firebase.service.js';
import { CustomerKhataRequestController, ShopKhataRequestController } from '../src/khata-request/khata-request.controller.js';
import { KhataRequestService, qrCodeFrom } from '../src/khata-request/khata-request.service.js';
import { KhataRequest, KhataRequestDocument } from '../src/khata-request/schemas/khata-request.schema.js';
import { RedisService } from '../src/redis/redis.service.js';
import { JwtAuthGuard } from '../src/shop/jwt-auth.guard.js';
import { AddressSource, Shop, ShopDocument, ShopProvider, ShopSchema } from '../src/shop/schemas/shop.schema.js';
import {
  Transaction,
  TransactionDocument,
  TransactionSchema,
  TransactionType,
} from '../src/transaction/schemas/transaction.schema.js';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

const PHONE = '+919876543210';
const EMAIL = 'ramesh@gmail.com';

describe('customer app', () => {
  let mongo: MongoMemoryServer;
  let app: INestApplication<Server>;
  let jwt: JwtService;
  let accounts: Model<CustomerAccountDocument>;
  let inbox: Model<CustomerNotificationDocument>;
  let devices: Model<DeviceTokenDocument>;
  let customers: Model<CustomerDocument>;
  let shops: Model<ShopDocument>;
  let transactions: Model<TransactionDocument>;
  let khataRequests: Model<KhataRequestDocument>;
  let redis: FakeRedisService;
  const firebase = { verifyPhoneIdToken: vi.fn(), isConfigured: true, sendToTokens: vi.fn() };
  const google = { verify: vi.fn() };
  const email = { sendCustomerSignupCode: vi.fn(), sendPasswordResetCode: vi.fn() };
  const geocoding = { reverseGeocode: vi.fn() };

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    redis = new FakeRedisService();
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(mongo.getUri('kaapy-customer-app-test')),
        MongooseModule.forFeature([
          { name: Customer.name, schema: CustomerSchema },
          { name: Shop.name, schema: ShopSchema },
          { name: Transaction.name, schema: TransactionSchema },
        ]),
        CustomerAppModelsModule,
        JwtModule.register({ secret: JWT_SECRET }),
      ],
      controllers: [
        CustomerAuthController,
        CustomerAppController,
        CustomerController,
        CustomerKhataRequestController,
        ShopKhataRequestController,
      ],
      providers: [
        CustomerAuthService,
        CustomerAppService,
        CustomerShopsService,
        KhataRequestService,
        CustomerJwtAuthGuard,
        CustomerService,
        SessionService,
        JwtAuthGuard,
        { provide: RedisService, useValue: redis },
        { provide: FirebaseService, useValue: firebase },
        { provide: GoogleIdTokenVerifier, useValue: google },
        { provide: EmailService, useValue: email },
        { provide: GeocodingService, useValue: geocoding },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => (key === 'CUSTOMER_PHONE_TEST_OTP' ? '123456' : undefined),
            getOrThrow: () => '15m',
          },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication<INestApplication<Server>>({ logger: false });
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    jwt = moduleRef.get(JwtService);
    accounts = moduleRef.get(getModelToken(CustomerAccount.name));
    inbox = moduleRef.get(getModelToken(CustomerNotification.name));
    devices = moduleRef.get(getModelToken(DeviceToken.name));
    customers = moduleRef.get(getModelToken(Customer.name));
    shops = moduleRef.get(getModelToken(Shop.name));
    transactions = moduleRef.get(getModelToken(Transaction.name));
    khataRequests = moduleRef.get(getModelToken(KhataRequest.name));
    for (const model of [accounts, inbox, devices, customers, shops, transactions, khataRequests] as Model<unknown>[]) {
      await model.syncIndexes();
    }
  }, 120000);

  afterAll(async () => {
    await app?.close();
    await mongo?.stop();
  });

  beforeEach(async () => {
    for (const model of [accounts, inbox, devices, customers, shops, transactions, khataRequests] as Model<unknown>[]) {
      await model.deleteMany({});
    }
    redis.data.clear();
    firebase.verifyPhoneIdToken.mockReset();
    firebase.sendToTokens.mockReset();
    firebase.sendToTokens.mockResolvedValue({ invalidTokens: [], successCount: 1 });
    firebase.verifyPhoneIdToken.mockResolvedValue({ phoneNumber: PHONE, uid: 'firebase-uid-1' });
    google.verify.mockReset();
    geocoding.reverseGeocode.mockReset();
    geocoding.reverseGeocode.mockResolvedValue({
      area: 'Chandni Chowk',
      city: 'New Delhi',
      line1: '12 Main Bazaar Road',
      pincode: '110006',
      state: 'Delhi',
    });
    google.verify.mockResolvedValue({ email: EMAIL, name: 'Ramesh K', sub: 'google-sub-1' });
    email.sendCustomerSignupCode.mockReset();
    email.sendCustomerSignupCode.mockResolvedValue(undefined);
    email.sendPasswordResetCode.mockReset();
    email.sendPasswordResetCode.mockResolvedValue(undefined);
  });

  const http = () => request(app.getHttpServer());
  const ID_TOKEN = 'a-firebase-id-token-that-is-long-enough';
  const GOOGLE_TOKEN = 'a-google-id-token-that-is-long-enough';
  type Tokens = { accessToken: string; refreshToken: string; isNewAccount: boolean };

  const PASSWORD = 'Password123';

  /**
   * Signs in with email and password: signs up first (register, then the
   * emailed code, which the test server returns outside production) when the
   * account doesn't exist yet.
   */
  async function signIn(address = EMAIL, language?: string): Promise<Tokens> {
    redis.data.clear(); // no resend cooldown or login lock between helper sign-ins
    const email = address.trim().toLowerCase();
    if (await accounts.exists({ email })) {
      const { body } = await http().post('/customer-auth/login').send({ email: address, password: PASSWORD }).expect(200);
      return body as Tokens;
    }
    const sent = await http()
      .post('/customer-auth/register')
      .send({ email: address, password: PASSWORD, ...(language ? { language } : {}) })
      .expect(200);
    const { body } = await http().post('/customer-auth/verify-email').send({ code: sent.body.code, email: address }).expect(200);
    return body as Tokens;
  }

  /** A signed-in customer who has verified PHONE (or another number). */
  async function authed(address = EMAIL, phone = PHONE) {
    const tokens = await signIn(address);
    const auth = { Authorization: `Bearer ${tokens.accessToken}` };
    firebase.verifyPhoneIdToken.mockResolvedValueOnce({ phoneNumber: phone, uid: 'firebase-uid' });
    await http().post('/customer/me/phone').set(auth).send({ idToken: ID_TOKEN }).expect(200);
    return auth;
  }

  async function newShop(shopName: string, settings: Record<string, unknown> = {}) {
    const shop: ShopDocument = await shops.create({
      address: 'Not provided',
      addressDetails: {
        city: 'Pune',
        line1: '12 MG Road',
        pincode: '411001',
        source: AddressSource.MANUAL,
        state: 'Maharashtra',
      },
      fullName: 'Owner',
      gmail: `${randomUUID()}@gmail.com`,
      isGmailVerify: true,
      passwordHash: 'x',
      provider: ShopProvider.GAMIL,
      settings,
      shopName,
    });
    const token = await jwt.signAsync({ gmail: 'x@gmail.com', sub: shop.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, shop };
  }

  async function newKhata(shop: ShopDocument, balance: number, extra: Record<string, unknown> = {}) {
    return customers.create({
      balance,
      lastEntryAt: new Date(),
      name: 'Ramesh Kumar',
      phone: PHONE,
      shopId: shop._id,
      ...extra,
    });
  }

  describe('sign-in', () => {
    it('sign-up: the account exists only after the emailed code; then email + password log in', async () => {
      const sent = await http()
        .post('/customer-auth/register')
        .send({ email: ' Ramesh@Gmail.com ', language: 'hi', name: 'Ramesh', password: PASSWORD })
        .expect(200);
      expect(email.sendCustomerSignupCode).toHaveBeenCalledWith(EMAIL, sent.body.code);
      expect(await accounts.countDocuments()).toBe(0);
      // Login doesn't work before the email is confirmed.
      await http().post('/customer-auth/login').send({ email: EMAIL, password: PASSWORD }).expect(401);

      const { body } = await http().post('/customer-auth/verify-email').send({ code: sent.body.code, email: EMAIL }).expect(200);
      expect(body.isNewAccount).toBe(true);
      const stored = await accounts.findOne().select('+passwordHash').lean();
      expect(stored).toMatchObject({ email: EMAIL, language: 'hi', name: 'Ramesh' });
      expect(stored?.passwordHash).not.toContain(PASSWORD);

      const login = await http().post('/customer-auth/login').send({ email: 'RAMESH@gmail.com', password: PASSWORD }).expect(200);
      expect(login.body).toMatchObject({ accessToken: expect.any(String), isNewAccount: false });
      await http().get('/customer/me').set({ Authorization: `Bearer ${login.body.accessToken}` }).expect(200);
      // The profile never carries the password hash.
      const me = await http().get('/customer/me').set({ Authorization: `Bearer ${login.body.accessToken}` });
      expect(JSON.stringify(me.body)).not.toContain('passwordHash');
    });

    it('sign-up: an email that already has an account is 409 (password or Google)', async () => {
      await signIn();
      const taken = await http().post('/customer-auth/register').send({ email: EMAIL, password: PASSWORD }).expect(409);
      expect(taken.body.code).toBe('account_exists_password');
      google.verify.mockResolvedValueOnce({ email: 'g@gmail.com', name: null, sub: 'g' });
      await http().post('/customer-auth/google').send({ idToken: GOOGLE_TOKEN }).expect(200);
      const viaGoogle = await http().post('/customer-auth/register').send({ email: 'g@gmail.com', password: PASSWORD }).expect(409);
      expect(viaGoogle.body.code).toBe('account_exists_google');
      await http().post('/customer-auth/register').send({ email: 'x@gmail.com', password: 'short' }).expect(400);
    });

    it('sign-up code: wrong codes, five wrong throw it away, works once, resend waits a minute', async () => {
      const sent = await http().post('/customer-auth/register').send({ email: EMAIL, password: PASSWORD }).expect(200);
      const again = await http().post('/customer-auth/resend-verification').send({ email: EMAIL }).expect(429);
      expect(again.body).toMatchObject({ code: 'resend_cooldown', retryAfterSeconds: expect.any(Number) });
      const wrong = sent.body.code === '111111' ? '222222' : '111111';
      for (let attempt = 1; attempt < 5; attempt += 1) {
        const { body } = await http().post('/customer-auth/verify-email').send({ code: wrong, email: EMAIL }).expect(400);
        expect(body.code).toBe('invalid_code');
      }
      const fifth = await http().post('/customer-auth/verify-email').send({ code: wrong, email: EMAIL }).expect(400);
      expect(fifth.body.code).toBe('too_many_attempts');
      const after = await http().post('/customer-auth/verify-email').send({ code: sent.body.code, email: EMAIL }).expect(400);
      expect(after.body.code).toBe('code_expired');
      expect(await accounts.countDocuments()).toBe(0);
    });

    it('resend: a new code for a waiting sign-up; the same answer for any other email', async () => {
      await http().post('/customer-auth/register').send({ email: EMAIL, password: PASSWORD }).expect(200);
      redis.data.clear(); // past the cooldown (the waiting sign-up is gone too)
      await http().post('/customer-auth/register').send({ email: EMAIL, password: PASSWORD }).expect(200);
      for (const key of [...redis.data.keys()].filter((k) => k.includes('cooldown'))) redis.data.delete(key);
      email.sendCustomerSignupCode.mockClear();
      const resent = await http().post('/customer-auth/resend-verification').send({ email: EMAIL }).expect(200);
      expect(email.sendCustomerSignupCode).toHaveBeenCalledWith(EMAIL, resent.body.code);
      const { body } = await http().post('/customer-auth/verify-email').send({ code: resent.body.code, email: EMAIL }).expect(200);
      expect(body.isNewAccount).toBe(true);

      email.sendCustomerSignupCode.mockClear();
      const nobody = await http().post('/customer-auth/resend-verification').send({ email: 'nobody@gmail.com' }).expect(200);
      expect(nobody.body).toEqual({ status: 'code_sent' });
      expect(email.sendCustomerSignupCode).not.toHaveBeenCalled();
    });

    it('a failed email is 503 email_send_failed and can be retried at once', async () => {
      email.sendCustomerSignupCode.mockRejectedValueOnce(new Error('down'));
      const { body } = await http().post('/customer-auth/register').send({ email: EMAIL, password: PASSWORD }).expect(503);
      expect(body.code).toBe('email_send_failed');
      await http().post('/customer-auth/register').send({ email: EMAIL, password: PASSWORD }).expect(200);
      await http().post('/customer-auth/register').send({ email: 'not-an-email', password: PASSWORD }).expect(400);
    });

    it('login: wrong password 401; five wrong lock the email; a Google-only account has no password', async () => {
      await signIn();
      for (let attempt = 1; attempt < 5; attempt += 1) {
        await http().post('/customer-auth/login').send({ email: EMAIL, password: 'WrongPass1' }).expect(401);
      }
      await http().post('/customer-auth/login').send({ email: EMAIL, password: 'WrongPass1' }).expect(401);
      // Locked: even the right password waits.
      await http().post('/customer-auth/login').send({ email: EMAIL, password: PASSWORD }).expect(401);

      google.verify.mockResolvedValueOnce({ email: 'g@gmail.com', name: null, sub: 'g' });
      await http().post('/customer-auth/google').send({ idToken: GOOGLE_TOKEN }).expect(200);
      await http().post('/customer-auth/login').send({ email: 'g@gmail.com', password: 'anything12' }).expect(401);
      await http().post('/customer-auth/login').send({ email: 'nobody@gmail.com', password: PASSWORD }).expect(401);
    });

    it('a suspended account (Kaapy staff) cannot log in or refresh; unsuspended it can', async () => {
      const first = await signIn();
      await accounts.updateOne({ email: EMAIL }, { $set: { suspendedAt: new Date(), suspendReason: 'test' } });
      const login = await http().post('/customer-auth/login').send({ email: EMAIL, password: PASSWORD }).expect(403);
      expect(login.body.code).toBe('account_suspended');
      await http().post('/customer-auth/refresh-token').send({ refreshToken: first.refreshToken }).expect(403);
      await accounts.updateOne({ email: EMAIL }, { $set: { suspendedAt: null } });
      await http().post('/customer-auth/login').send({ email: EMAIL, password: PASSWORD }).expect(200);
    });

    it('forgot password: a reset code by email, then the new password works (old one not)', async () => {
      await signIn();
      redis.data.clear();
      const sent = await http().post('/customer-auth/forgot-password').send({ email: EMAIL }).expect(200);
      expect(email.sendPasswordResetCode).toHaveBeenCalledWith(EMAIL, sent.body.code);
      const wrong = sent.body.code === '111111' ? '222222' : '111111';
      const bad = await http()
        .post('/customer-auth/reset-password')
        .send({ code: wrong, email: EMAIL, password: 'NewPassword1' })
        .expect(400);
      expect(bad.body.code).toBe('invalid_code');
      await http()
        .post('/customer-auth/reset-password')
        .send({ code: sent.body.code, email: EMAIL, password: 'NewPassword1' })
        .expect(200);
      await http().post('/customer-auth/login').send({ email: EMAIL, password: PASSWORD }).expect(401);
      await http().post('/customer-auth/login').send({ email: EMAIL, password: 'NewPassword1' }).expect(200);
      // The code works once.
      await http()
        .post('/customer-auth/reset-password')
        .send({ code: sent.body.code, email: EMAIL, password: 'Another123' })
        .expect(400);

      email.sendPasswordResetCode.mockClear();
      const nobody = await http().post('/customer-auth/forgot-password').send({ email: 'nobody@gmail.com' }).expect(200);
      expect(nobody.body).toEqual({ status: 'code_sent' });
      expect(email.sendPasswordResetCode).not.toHaveBeenCalled();
    });

    it('a sign-up confirmed after the same email used Google gets the password on that account', async () => {
      const sent = await http().post('/customer-auth/register').send({ email: EMAIL, password: PASSWORD }).expect(200);
      await http().post('/customer-auth/google').send({ idToken: GOOGLE_TOKEN }).expect(200);
      const { body } = await http().post('/customer-auth/verify-email').send({ code: sent.body.code, email: EMAIL }).expect(200);
      expect(body.isNewAccount).toBe(false);
      expect(await accounts.countDocuments()).toBe(1);
      await http().post('/customer-auth/login').send({ email: EMAIL, password: PASSWORD }).expect(200);
    });

    it('Google: signs in to the password account with the same email', async () => {
      const viaEmail = await signIn(EMAIL, 'hi');
      expect(viaEmail.isNewAccount).toBe(true);
      const { body } = await http().post('/customer-auth/google').send({ idToken: GOOGLE_TOKEN }).expect(200);
      expect(body.isNewAccount).toBe(false);
      expect(google.verify).toHaveBeenCalledWith(GOOGLE_TOKEN);
      const stored = await accounts.find().lean();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ email: EMAIL, googleSub: 'google-sub-1', language: 'hi' });
    });

    it("a shop's email can also have its own, separate customer account", async () => {
      const { shop } = await newShop('Sharma Store');
      const viaCode = await signIn(shop.gmail);
      expect(viaCode.isNewAccount).toBe(true);
      google.verify.mockResolvedValueOnce({ email: shop.gmail, name: 'Owner', sub: 'g' });
      const { body } = await http().post('/customer-auth/google').send({ idToken: GOOGLE_TOKEN }).expect(200);
      expect(body.isNewAccount).toBe(false);
      expect(await accounts.countDocuments({ email: shop.gmail })).toBe(1);
      expect(await shops.countDocuments({ gmail: shop.gmail })).toBe(1);
      // The customer token is still no shop token.
      await http().get('/customers').set({ Authorization: `Bearer ${body.accessToken}` }).expect(401);
    });

    it('Google: a new account takes the Google name; an invalid token is 401', async () => {
      const { body } = await http().post('/customer-auth/google').send({ idToken: GOOGLE_TOKEN, language: 'mr' }).expect(200);
      expect(body.isNewAccount).toBe(true);
      expect(await accounts.findOne().lean()).toMatchObject({ language: 'mr', name: 'Ramesh K' });
      google.verify.mockRejectedValueOnce(new Error('bad'));
      await http().post('/customer-auth/google').send({ idToken: GOOGLE_TOKEN }).expect(401);
    });

    it('refresh tokens rotate and work once', async () => {
      const tokens = await signIn();
      await new Promise((resolve) => setTimeout(resolve, 1100)); // new iat, so a new token
      const { body } = await http()
        .post('/customer-auth/refresh-token')
        .send({ refreshToken: tokens.refreshToken })
        .expect(200);
      expect(body.accessToken).toEqual(expect.any(String));
      await http().post('/customer-auth/refresh-token').send({ refreshToken: tokens.refreshToken }).expect(401);
    });

    it('logout revokes the refresh token and removes the push token', async () => {
      const tokens = await signIn();
      const auth = { Authorization: `Bearer ${tokens.accessToken}` };
      await http()
        .post('/customer/devices')
        .set(auth)
        .send({ platform: 'android', token: 'fcm-token-aaaaaaaaaaaaaaaaaaaa' })
        .expect(204);
      await http()
        .post('/customer-auth/logout')
        .send({ deviceToken: 'fcm-token-aaaaaaaaaaaaaaaaaaaa', refreshToken: tokens.refreshToken })
        .expect(200);
      expect(await devices.countDocuments()).toBe(0);
      await http().post('/customer-auth/refresh-token').send({ refreshToken: tokens.refreshToken }).expect(401);
    });

    it('customer tokens never open shop routes, and shop tokens never open customer routes', async () => {
      const auth = await authed();
      await http().get('/customers').set(auth).expect(401);
      const { auth: shopAuth } = await newShop('Sharma Store');
      await http().get('/customer/khatas').set(shopAuth).expect(401);
      await http().get('/customer/khatas').expect(401);
    });
  });

  describe('phone number', () => {
    it('no khatas until a phone is verified; then every khata under it appears', async () => {
      const { shop } = await newShop('Sharma Store');
      await newKhata(shop, 465000);
      const tokens = await signIn();
      const auth = { Authorization: `Bearer ${tokens.accessToken}` };

      const before = await http().get('/customer/khatas').set(auth).expect(200);
      expect(before.body).toEqual({
        credit: { available: 0, limit: 10000, status: 'off', used: 0, wallet: 0 },
        items: [],
        needsPhone: true,
        totalAdvance: 0,
        totalDue: 0,
      });
      const me = await http().get('/customer/me').set(auth).expect(200);
      expect(me.body).toMatchObject({ email: EMAIL, phone: null });

      const { body } = await http().post('/customer/me/phone').set(auth).send({ idToken: ID_TOKEN }).expect(200);
      expect(firebase.verifyPhoneIdToken).toHaveBeenCalledWith(ID_TOKEN);
      expect(body).toMatchObject({ email: EMAIL, phone: PHONE });
      const after = await http().get('/customer/khatas').set(auth).expect(200);
      expect(after.body).toMatchObject({ needsPhone: false, totalDue: 465000 });
      expect(after.body.items).toHaveLength(1);
    });

    it('a number already on another customer account is refused (409 phone_in_use)', async () => {
      const first = await authed('first@gmail.com');
      const tokens = await signIn('second@gmail.com');
      const second = { Authorization: `Bearer ${tokens.accessToken}` };
      firebase.verifyPhoneIdToken.mockResolvedValueOnce({ phoneNumber: PHONE, uid: 'u2' });
      const viaSms = await http().post('/customer/me/phone').set(second).send({ idToken: ID_TOKEN }).expect(409);
      expect(viaSms.body.code).toBe('phone_in_use');

      await http().post('/customer/me/phone/test-code').set(second).send({ phone: PHONE }).expect(200);
      const viaTest = await http()
        .post('/customer/me/phone/test-confirm')
        .set(second)
        .send({ code: '123456', phone: PHONE })
        .expect(409);
      expect(viaTest.body.code).toBe('phone_in_use');

      // The first account keeps it; confirming it again on the same account is fine.
      expect((await http().get('/customer/me').set(first).expect(200)).body.phone).toBe(PHONE);
      expect((await http().get('/customer/me').set(second).expect(200)).body.phone).toBeNull();
      firebase.verifyPhoneIdToken.mockResolvedValueOnce({ phoneNumber: PHONE, uid: 'u1' });
      await http().post('/customer/me/phone').set(first).send({ idToken: ID_TOKEN }).expect(200);
    });

    it("a shop owner's own number can also be their customer number", async () => {
      const { shop } = await newShop('Sharma Store');
      await shops.updateOne({ _id: shop._id }, { $set: { phone: '9876543210' } });
      const tokens = await signIn();
      const auth = { Authorization: `Bearer ${tokens.accessToken}` };
      const { body } = await http().post('/customer/me/phone').set(auth).send({ idToken: ID_TOKEN }).expect(200);
      expect(body.phone).toBe(PHONE);
    });

    it('startup replaces the old plain phone index, so accounts without a phone fit', async () => {
      await accounts.collection.dropIndex('phone_verified_unique');
      await accounts.collection.createIndex({ phone: 1 }, { name: 'phone_1', unique: true });
      await app.get(CustomerAuthService).onModuleInit();
      const names = (await accounts.collection.indexes()).map((index) => index.name);
      expect(names).toContain('phone_verified_unique');
      expect(names).not.toContain('phone_1');
      await signIn('a@gmail.com');
      await signIn('b@gmail.com');
      expect(await accounts.countDocuments()).toBe(2);
    });

    it('test mode: the fixed test code confirms a number, no SMS and no Firebase', async () => {
      const { shop } = await newShop('Sharma Store');
      await newKhata(shop, 465000);
      const tokens = await signIn();
      const auth = { Authorization: `Bearer ${tokens.accessToken}` };

      const sent = await http().post('/customer/me/phone/test-code').set(auth).send({ phone: '98765 43210' }).expect(200);
      expect(sent.body).toEqual({ method: 'test' });
      const { body } = await http()
        .post('/customer/me/phone/test-confirm')
        .set(auth)
        .send({ code: '123456', phone: '+919876543210' })
        .expect(200);
      expect(body.phone).toBe(PHONE);
      expect(firebase.verifyPhoneIdToken).not.toHaveBeenCalled();
      const khatas = await http().get('/customer/khatas').set(auth).expect(200);
      expect(khatas.body).toMatchObject({ needsPhone: false, totalDue: 465000 });
      // The code works once.
      await http().post('/customer/me/phone/test-confirm').set(auth).send({ code: '123456', phone: PHONE }).expect(400);
    });

    it('test mode: wrong codes, a number never asked for, and five wrong codes', async () => {
      const tokens = await signIn();
      const auth = { Authorization: `Bearer ${tokens.accessToken}` };
      const notAsked = await http().post('/customer/me/phone/test-confirm').set(auth).send({ code: '123456', phone: PHONE }).expect(400);
      expect(notAsked.body.code).toBe('code_expired');
      await http().post('/customer/me/phone/test-code').set(auth).send({ phone: '+14155550100' }).expect(400);

      await http().post('/customer/me/phone/test-code').set(auth).send({ phone: PHONE }).expect(200);
      // A different number than the one asked for.
      await http().post('/customer/me/phone/test-confirm').set(auth).send({ code: '123456', phone: '+919811111111' }).expect(400);
      for (let attempt = 1; attempt < 5; attempt += 1) {
        const wrong = await http().post('/customer/me/phone/test-confirm').set(auth).send({ code: '000000', phone: PHONE }).expect(400);
        expect(wrong.body.code).toBe('invalid_code');
      }
      const fifth = await http().post('/customer/me/phone/test-confirm').set(auth).send({ code: '000000', phone: PHONE }).expect(400);
      expect(fifth.body.code).toBe('too_many_attempts');
      const after = await http().post('/customer/me/phone/test-confirm').set(auth).send({ code: '123456', phone: PHONE }).expect(400);
      expect(after.body.code).toBe('code_expired');
      expect(await accounts.countDocuments({ phone: { $exists: true } })).toBe(0);
      // Never without a customer session.
      await http().post('/customer/me/phone/test-code').send({ phone: PHONE }).expect(401);
    });

    it('removing the phone hides the khatas again', async () => {
      const { shop } = await newShop('Sharma Store');
      await newKhata(shop, 100);
      const auth = await authed();
      const { body } = await http().delete('/customer/me/phone').set(auth).expect(200);
      expect(body.phone).toBeNull();
      expect((await http().get('/customer/khatas').set(auth).expect(200)).body.needsPhone).toBe(true);
    });

    it('errors: invalid token 401, Firebase off 503, non-Indian number 400; never set through the profile', async () => {
      const tokens = await signIn();
      const auth = { Authorization: `Bearer ${tokens.accessToken}` };
      firebase.verifyPhoneIdToken.mockRejectedValueOnce(new Error('bad'));
      await http().post('/customer/me/phone').set(auth).send({ idToken: ID_TOKEN }).expect(401);
      firebase.verifyPhoneIdToken.mockRejectedValueOnce(new FirebaseNotConfiguredError());
      const off = await http().post('/customer/me/phone').set(auth).send({ idToken: ID_TOKEN }).expect(503);
      expect(off.body.code).toBe('phone_verification_unavailable');
      firebase.verifyPhoneIdToken.mockResolvedValueOnce({ phoneNumber: '+14155550100', uid: 'u' });
      const foreign = await http().post('/customer/me/phone').set(auth).send({ idToken: ID_TOKEN }).expect(400);
      expect(foreign.body.code).toBe('unsupported_phone');
      // A phone can't be set through the profile.
      await http().patch('/customer/me').set(auth).send({ phone: PHONE }).expect(400);
      expect(await accounts.countDocuments({ phone: { $exists: true } })).toBe(0);
    });
  });

  describe('location', () => {
    const DELHI = { accuracyMeters: 35, latitude: 28.6139, longitude: 77.209 };

    it('is null until shared; saving stores the fix and the area looked up from it', async () => {
      const { accessToken } = await signIn();
      const auth = { Authorization: `Bearer ${accessToken}` };
      expect((await http().get('/customer/me').set(auth).expect(200)).body.location).toBeNull();

      const { body } = await http().put('/customer/me/location').set(auth).send(DELHI).expect(200);
      expect(geocoding.reverseGeocode).toHaveBeenCalledWith(28.6139, 77.209);
      expect(body.location).toEqual({
        accuracyMeters: 35,
        area: 'Chandni Chowk',
        city: 'New Delhi',
        latitude: 28.6139,
        longitude: 77.209,
        pincode: '110006',
        state: 'Delhi',
        updatedAt: expect.any(String),
      });
      // The street line is not kept: only the area.
      expect(JSON.stringify(body)).not.toContain('Main Bazaar');
      expect((await http().get('/customer/me').set(auth).expect(200)).body.location.city).toBe('New Delhi');
    });

    it('can be changed later, and removed', async () => {
      const { accessToken } = await signIn();
      const auth = { Authorization: `Bearer ${accessToken}` };
      await http().put('/customer/me/location').set(auth).send(DELHI).expect(200);

      geocoding.reverseGeocode.mockResolvedValueOnce({ area: 'Kothrud', city: 'Pune', line1: '', pincode: '411038', state: 'Maharashtra' });
      const { body } = await http()
        .put('/customer/me/location')
        .set(auth)
        .send({ latitude: 18.5074, longitude: 73.8077 })
        .expect(200);
      expect(body.location).toMatchObject({ accuracyMeters: null, city: 'Pune', latitude: 18.5074 });

      const removed = await http().delete('/customer/me/location').set(auth).expect(200);
      expect(removed.body.location).toBeNull();
      const stored = await accounts.findOne({ email: EMAIL }).lean();
      expect(stored).not.toHaveProperty('location');
    });

    it('still saves the coordinates when the area lookup fails', async () => {
      geocoding.reverseGeocode.mockRejectedValueOnce(new Error('provider down'));
      const { accessToken } = await signIn();
      const { body } = await http()
        .put('/customer/me/location')
        .set({ Authorization: `Bearer ${accessToken}` })
        .send(DELHI)
        .expect(200);
      expect(body.location).toMatchObject({ area: '', city: '', latitude: 28.6139, longitude: 77.209 });
    });

    it.each([
      [{ latitude: 91, longitude: 77 }, 'latitude out of range'],
      [{ latitude: 28, longitude: 181 }, 'longitude out of range'],
      [{ latitude: 'north', longitude: 77 }, 'latitude not a number'],
      [{ longitude: 77 }, 'missing latitude'],
      [{ accuracyMeters: -1, latitude: 28, longitude: 77 }, 'negative accuracy'],
      [{ latitude: 28, longitude: 77, city: 'Delhi' }, 'extra field'],
    ])('rejects %j (%s)', async (payload, _reason) => {
      const { accessToken } = await signIn();
      await http().put('/customer/me/location').set({ Authorization: `Bearer ${accessToken}` }).send(payload).expect(400);
      expect((await accounts.findOne({ email: EMAIL }).lean())?.location).toBeUndefined();
    });

    it('limits saves to 5 a minute', async () => {
      const { accessToken } = await signIn();
      const auth = { Authorization: `Bearer ${accessToken}` };
      for (let i = 0; i < 5; i++) await http().put('/customer/me/location').set(auth).send(DELHI).expect(200);
      const { body } = await http().put('/customer/me/location').set(auth).send(DELHI).expect(429);
      expect(body.code).toBe('too_many_requests');
    });

    it('needs a customer token: shop tokens and no token are refused', async () => {
      await http().put('/customer/me/location').send(DELHI).expect(401);
      await http().delete('/customer/me/location').expect(401);
      const shopToken = await jwt.signAsync({ gmail: 'shop@gmail.com', sub: new Types.ObjectId().toString(), type: 'access' });
      await http().put('/customer/me/location').set({ Authorization: `Bearer ${shopToken}` }).send(DELHI).expect(401);
    });
  });

  describe('shops near me', () => {
    // Kothrud, Pune: where the customer is.
    const HERE = { latitude: 18.5074, longitude: 73.8077 };

    /** A shop at [lat, lng] (or with no map point), with an area. */
    async function placedShop(shopName: string, at: [number, number] | null, area = '', verified = true) {
      return shops.create({
        address: 'Not provided',
        addressDetails: {
          city: 'Pune',
          line1: '1 Main Road',
          ...(area ? { line2: area } : {}),
          pincode: '411038',
          source: at ? AddressSource.GPS : AddressSource.MANUAL,
          state: 'Maharashtra',
          ...(at ? { location: { coordinates: [at[1], at[0]], type: 'Point' } } : {}),
        },
        fullName: 'Owner Name',
        gmail: `${randomUUID()}@gmail.com`,
        isGmailVerify: verified,
        passwordHash: 'x',
        provider: ShopProvider.GAMIL,
        shopName,
      });
    }

    async function located(auth: Record<string, string>) {
      await http().put('/customer/me/location').set(auth).send(HERE).expect(200);
    }

    const names = (body: { items: { name: string }[] }) => body.items.map((item) => item.name);

    it('nearest first from the saved location; shops without a map point last; never the owner details', async () => {
      const auth = await authed();
      await located(auth);
      await placedShop('Far Dairy', [18.5204, 73.8567], 'Shivajinagar'); // ~5 km
      await placedShop('Next Door Kirana', [18.508, 73.808], 'Kothrud'); // ~70 m
      await placedShop('Typed Address Stores', null);
      await placedShop('Mid Medical', [18.5, 73.82]); // ~1.5 km
      await placedShop('Unconfirmed Shop', [18.5075, 73.8078], '', false);

      const { body } = await http().get('/customer/shops').set(auth).expect(200);
      expect(body.sortedBy).toBe('distance');
      expect(names(body)).toEqual(['Next Door Kirana', 'Mid Medical', 'Far Dairy', 'Typed Address Stores']);
      expect(body.total).toBe(4);
      expect(body.items[0]).toEqual({
        area: 'Kothrud',
        city: 'Pune',
        distanceMeters: expect.any(Number),
        id: expect.any(String),
        khata: null,
        name: 'Next Door Kirana',
      });
      expect(body.items[0].distanceMeters).toBeLessThan(200);
      expect(body.items[2].distanceMeters).toBeGreaterThan(4000);
      expect(body.items[3].distanceMeters).toBeNull();
      const raw = JSON.stringify(body);
      for (const secret of ['Owner Name', '@gmail.com', 'passwordHash']) expect(raw).not.toContain(secret);
    });

    it('A to Z (no distances) until the customer shares a location', async () => {
      const auth = await authed();
      await placedShop('zebra store', [18.508, 73.808]);
      await placedShop('Apna Bazaar', [18.52, 73.85]);
      const { body } = await http().get('/customer/shops').set(auth).expect(200);
      expect(body.sortedBy).toBe('name');
      expect(names(body)).toEqual(['Apna Bazaar', 'zebra store']);
      expect(body.items.every((item: { distanceMeters: unknown }) => item.distanceMeters === null)).toBe(true);
    });

    it('search by shop name: any case, part of the name, regex characters literal', async () => {
      const auth = await authed();
      await located(auth);
      await placedShop('Sharma General Store', [18.508, 73.808]);
      await placedShop('Gupta Sharma Dairy', [18.53, 73.85]);
      await placedShop('A.B. Stores (Main)', null);

      const search = async (term: string) =>
        names((await http().get('/customer/shops').query({ search: term }).set(auth).expect(200)).body);
      expect(await search('SHARMA')).toEqual(['Sharma General Store', 'Gupta Sharma Dairy']);
      expect(await search('  dairy ')).toEqual(['Gupta Sharma Dairy']);
      expect(await search('(Main)')).toEqual(['A.B. Stores (Main)']);
      expect(await search('.*')).toEqual([]);
    });

    it('pages through located shops and then the rest, without repeats', async () => {
      const auth = await authed();
      await located(auth);
      for (let i = 0; i < 3; i++) await placedShop(`Located ${i}`, [18.5074 + (i + 1) * 0.01, 73.8077]);
      for (let i = 0; i < 2; i++) await placedShop(`Unlocated ${i}`, null);

      const page = async (n: number) =>
        (await http().get('/customer/shops').query({ limit: 2, page: n }).set(auth).expect(200)).body;
      const [one, two, three] = [await page(1), await page(2), await page(3)];
      expect([...names(one), ...names(two), ...names(three)]).toEqual([
        'Located 0',
        'Located 1',
        'Located 2',
        'Unlocated 0',
        'Unlocated 1',
      ]);
      expect([one.hasMore, two.hasMore, three.hasMore]).toEqual([true, true, false]);
    });

    it("shows the customer's khata balance on the shops where they have one", async () => {
      const auth = await authed();
      const { shop } = await newShop('Sharma General Store');
      await newKhata(shop, 465000);
      await placedShop('Other Shop', null);
      const { body } = await http().get('/customer/shops').set(auth).expect(200);
      const sharma = body.items.find((item: { name: string }) => item.name === 'Sharma General Store');
      expect(sharma.khata).toEqual({ balance: 465000, id: expect.any(String) });
      expect(body.items.find((item: { name: string }) => item.name === 'Other Shop').khata).toBeNull();
    });

    it("a shop's page: address, distance and the khata there", async () => {
      const auth = await authed();
      await located(auth);
      const shop = await placedShop('Next Door Kirana', [18.508, 73.808], 'Kothrud');
      await newKhata(shop as ShopDocument, -20000);

      const { body } = await http().get(`/customer/shops/${shop.id}`).set(auth).expect(200);
      expect(body).toMatchObject({
        address: { city: 'Pune', line1: '1 Main Road', line2: 'Kothrud', pincode: '411038', state: 'Maharashtra' },
        khata: { balance: -20000, lastEntryAt: expect.any(String) },
        name: 'Next Door Kirana',
      });
      expect(body.distanceMeters).toBeLessThan(200);
      expect(JSON.stringify(body)).not.toContain('Owner Name');
    });

    it('404 for an unknown, malformed or unconfirmed shop; customer token required', async () => {
      const auth = await authed();
      const unconfirmed = await placedShop('Unconfirmed', null, '', false);
      await http().get(`/customer/shops/${new Types.ObjectId()}`).set(auth).expect(404);
      await http().get('/customer/shops/not-an-id').set(auth).expect(404);
      await http().get(`/customer/shops/${unconfirmed.id}`).set(auth).expect(404);
      await http().get('/customer/shops').expect(401);
    });

    it.each(['limit=0', 'limit=51', 'page=0', `search=${'x'.repeat(61)}`])('rejects ?%s', async (query) => {
      const auth = await authed();
      await http().get(`/customer/shops?${query}`).set(auth).expect(400);
    });
  });

  describe('khata requests', () => {
    it('the shop QR code is made once and then stays the same', async () => {
      const { auth: shopAuth, shop } = await newShop('Sharma Store');
      const first = (await http().get('/shops/me/qr').set(shopAuth).expect(200)).body;
      expect(first.code).toMatch(/^[A-Za-z0-9_-]{16}$/);
      expect(first.value).toBe(`kaapy://shop/${first.code}`);
      const again = (await http().get('/shops/me/qr').set(shopAuth).expect(200)).body;
      expect(again).toEqual(first);
      expect((await shops.findById(shop._id).lean())?.qrCode).toBe(first.code);
      const other = await newShop('Other Store');
      expect((await http().get('/shops/me/qr').set(other.auth).expect(200)).body.code).not.toBe(first.code);
      await http().get('/shops/me/qr').expect(401);
    });

    it('reads a QR code from the full text or the bare code', () => {
      expect(qrCodeFrom('kaapy://shop/Ab3dEf5hIj7lMn9p')).toBe('Ab3dEf5hIj7lMn9p');
      expect(qrCodeFrom('  Ab3dEf5hIj7lMn9p ')).toBe('Ab3dEf5hIj7lMn9p');
      expect(qrCodeFrom('https://example.com/Ab3dEf5hIj7lMn9p')).toBeNull();
      expect(qrCodeFrom('kaapy://shop/short')).toBeNull();
    });

    it('scanning sends a request; the shop sees it and accepting opens the khata', async () => {
      const auth = await authed();
      await http().patch('/customer/me').set(auth).send({ name: 'Ramesh' }).expect(200);
      await devices.create({ accountId: (await accounts.findOne({ email: EMAIL }))!._id, platform: 'android', token: 'fcm-token-'.padEnd(40, 'x') });
      const { auth: shopAuth, shop } = await newShop('Sharma Store');
      const { value } = (await http().get('/shops/me/qr').set(shopAuth).expect(200)).body;

      const sent = (await http().post('/customer/khata-requests/qr').set(auth).send({ qr: value }).expect(200)).body;
      expect(sent).toMatchObject({
        khataId: null,
        outcome: 'requested',
        request: { source: 'qr', status: 'pending' },
        requestsLeftToday: 2,
        shopId: shop.id,
        shopName: 'Sharma Store',
      });

      // Scanning again returns the open request and does not use another of today's 3.
      const again = (await http().post('/customer/khata-requests/qr').set(auth).send({ qr: value }).expect(200)).body;
      expect(again).toMatchObject({ outcome: 'already_requested', request: { id: sent.request.id }, requestsLeftToday: 2 });

      const inbox = (await http().get('/khata-requests').set(shopAuth).expect(200)).body;
      expect(inbox.pendingCount).toBe(1);
      expect(inbox.items).toEqual([
        expect.objectContaining({ id: sent.request.id, name: 'Ramesh', phone: PHONE, source: 'qr', status: 'pending' }),
      ]);
      expect(JSON.stringify(inbox)).not.toContain(EMAIL);

      const accepted = (await http().post(`/khata-requests/${sent.request.id}/accept`).set(shopAuth).send({}).expect(200)).body;
      expect(accepted.request).toMatchObject({ khataId: accepted.customerId, status: 'accepted' });
      const khata = await customers.findById(accepted.customerId).lean();
      expect(khata).toMatchObject({ balance: 0, isArchived: false, name: 'Ramesh', phone: PHONE });
      expect(khata?.shopId.toString()).toBe(shop.id);
      expect(firebase.sendToTokens).toHaveBeenCalledWith(
        [expect.stringContaining('fcm-token-')],
        expect.objectContaining({ data: { khataId: accepted.customerId, kind: 'khata_opened', shopId: shop.id } }),
      );

      // Now the customer sees it: on the shop page, in their khatas, and a rescan says so.
      const page = (await http().get(`/customer/shops/${shop.id}`).set(auth).expect(200)).body;
      expect(page).toMatchObject({ khata: { balance: 0, id: accepted.customerId }, request: { status: 'accepted' } });
      const khatas = (await http().get('/customer/khatas').set(auth).expect(200)).body;
      expect(JSON.stringify(khatas)).toContain(accepted.customerId);
      const rescan = (await http().post('/customer/khata-requests/qr').set(auth).send({ qr: value }).expect(200)).body;
      expect(rescan).toMatchObject({ khataId: accepted.customerId, outcome: 'khata_exists', request: null });

      await http().post(`/khata-requests/${sent.request.id}/accept`).set(shopAuth).send({}).expect(409);
      await http().post(`/khata-requests/${sent.request.id}/decline`).set(shopAuth).expect(409);
    });

    it("asking from the shop's page; the shop page shows the request and today's count", async () => {
      const auth = await authed();
      const { shop } = await newShop('Gupta Kirana');
      const before = (await http().get(`/customer/shops/${shop.id}`).set(auth).expect(200)).body;
      expect(before).toMatchObject({ request: null, requestsLeftToday: 3 });

      const sent = (await http().post(`/customer/shops/${shop.id}/khata-request`).set(auth).expect(200)).body;
      expect(sent).toMatchObject({ outcome: 'requested', request: { source: 'app', status: 'pending' } });
      const after = (await http().get(`/customer/shops/${shop.id}`).set(auth).expect(200)).body;
      expect(after).toMatchObject({ request: { id: sent.request.id, status: 'pending' }, requestsLeftToday: 2 });
    });

    it('3 requests a day (India time), across shops; yesterday does not count', async () => {
      const auth = await authed();
      const account = (await accounts.findOne({ email: EMAIL }))!;
      // One sent yesterday (IST), answered: does not count toward today.
      const old = await newShop('Old Store');
      await khataRequests.collection.insertOne({
        accountId: account._id,
        createdAt: new Date(Date.now() - 36 * 60 * 60 * 1000),
        name: null,
        phone: PHONE,
        shopId: old.shop._id,
        source: 'app',
        status: 'declined',
      });

      const sent: number[] = [];
      for (const name of ['A Store', 'B Store', 'C Store']) {
        const { shop } = await newShop(name);
        sent.push((await http().post(`/customer/shops/${shop.id}/khata-request`).set(auth).expect(200)).body.requestsLeftToday);
      }
      expect(sent).toEqual([2, 1, 0]);

      const { shop: fourth } = await newShop('D Store');
      const limited = await http().post(`/customer/shops/${fourth.id}/khata-request`).set(auth).expect(429);
      expect(limited.body).toMatchObject({ code: 'request_limit', limit: 3, retryAt: expect.any(String) });
      expect(await khataRequests.countDocuments({ shopId: fourth._id })).toBe(0);
    });

    it('declined: the customer may ask again (it counts as a new request)', async () => {
      const auth = await authed();
      const { auth: shopAuth, shop } = await newShop('Sharma Store');
      const first = (await http().post(`/customer/shops/${shop.id}/khata-request`).set(auth).expect(200)).body;
      const declined = (await http().post(`/khata-requests/${first.request.id}/decline`).set(shopAuth).expect(200)).body;
      expect(declined).toMatchObject({ khataId: null, status: 'declined' });
      expect((await http().get('/khata-requests').set(shopAuth).expect(200)).body).toMatchObject({ items: [], pendingCount: 0 });
      expect((await http().get('/khata-requests?status=declined').set(shopAuth).expect(200)).body.items).toHaveLength(1);

      const page = (await http().get(`/customer/shops/${shop.id}`).set(auth).expect(200)).body;
      expect(page).toMatchObject({ request: { status: 'declined' }, requestsLeftToday: 2 });
      const second = (await http().post(`/customer/shops/${shop.id}/khata-request`).set(auth).expect(200)).body;
      expect(second).toMatchObject({ outcome: 'requested', requestsLeftToday: 1 });
      expect(second.request.id).not.toBe(first.request.id);
    });

    it('accepting needs a name when the customer has none; brings back a deleted khata', async () => {
      const auth = await authed();
      const { auth: shopAuth, shop } = await newShop('Sharma Store');
      const old = await newKhata(shop, 0, { isArchived: true, name: 'Old Name' });
      const sent = (await http().post(`/customer/shops/${shop.id}/khata-request`).set(auth).expect(200)).body;

      const missing = await http().post(`/khata-requests/${sent.request.id}/accept`).set(shopAuth).send({}).expect(400);
      expect(missing.body.code).toBe('name_required');
      await http().post(`/khata-requests/${sent.request.id}/accept`).set(shopAuth).send({ name: '<b>x</b>' }).expect(400);

      const accepted = (
        await http().post(`/khata-requests/${sent.request.id}/accept`).set(shopAuth).send({ name: ' Ramesh Kumar ' }).expect(200)
      ).body;
      expect(accepted.customerId).toBe(old.id);
      expect(await customers.findById(old._id).lean()).toMatchObject({ isArchived: false, name: 'Ramesh Kumar' });
      expect(await customers.countDocuments({ shopId: shop._id })).toBe(1);
    });

    it('needs a verified phone; unknown QR codes and shops are 404', async () => {
      const tokens = await signIn();
      const noPhone = { Authorization: `Bearer ${tokens.accessToken}` };
      const { shop } = await newShop('Sharma Store');
      const needs = await http().post(`/customer/shops/${shop.id}/khata-request`).set(noPhone).expect(400);
      expect(needs.body.code).toBe('phone_required');

      const auth = await authed('other@gmail.com', '+919811111111');
      const unknown = await http().post('/customer/khata-requests/qr').set(auth).send({ qr: 'kaapy://shop/Ab3dEf5hIj7lMn9p' }).expect(404);
      expect(unknown.body.code).toBe('unknown_qr');
      await http().post('/customer/khata-requests/qr').set(auth).send({ qr: 'https://evil.example/whatever-long' }).expect(404);
      await http().post('/customer/khata-requests/qr').set(auth).send({}).expect(400);
      await http().post(`/customer/shops/${new Types.ObjectId()}/khata-request`).set(auth).expect(404);
      await http().post('/customer/shops/not-an-id/khata-request').set(auth).expect(404);
      await http().post(`/customer/shops/${shop.id}/khata-request`).expect(401);
    });

    it("a shop can only see and answer its own requests", async () => {
      const auth = await authed();
      const { shop } = await newShop('Sharma Store');
      const other = await newShop('Other Store');
      const sent = (await http().post(`/customer/shops/${shop.id}/khata-request`).set(auth).expect(200)).body;
      expect((await http().get('/khata-requests').set(other.auth).expect(200)).body.items).toEqual([]);
      await http().post(`/khata-requests/${sent.request.id}/accept`).set(other.auth).send({ name: 'Ramesh' }).expect(404);
      await http().post(`/khata-requests/${sent.request.id}/decline`).set(other.auth).expect(404);
      await http().post('/khata-requests/not-an-id/decline').set(other.auth).expect(404);
      await http().get('/khata-requests?status=bogus').set(other.auth).expect(400);
      // A customer token is not a shop token.
      await http().get('/khata-requests').set(auth).expect(401);
      expect((await khataRequests.findById(sent.request.id).lean())?.status).toBe('pending');
    });
  });

  describe('dashboard', () => {
    it('Kaapy credit: ₹100 to start, one limit across shops, advances not counted', async () => {
      const tokens = await signIn();
      const noPhone = { Authorization: `Bearer ${tokens.accessToken}` };
      expect((await http().get('/customer/khatas').set(noPhone).expect(200)).body.credit).toEqual({
        available: 0,
        limit: 10000,
        status: 'off',
        used: 0,
        wallet: 0,
      });

      const auth = await authed();
      await accounts.updateMany({}, { $set: { creditTermsAcceptedAt: new Date() } }); // turned on (see credit.spec.ts)
      const { shop: a } = await newShop('A Store');
      const { shop: b } = await newShop('B Store');
      const { shop: c } = await newShop('C Store');
      await newKhata(a, 2500);
      await newKhata(b, 1500);
      await newKhata(c, -9000);
      const { body } = await http().get('/customer/khatas').set(auth).expect(200);
      expect(body.credit).toEqual({ available: 6000, limit: 10000, status: 'on', used: 4000, wallet: 0 });
    });

    it('lists every khata under the verified phone, with totals, newest first', async () => {
      const { shop: a } = await newShop('Sharma Store');
      const { shop: b } = await newShop('Gupta Dairy');
      const { shop: c } = await newShop('Archived Shop');
      await newKhata(a, 465000, { lastEntryAt: new Date('2026-10-01') });
      await newKhata(b, -20000, { lastEntryAt: new Date('2026-10-05') });
      await newKhata(c, 0, { isArchived: true });
      // Someone else's khata in the same shop.
      await customers.create({ name: 'Other', phone: '+919811111111', shopId: a._id });

      const { body } = await http().get('/customer/khatas').set(await authed()).expect(200);
      expect(body.items.map((item: { shopName: string }) => item.shopName)).toEqual(['Gupta Dairy', 'Sharma Store']);
      expect(body.items[1]).toMatchObject({ balance: 465000, nameAtShop: 'Ramesh Kumar', shopCity: 'Pune' });
      expect(body).toMatchObject({ totalAdvance: 20000, totalDue: 465000 });
    });

    it("shows a khata's entries newest first, paged, hiding notes the shop doesn't share", async () => {
      const { shop } = await newShop('Sharma Store', { includeNote: false });
      const khata = await newKhata(shop, 30000);
      for (let index = 0; index < 3; index += 1) {
        await transactions.create({
          amount: 10000,
          balanceAfter: 10000 * (index + 1),
          clientRequestId: randomUUID(),
          createdAt: new Date(Date.UTC(2026, 9, 10 + index)),
          customerId: khata._id,
          note: 'Tea',
          notification: { status: 'skipped' },
          shopId: shop._id,
          type: TransactionType.GAVE,
        });
      }
      const auth = await authed();
      const page1 = await http().get(`/customer/khatas/${khata.id as string}/transactions?limit=2`).set(auth).expect(200);
      expect(page1.body.khata).toMatchObject({ balance: 30000, shopName: 'Sharma Store' });
      expect(page1.body.items.map((item: { balanceAfter: number }) => item.balanceAfter)).toEqual([30000, 20000]);
      expect(page1.body.items[0].note).toBeNull();
      const page2 = await http()
        .get(`/customer/khatas/${khata.id as string}/transactions?limit=2&cursor=${page1.body.nextCursor}`)
        .set(auth)
        .expect(200);
      expect(page2.body.items.map((item: { balanceAfter: number }) => item.balanceAfter)).toEqual([10000]);
      expect(page2.body.nextCursor).toBeNull();
    });

    it("never shows another person's khata", async () => {
      const { shop } = await newShop('Sharma Store');
      const other = await customers.create({ name: 'Other', phone: '+919811111111', shopId: shop._id });
      await http().get(`/customer/khatas/${other.id as string}/transactions`).set(await authed()).expect(404);
      await http().get('/customer/khatas/not-an-id/transactions').set(await authed()).expect(404);
    });

    it('profile: read and change name and language', async () => {
      const auth = await authed();
      const { body } = await http().get('/customer/me').set(auth).expect(200);
      expect(body).toMatchObject({ email: EMAIL, language: 'en', name: null, phone: PHONE });
      const updated = await http().patch('/customer/me').set(auth).send({ language: 'mr', name: ' Ramesh ' }).expect(200);
      expect(updated.body).toMatchObject({ language: 'mr', name: 'Ramesh' });
      await http().patch('/customer/me').set(auth).send({ language: 'xx' }).expect(400);
      await http().patch('/customer/me').set(auth).send({ phone: '+919811111111' }).expect(400);
    });

    it('a push token moves to whoever signed in on the phone last', async () => {
      const auth = await authed();
      const token = 'fcm-token-bbbbbbbbbbbbbbbbbbbb';
      await http().post('/customer/devices').set(auth).send({ platform: 'android', token }).expect(204);
      await http().post('/customer/devices').set(auth).send({ platform: 'android', token }).expect(204);
      expect(await devices.countDocuments()).toBe(1);

      const other = await signIn('other@gmail.com');
      await http()
        .post('/customer/devices')
        .set({ Authorization: `Bearer ${other.accessToken}` })
        .send({ platform: 'android', token })
        .expect(204);
      const stored = await devices.find().lean();
      expect(stored).toHaveLength(1);
      const second = await accounts.findOne({ email: 'other@gmail.com' }).orFail();
      expect(stored[0].accountId.equals(second._id)).toBe(true);
    });

    it('notifications: list with unread count, mark some or all read', async () => {
      const auth = await authed();
      const account = await accounts.findOne({ phone: PHONE }).orFail();
      const ids: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const doc = await inbox.create({
          accountId: account._id,
          amount: 100,
          balanceAfter: 100,
          body: `Body ${index}`,
          createdAt: new Date(Date.UTC(2026, 9, 10 + index)),
          khataId: new Types.ObjectId(),
          shopId: new Types.ObjectId(),
          shopName: 'Sharma Store',
          title: 'Sharma Store: khata update',
          transactionId: new Types.ObjectId(),
          type: TransactionType.GAVE,
        });
        ids.push(doc.id as string);
      }
      // Another account's notification is never listed.
      await inbox.create({
        accountId: new Types.ObjectId(),
        amount: 1,
        balanceAfter: 1,
        body: 'x',
        createdAt: new Date(),
        khataId: new Types.ObjectId(),
        shopId: new Types.ObjectId(),
        shopName: 'x',
        title: 'x',
        transactionId: new Types.ObjectId(),
        type: TransactionType.GOT,
      });

      const list = await http().get('/customer/notifications').set(auth).expect(200);
      expect(list.body.unreadCount).toBe(3);
      expect(list.body.items.map((item: { body: string }) => item.body)).toEqual(['Body 2', 'Body 1', 'Body 0']);

      const some = await http().post('/customer/notifications/read').set(auth).send({ ids: [ids[0]] }).expect(200);
      expect(some.body.unreadCount).toBe(2);
      const all = await http().post('/customer/notifications/read').set(auth).send({}).expect(200);
      expect(all.body.unreadCount).toBe(0);
    });
  });

  it("the shop's customer list says which customers have the app", async () => {
    const { shop, auth } = await newShop('Sharma Store');
    await newKhata(shop, 0);
    await customers.create({ name: 'No App', phone: '+919811111111', shopId: shop._id });
    // Signed in but no phone yet: not linked to anyone.
    await signIn('nophone@gmail.com');
    await authed();
    const { body } = await http().get('/customers').set(auth).expect(200);
    const byPhone = Object.fromEntries(
      body.items.map((item: { phone: string; hasApp: boolean }) => [item.phone, item.hasApp]),
    );
    expect(byPhone).toEqual({ [PHONE]: true, '+919811111111': false });
  });
});
