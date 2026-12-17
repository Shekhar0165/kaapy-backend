import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Model, Types } from 'mongoose';
import request from 'supertest';
import { SessionService } from '../src/auth/session.service.js';
import { createValidationPipe } from '../src/common/validation.js';
import { AdminKeyGuard } from '../src/credit/admin-key.guard.js';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { CustomerJwtAuthGuard } from '../src/customer-app/customer-jwt.guard.js';
import { CustomerAccount, CustomerAccountDocument } from '../src/customer-app/schemas/customer-account.schema.js';
import { aadhaarFingerprint, isValidAadhaar, namesMatch } from '../src/kyc/aadhaar.js';
import { GeminiDocumentReader, type AadhaarReading } from '../src/kyc/gemini-document-reader.js';
import { KycConfig } from '../src/kyc/kyc-config.js';
import { KycImageStorage } from '../src/kyc/kyc-image-storage.js';
import { KycModelsModule } from '../src/kyc/kyc-models.module.js';
import { AdminKycController, CustomerKycController, ShopKycController } from '../src/kyc/kyc.controller.js';
import { KycGate } from '../src/kyc/kyc.gate.js';
import { KycService } from '../src/kyc/kyc.service.js';
import { KycRecord, KycRecordDocument } from '../src/kyc/schemas/kyc-record.schema.js';
import { RedisService } from '../src/redis/redis.service.js';
import { JwtAuthGuard } from '../src/shop/jwt-auth.guard.js';
import { Shop, ShopDocument, ShopProvider, ShopSchema } from '../src/shop/schemas/shop.schema.js';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

const ADMIN_KEY = 'an-admin-key-that-is-long-enough-1234567890';
const HASH_KEY = 'a-kyc-hash-key-that-is-long-enough-123456';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);

/** A valid Aadhaar number: 11 digits plus the Verhoeff check digit that makes it pass. */
function aadhaar(prefix: string): string {
  for (let d = 0; d <= 9; d++) if (isValidAadhaar(`${prefix}${d}`)) return `${prefix}${d}`;
  throw new Error('no check digit');
}

describe('KYC: Aadhaar, one account per person per role', () => {
  let replSet: MongoMemoryReplSet;
  let app: INestApplication<Server>;
  let jwt: JwtService;
  let shops: Model<ShopDocument>;
  let accounts: Model<CustomerAccountDocument>;
  let records: Model<KycRecordDocument>;
  let gate: KycGate;
  let redis: FakeRedisService;
  const env: Record<string, string | undefined> = {};
  const reading = vi.fn<() => Promise<AadhaarReading>>();
  const uploaded: string[] = [];
  const removed: string[] = [];

  const storage = {
    link: (image: { publicId: string }) => `https://signed.example/${image.publicId}`,
    remove: async (images: ({ publicId: string } | undefined)[]) => {
      for (const image of images) if (image) removed.push(image.publicId);
    },
    upload: async (_buffer: Buffer, folder: string) => {
      const publicId = `${folder}/${randomUUID()}`;
      uploaded.push(publicId);
      return { format: 'jpg', publicId };
    },
  };

  const good = (number: string, overrides: Partial<AadhaarReading> = {}): AadhaarReading => ({
    aadhaarNumber: number.replace(/(\d{4})(?=\d)/g, '$1 '),
    aadhaarNumberOnBack: number,
    confidence: 0.95,
    dateOfBirth: '01/01/1990',
    faceMatch: 'match',
    isAadhaarBack: true,
    isAadhaarFront: true,
    name: 'Ravi Kumar Verma',
    notes: [],
    numberIsMasked: false,
    selfieShowsRealPerson: true,
    tamperingSuspected: false,
    ...overrides,
  });

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    redis = new FakeRedisService();
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(replSet.getUri('kaapy-kyc-test')),
        MongooseModule.forFeature([{ name: Shop.name, schema: ShopSchema }]),
        CustomerAppModelsModule,
        KycModelsModule,
        JwtModule.register({ secret: JWT_SECRET }),
      ],
      controllers: [ShopKycController, CustomerKycController, AdminKycController],
      providers: [
        KycService,
        KycConfig,
        KycGate,
        SessionService,
        JwtAuthGuard,
        CustomerJwtAuthGuard,
        AdminKeyGuard,
        { provide: GeminiDocumentReader, useValue: { read: reading } },
        { provide: KycImageStorage, useValue: storage },
        { provide: RedisService, useValue: redis },
        { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
      ],
    }).compile();
    app = moduleRef.createNestApplication<INestApplication<Server>>({ logger: false });
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    jwt = moduleRef.get(JwtService);
    shops = moduleRef.get(getModelToken(Shop.name));
    accounts = moduleRef.get(getModelToken(CustomerAccount.name));
    records = moduleRef.get(getModelToken(KycRecord.name));
    gate = moduleRef.get(KycGate);
    for (const model of [shops, accounts, records] as Model<unknown>[]) {
      await model.createCollection();
      await model.syncIndexes();
    }
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await replSet?.stop();
  });

  beforeEach(async () => {
    Object.assign(env, {
      ADMIN_API_KEY: ADMIN_KEY,
      CLOUDINARY_API_KEY: 'key',
      CLOUDINARY_API_SECRET: 'secret',
      CLOUDINARY_CLOUD_NAME: 'cloud',
      GEMINI_API_KEY: 'gemini',
      KYC_HASH_KEY: HASH_KEY,
      KYC_REQUIRED: undefined,
    });
    reading.mockReset();
    redis.data.clear();
    uploaded.length = 0;
    removed.length = 0;
    await Promise.all([shops.deleteMany({}), accounts.deleteMany({}), records.deleteMany({})]);
  });

  const http = () => request(app.getHttpServer());
  const admin = { 'x-admin-key': ADMIN_KEY };

  async function newShop(fullName = 'Ravi Kumar Verma') {
    const shop = await shops.create({
      address: 'x',
      fullName,
      gmail: `${randomUUID()}@gmail.com`,
      isGmailVerify: true,
      passwordHash: 'x',
      provider: ShopProvider.GAMIL,
      shopName: 'Verma Store',
    });
    const token = await jwt.signAsync({ gmail: shop.gmail, sub: shop.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: shop.id as string };
  }

  async function newAccount(name: string | null = 'Ravi Verma') {
    const account = await accounts.create({ email: `${randomUUID()}@gmail.com`, name });
    const token = await jwt.signAsync({ role: 'customer', sub: account.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: account.id as string };
  }

  const sendShop = (auth: Record<string, string>) =>
    http()
      .post('/shops/me/kyc')
      .set(auth)
      .attach('front', JPEG, 'front.jpg')
      .attach('back', JPEG, 'back.jpg')
      .attach('selfie', JPEG, 'selfie.jpg');
  const sendCustomer = (auth: Record<string, string>) =>
    http()
      .post('/customer/kyc')
      .set(auth)
      .attach('front', JPEG, 'front.jpg')
      .attach('back', JPEG, 'back.jpg')
      .attach('selfie', JPEG, 'selfie.jpg');

  describe('helpers', () => {
    it('checks the Verhoeff digit and the 2-9 first digit', () => {
      const valid = aadhaar('23456789012');
      expect(isValidAadhaar(valid)).toBe(true);
      expect(isValidAadhaar(`${valid.slice(0, 11)}${(Number(valid[11]) + 1) % 10}`)).toBe(false);
      expect(isValidAadhaar(`1${valid.slice(1)}`)).toBe(false);
      expect(isValidAadhaar('2345')).toBe(false);
    });

    it('matches names loosely (titles, initials, order) but not different people', () => {
      expect(namesMatch('Ravi Verma', 'Ravi Kumar Verma')).toBe(true);
      expect(namesMatch('R K Verma', 'Ravi Kumar Verma')).toBe(true);
      expect(namesMatch('Shri Ravi Verma', 'VERMA RAVI')).toBe(true);
      expect(namesMatch('Amit Shah', 'Ravi Kumar Verma')).toBe(false);
      expect(namesMatch('R V', 'Ravi Verma')).toBe(false);
    });
  });

  it('reports none before anything is sent', async () => {
    const shop = await newShop();
    const body = (await http().get('/shops/me/kyc').set(shop.auth).expect(200)).body;
    expect(body).toMatchObject({ available: true, required: false, status: 'none' });
  });

  it('503s when Cloudinary, Gemini or the hash key are missing', async () => {
    env.GEMINI_API_KEY = '';
    const shop = await newShop();
    expect((await sendShop(shop.auth).expect(503)).body.code).toBe('kyc_unavailable');
    expect((await http().get('/shops/me/kyc').set(shop.auth).expect(200)).body.available).toBe(false);
  });

  it('approves a shop at once when every check passes, storing only the last 4 digits and a fingerprint', async () => {
    const number = aadhaar('23456789012');
    reading.mockResolvedValue(good(number));
    const shop = await newShop();
    const body = (await sendShop(shop.auth).expect(200)).body;
    expect(body).toMatchObject({ aadhaarLast4: number.slice(-4), status: 'verified' });
    const record = await records.findOne({ ownerId: new Types.ObjectId(shop.id) }).lean();
    expect(record!.aadhaarClaim).toBe(aadhaarFingerprint(number, HASH_KEY));
    expect(JSON.stringify(record)).not.toContain(number);
    expect(Object.keys(record!.images)).toEqual(['front', 'back', 'selfie']);
  });

  it('needs every photo, a selfie included, from shops and customers', async () => {
    const customer = await newAccount();
    const shop = await newShop();
    for (const [url, auth] of [['/customer/kyc', customer.auth], ['/shops/me/kyc', shop.auth]] as const) {
      const response = await http()
        .post(url)
        .set(auth)
        .attach('front', JPEG, 'front.jpg')
        .attach('back', JPEG, 'back.jpg')
        .expect(400);
      expect(response.body).toMatchObject({ code: 'kyc_image_missing', image: 'selfie' });
    }
    expect(reading).not.toHaveBeenCalled();
  });

  it('sends a shop to review when the selfie does not match the card photo', async () => {
    reading.mockResolvedValue(good(aadhaar('34567890123'), { faceMatch: 'no_match' }));
    const shop = await newShop();
    expect((await sendShop(shop.auth).expect(200)).body.status).toBe('pending_review');
    const record = await records.findOne({ ownerId: new Types.ObjectId(shop.id) }).lean();
    expect(record!.checks.faceMatch).toBe('no_match');
  });

  it('refuses files that are not images', async () => {
    const shop = await newShop();
    const response = await http()
      .post('/shops/me/kyc')
      .set(shop.auth)
      .attach('front', Buffer.from('%PDF-1.4 hello'), 'front.jpg')
      .attach('back', JPEG, 'back.jpg')
      .expect(400);
    expect(response.body.code).toBe('kyc_image_invalid');
    expect(reading).not.toHaveBeenCalled();
  });

  it('rejects masked, misread and mismatched cards without storing images, and lets them try again', async () => {
    const number = aadhaar('34567890123');
    const shop = await newShop();
    reading.mockResolvedValueOnce(good(number, { numberIsMasked: true }));
    expect((await sendShop(shop.auth).expect(200)).body).toMatchObject({ rejectCode: 'masked_number', status: 'rejected' });
    reading.mockResolvedValueOnce(good(`${number.slice(0, 11)}${(Number(number[11]) + 1) % 10}`));
    expect((await sendShop(shop.auth).expect(200)).body.rejectCode).toBe('invalid_number');
    reading.mockResolvedValueOnce(good(number, { aadhaarNumberOnBack: aadhaar('45678901234') }));
    expect((await sendShop(shop.auth).expect(200)).body.rejectCode).toBe('numbers_differ');
    reading.mockResolvedValueOnce(good(number, { isAadhaarBack: false }));
    expect((await sendShop(shop.auth).expect(200)).body.rejectCode).toBe('not_aadhaar');
    expect(uploaded).toHaveLength(0);
    reading.mockResolvedValueOnce(good(number));
    expect((await sendShop(shop.auth).expect(200)).body.status).toBe('verified');
    expect(await records.countDocuments({ ownerId: new Types.ObjectId(shop.id) })).toBe(1);
  });

  it('sends doubtful cards to staff review (name differs, low confidence, tampering, face unsure)', async () => {
    const shop = await newShop('Amit Shah');
    reading.mockResolvedValue(good(aadhaar('56789012345')));
    expect((await sendShop(shop.auth).expect(200)).body.status).toBe('pending_review');

    const customer = await newAccount();
    reading.mockResolvedValue(good(aadhaar('67890123456'), { faceMatch: 'unsure' }));
    expect((await sendCustomer(customer.auth).expect(200)).body.status).toBe('pending_review');

    const other = await newAccount();
    reading.mockResolvedValue(good(aadhaar('78901234567'), { tamperingSuspected: true }));
    expect((await sendCustomer(other.auth).expect(200)).body.status).toBe('pending_review');

    const third = await newAccount(null);
    reading.mockResolvedValue(good(aadhaar('89012345678'), { confidence: 0.6 }));
    expect((await sendCustomer(third.auth).expect(200)).body.status).toBe('pending_review');

    // Pending: can't send again until staff decide.
    expect((await sendShop(shop.auth).expect(409)).body.code).toBe('kyc_pending');
  });

  it('approves a customer with no name when the selfie matches', async () => {
    const customer = await newAccount(null);
    reading.mockResolvedValue(good(aadhaar('90123456789')));
    expect((await sendCustomer(customer.auth).expect(200)).body.status).toBe('verified');
  });

  it('one Aadhaar: one shop and one customer account, never two of the same', async () => {
    const number = aadhaar('23232323232');
    reading.mockResolvedValue(good(number));
    const first = await newShop();
    await sendShop(first.auth).expect(200);
    const second = await newShop();
    expect((await sendShop(second.auth).expect(409)).body.code).toBe('aadhaar_already_used');
    expect(uploaded).toHaveLength(3);

    // The same person's customer account is fine.
    const customer = await newAccount();
    expect((await sendCustomer(customer.auth).expect(200)).body.status).toBe('verified');
    const anotherCustomer = await newAccount();
    expect((await sendCustomer(anotherCustomer.auth).expect(409)).body.code).toBe('aadhaar_already_used');
  });

  it('the database stops two parallel sign-ups with the same Aadhaar', async () => {
    reading.mockResolvedValue(good(aadhaar('24242424242')));
    const [a, b] = await Promise.all([newShop(), newShop()]);
    const results = await Promise.all([sendShop(a.auth), sendShop(b.auth)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await records.countDocuments({ aadhaarClaim: { $type: 'string' } })).toBe(1);
    // The loser's uploads were deleted.
    expect(removed).toHaveLength(3);
  });

  it('limits tries per day', async () => {
    reading.mockResolvedValue(good(aadhaar('25252525252'), { numberIsMasked: true }));
    const shop = await newShop();
    for (let i = 0; i < 5; i++) await sendShop(shop.auth).expect(200);
    expect((await sendShop(shop.auth).expect(429)).body.code).toBe('kyc_too_many_attempts');
  });

  describe('staff', () => {
    it('lists the queue, opens a record with image links, approves', async () => {
      const shop = await newShop('Amit Shah');
      reading.mockResolvedValue(good(aadhaar('26262626262')));
      await sendShop(shop.auth).expect(200);
      await http().get('/admin/kyc').expect(401);
      const list = (await http().get('/admin/kyc?status=pending_review').set(admin).expect(200)).body;
      expect(list.total).toBe(1);
      expect(list.items[0]).toMatchObject({ ownerName: 'Verma Store', role: 'shop', status: 'pending_review' });
      const detail = (await http().get(`/admin/kyc/${list.items[0].id}`).set(admin).expect(200)).body;
      expect(detail.images.front).toMatch(/^https:\/\/signed\.example\//);
      expect(detail.checks.nameMatch).toBe(false);
      const approved = (await http().post(`/admin/kyc/${detail.id}/approve`).set(admin).expect(200)).body;
      expect(approved).toMatchObject({ decidedBy: 'admin', status: 'verified' });
      expect((await http().get('/shops/me/kyc').set(shop.auth).expect(200)).body.status).toBe('verified');
      expect((await http().get(`/admin/kyc/owner/shop/${shop.id}`).set(admin).expect(200)).body.status).toBe('verified');
    });

    it('rejecting (or revoking) frees the Aadhaar and deletes the images; the person sees the reason', async () => {
      const number = aadhaar('27272727272');
      reading.mockResolvedValue(good(number));
      const shop = await newShop();
      await sendShop(shop.auth).expect(200);
      const record = await records.findOne({ ownerId: new Types.ObjectId(shop.id) });
      await http().post(`/admin/kyc/${record!.id}/reject`).set(admin).send({ reason: 'Card belongs to someone else' }).expect(200);
      expect(removed).toHaveLength(3);
      const status = (await http().get('/shops/me/kyc').set(shop.auth).expect(200)).body;
      expect(status).toMatchObject({ rejectCode: 'rejected_by_staff', rejectReason: 'Card belongs to someone else', status: 'rejected' });
      // Another shop can now use the number.
      const other = await newShop();
      expect((await sendShop(other.auth).expect(200)).body.status).toBe('verified');
      // The rejected record keeps the fingerprint, so staff see the link.
      const detail = (await http().get(`/admin/kyc/${record!.id}`).set(admin).expect(200)).body;
      expect(detail.sameAadhaar).toHaveLength(1);
    });
  });

  describe('gate (KYC_REQUIRED)', () => {
    it('is off unless KYC_REQUIRED=true, then needs a verified record of that role', async () => {
      const shop = await newShop();
      await expect(gate.assertVerified('shop', shop.id)).resolves.toBeUndefined();
      env.KYC_REQUIRED = 'true';
      await expect(gate.assertVerified('shop', shop.id)).rejects.toMatchObject({ response: { code: 'kyc_required' } });
      reading.mockResolvedValue(good(aadhaar('28282828282')));
      await sendShop(shop.auth).expect(200);
      await expect(gate.assertVerified('shop', shop.id)).resolves.toBeUndefined();
      await expect(gate.assertVerified('customer', shop.id)).rejects.toMatchObject({ response: { code: 'kyc_required' } });
      expect((await http().get('/shops/me/kyc').set(shop.auth).expect(200)).body.required).toBe(true);
    });
  });
});
