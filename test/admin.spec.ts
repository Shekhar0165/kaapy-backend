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
import { AdminController } from '../src/admin/admin.controller.js';
import { AdminService } from '../src/admin/admin.service.js';
import { SessionService } from '../src/auth/session.service.js';
import { createValidationPipe } from '../src/common/validation.js';
import { AdminKeyGuard } from '../src/credit/admin-key.guard.js';
import { ShopWithdrawalsController } from '../src/payments/payments.controller.js';
import { CashOutService } from '../src/credit/cash-out.service.js';
import { InterestService } from '../src/credit/interest.service.js';
import { AdminCreditController, CustomerCreditController } from '../src/credit/credit.controller.js';
import { CashOut, CashOutDocument, CashOutSchema } from '../src/credit/schemas/cash-out.schema.js';
import { Payment, PaymentSchema } from '../src/payments/schemas/payment.schema.js';
import { Withdrawal, WithdrawalSchema } from '../src/payments/schemas/withdrawal.schema.js';
import { BankCrypto } from '../src/payments/bank-crypto.js';
import { IfscService } from '../src/payments/ifsc.service.js';
import { PaymentsService } from '../src/payments/payments.service.js';
import { RazorpayClient } from '../src/payments/razorpay.client.js';
import { WithdrawalsService } from '../src/payments/withdrawals.service.js';
import { ScoreEvent, ScoreEventSchema, ScoreStatement, ScoreStatementSchema } from '../src/score/schemas/score.schema.js';
import { ScoreService } from '../src/score/score.service.js';
import { KaapyDebt, KaapyDebtDocument } from '../src/credit/schemas/kaapy-debt.schema.js';
import { ComplaintModelsModule } from '../src/complaints/complaint-models.module.js';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { KycGate } from '../src/kyc/kyc.gate.js';
import { KycModelsModule } from '../src/kyc/kyc-models.module.js';
import { CreditCycleModule } from '../src/score/credit-cycle.module.js';
import { CustomerJwtAuthGuard } from '../src/customer-app/customer-jwt.guard.js';
import { CustomerAccount, CustomerAccountDocument } from '../src/customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument, CustomerSchema } from '../src/customer/schemas/customer.schema.js';
import { FirebaseService } from '../src/firebase/firebase.service.js';
import { RedisService } from '../src/redis/redis.service.js';
import { JwtAuthGuard } from '../src/shop/jwt-auth.guard.js';
import { Shop, ShopDocument, ShopProvider, ShopSchema } from '../src/shop/schemas/shop.schema.js';
import {
  Transaction,
  TransactionDocument,
  TransactionSchema,
  TransactionType,
} from '../src/transaction/schemas/transaction.schema.js';
import { RecordDetailsService } from '../src/history/record-details.service.js';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

const ADMIN_KEY = 'an-admin-key-that-is-long-enough-1234567890';
const DAY = 24 * 60 * 60 * 1000;

describe('Kaapy admin panel API', () => {
  let replSet: MongoMemoryReplSet;
  let app: INestApplication<Server>;
  let jwt: JwtService;
  let customers: Model<CustomerDocument>;
  let transactions: Model<TransactionDocument>;
  let accounts: Model<CustomerAccountDocument>;
  let shops: Model<ShopDocument>;
  let debts: Model<KaapyDebtDocument>;
  let cashOuts: Model<CashOutDocument>;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(replSet.getUri('kaapy-admin-test')),
        MongooseModule.forFeature([
          { name: Customer.name, schema: CustomerSchema },
          { name: Transaction.name, schema: TransactionSchema },
          { name: Shop.name, schema: ShopSchema },
          { name: CashOut.name, schema: CashOutSchema },
          { name: Payment.name, schema: PaymentSchema },
          { name: Withdrawal.name, schema: WithdrawalSchema },
          { name: ScoreStatement.name, schema: ScoreStatementSchema },
          { name: ScoreEvent.name, schema: ScoreEventSchema },
        ]),
        CustomerAppModelsModule,
        ComplaintModelsModule,
        KycModelsModule,
        CreditCycleModule,
        JwtModule.register({ secret: JWT_SECRET }),
      ],
      controllers: [AdminController, AdminCreditController, CustomerCreditController, ShopWithdrawalsController],
      providers: [
        KycGate,
        AdminService,
        RecordDetailsService,
        CashOutService,
        PaymentsService,
        WithdrawalsService,
        RazorpayClient,
        BankCrypto,
        IfscService,
        ScoreService,
        SessionService,
        JwtAuthGuard,
        CustomerJwtAuthGuard,
        AdminKeyGuard,
        { provide: InterestService, useValue: { runDue: async () => ({ ran: false }) } },
        { provide: RedisService, useValue: new FakeRedisService() },
        { provide: FirebaseService, useValue: { isConfigured: false } },
        { provide: ConfigService, useValue: { get: (key: string) => (key === 'ADMIN_API_KEY' ? ADMIN_KEY : undefined) } },
      ],
    }).compile();
    app = moduleRef.createNestApplication<INestApplication<Server>>({ logger: false });
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    jwt = moduleRef.get(JwtService);
    customers = moduleRef.get(getModelToken(Customer.name));
    transactions = moduleRef.get(getModelToken(Transaction.name));
    accounts = moduleRef.get(getModelToken(CustomerAccount.name));
    shops = moduleRef.get(getModelToken(Shop.name));
    debts = moduleRef.get(getModelToken(KaapyDebt.name));
    cashOuts = moduleRef.get(getModelToken(CashOut.name));
    for (const model of [customers, transactions, accounts, shops, debts, cashOuts] as Model<unknown>[]) {
      await model.createCollection();
      await model.syncIndexes();
    }
  }, 180000);

  afterAll(async () => {
    await app?.close();
    await replSet?.stop();
  });

  beforeEach(async () => {
    for (const model of [customers, transactions, accounts, shops, debts, cashOuts] as Model<unknown>[]) {
      await model.deleteMany({});
    }
  });

  const http = () => request(app.getHttpServer());
  const admin = { 'x-admin-key': ADMIN_KEY };
  // Issued a minute ago, so a suspension (which revokes tokens issued before "now") covers it.
  const iat = () => Math.floor(Date.now() / 1000) - 60;

  async function newShop(name: string, fields: Record<string, unknown> = {}) {
    const shop = await shops.create({
      address: 'x',
      fullName: `${name} Owner`,
      gmail: `${randomUUID()}@gmail.com`,
      isGmailVerify: true,
      passwordHash: 'x',
      provider: ShopProvider.GAMIL,
      shopName: name,
      ...fields,
    });
    const token = await jwt.signAsync({ gmail: 'x@gmail.com', iat: iat(), sub: shop.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: shop.id as string };
  }

  async function newAccount(phone: string, fields: Record<string, unknown> = {}) {
    const account = await accounts.create({ email: `${randomUUID()}@gmail.com`, phone, ...fields });
    const token = await jwt.signAsync({ iat: iat(), role: 'customer', sub: account.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: account.id as string };
  }

  const khataAt = (shopId: string, phone: string, balance: number, name = 'Ramesh Kumar') =>
    customers.create({ balance, lastEntryAt: new Date(), name, phone, shopId: new Types.ObjectId(shopId) });

  const entry = (khata: CustomerDocument, type: TransactionType, amount: number, at = new Date(), extra = {}) =>
    transactions.create({
      amount,
      balanceAfter: khata.balance,
      clientRequestId: randomUUID(),
      createdAt: at,
      customerId: khata._id,
      notification: { status: 'skipped' },
      shopId: khata.shopId,
      type,
      ...extra,
    });

  /** Two shops, three khatas, a few entries; Ravi has the app with credit on. */
  async function seed() {
    const sharma = await newShop('Sharma Store');
    const gupta = await newShop('Gupta Dairy');
    const ravi = await newAccount('+919876500001', { creditTermsAcceptedAt: new Date() });
    const ramesh = await khataAt(sharma.id, '+919876500001', 6000, 'Ravi Verma');
    const sunita = await khataAt(sharma.id, '+919876500002', -2000, 'Sunita Devi');
    const raviAtGupta = await khataAt(gupta.id, '+919876500001', 1000, 'Ravi V');
    await entry(ramesh, TransactionType.GAVE, 8000, new Date(Date.now() - 2 * DAY));
    await entry(ramesh, TransactionType.GOT, 2000);
    await entry(sunita, TransactionType.GOT, 2000);
    await entry(raviAtGupta, TransactionType.GAVE, 1000);
    await entry(raviAtGupta, TransactionType.INTEREST, 20, new Date(), { interestPeriod: '2026-12', kaapyShare: 10, shopShare: 10 });
    return { gupta, ramesh, ravi, sharma };
  }

  it('every admin route needs the admin key', async () => {
    await http().get('/admin/overview').expect(401);
    await http().get('/admin/shops').set({ 'x-admin-key': 'wrong' }).expect(401);
  });

  it('overview: counts, money, credit, 30 days, top shops, recent entries', async () => {
    const { sharma } = await seed();
    const body = (await http().get('/admin/overview').set(admin).expect(200)).body;
    expect(body.counts).toEqual({ customers: 1, customersSuspended: 0, khatas: 3, shops: 2, shopsSuspended: 0, transactions: 5 });
    expect(body.money).toMatchObject({
      advances: 2000,
      interestCharged: 20,
      kaapyInterest: 10,
      outstanding: 7000,
      pendingCashOuts: { amount: 0, count: 0 },
      totalGave: 9000,
      totalGot: 4000,
    });
    expect(body.credit).toEqual({ blocked: 0, off: 0, on: 1, totalLimit: 10000, totalUsed: 7000 });
    expect(body.daily).toHaveLength(30);
    expect(body.daily.at(-1)).toMatchObject({ gave: 1000, got: 4000, entries: 4 });
    expect(body.daily.reduce((sum: number, day: { gave: number }) => sum + day.gave, 0)).toBe(9000);
    expect(body.topShops[0]).toEqual({ id: sharma.id, khatas: 2, outstanding: 6000, shopName: 'Sharma Store' });
    expect(body.recent).toHaveLength(5);
    expect(body.recent[0]).toMatchObject({ customerName: expect.any(String), shopName: expect.any(String) });
  });

  it('shops: sorted by money owed, searchable, with a detail page', async () => {
    const { sharma, gupta } = await seed();
    const list = (await http().get('/admin/shops').set(admin).expect(200)).body;
    expect(list.total).toBe(2);
    expect(list.items.map((shop: { id: string }) => shop.id)).toEqual([sharma.id, gupta.id]);
    expect(list.items[0]).toMatchObject({
      advances: 2000,
      khatas: 2,
      outstanding: 6000,
      ownerName: 'Sharma Store Owner',
      totalGave: 8000,
      totalGot: 4000,
    });

    const found = (await http().get('/admin/shops?search=gupta').set(admin).expect(200)).body;
    expect(found.items.map((shop: { shopName: string }) => shop.shopName)).toEqual(['Gupta Dairy']);

    const detail = (await http().get(`/admin/shops/${sharma.id}`).set(admin).expect(200)).body;
    expect(detail.khatas.map((khata: { name: string }) => khata.name)).toEqual(['Ravi Verma', 'Sunita Devi']);
    expect(detail.transactions).toHaveLength(3);
    expect(detail.daily).toHaveLength(30);
    await http().get('/admin/shops/nope').set(admin).expect(404);
  });

  it('suspending a shop logs it out; unsuspending lets it back in', async () => {
    const { sharma } = await seed();
    await http().get('/shops/me/withdrawals').set(sharma.auth).expect(200);
    await http().post(`/admin/shops/${sharma.id}/suspend`).set(admin).send({}).expect(400);
    const suspended = (await http().post(`/admin/shops/${sharma.id}/suspend`).set(admin).send({ reason: 'Fraud' }).expect(200)).body;
    expect(suspended).toMatchObject({ suspendReason: 'Fraud', suspendedAt: expect.any(String) });
    await http().get('/shops/me/withdrawals').set(sharma.auth).expect(401);
    expect((await http().get('/admin/shops?status=suspended').set(admin).expect(200)).body.total).toBe(1);

    const back = (await http().post(`/admin/shops/${sharma.id}/unsuspend`).set(admin).expect(200)).body;
    expect(back).toMatchObject({ suspendReason: null, suspendedAt: null });
  });

  it('customers: credit and khatas, limit changes, suspension blocks credit and logs out', async () => {
    const { ravi } = await seed();
    await newAccount('+919876500009'); // credit off
    const list = (await http().get('/admin/customers').set(admin).expect(200)).body;
    expect(list.total).toBe(2);
    expect((await http().get('/admin/customers?status=on').set(admin).expect(200)).body.items).toEqual([
      expect.objectContaining({ credit: { available: 3000, limit: 10000, status: 'on', used: 7000, wallet: 0 }, id: ravi.id, khatas: 2, overdue: false, score: 75, scoreBand: 'good', wallet: 0 }),
    ]);

    await http().patch(`/admin/customers/${ravi.id}/credit-limit`).set(admin).send({ limit: -1 }).expect(400);
    const raised = (await http().patch(`/admin/customers/${ravi.id}/credit-limit`).set(admin).send({ limit: 50000 }).expect(200)).body;
    expect(raised.credit).toEqual({ available: 43000, limit: 50000, status: 'on', used: 7000, wallet: 0 });
    expect((await http().get('/customer/credit').set(ravi.auth).expect(200)).body.credit.limit).toBe(50000);

    const detail = (await http().get(`/admin/customers/${ravi.id}`).set(admin).expect(200)).body;
    expect(detail.khatas.map((khata: { shopName: string }) => khata.shopName).sort()).toEqual(['Gupta Dairy', 'Sharma Store']);
    expect(detail.transactions).toHaveLength(4);

    const suspended = (await http().post(`/admin/customers/${ravi.id}/suspend`).set(admin).send({ reason: 'Asked to close' }).expect(200)).body;
    expect(suspended.credit).toMatchObject({ available: 0, status: 'blocked' });
    await http().get('/customer/credit').set(ravi.auth).expect(401);
    expect((await http().get('/admin/customers?status=suspended').set(admin).expect(200)).body.total).toBe(1);

    const back = (await http().post(`/admin/customers/${ravi.id}/unsuspend`).set(admin).expect(200)).body;
    expect(back.credit.status).toBe('on');
  });

  it('transactions: filters, search, IST date range and totals', async () => {
    const { sharma } = await seed();
    const all = (await http().get('/admin/transactions').set(admin).expect(200)).body;
    expect(all.total).toBe(5);
    expect(all.totals).toEqual({ gave: 9000, got: 4000 });

    const gave = (await http().get('/admin/transactions?type=gave').set(admin).expect(200)).body;
    expect(gave.items.every((item: { type: string }) => item.type === 'gave')).toBe(true);

    const atSharma = (await http().get(`/admin/transactions?shopId=${sharma.id}&pageSize=2`).set(admin).expect(200)).body;
    expect(atSharma).toMatchObject({ page: 1, pageSize: 2, total: 3 });
    expect(atSharma.items).toHaveLength(2);

    const sunita = (await http().get('/admin/transactions?search=sunita').set(admin).expect(200)).body;
    expect(sunita.items.map((item: { customerName: string }) => item.customerName)).toEqual(['Sunita Devi']);

    const today = new Date(Date.now() + (5 * 60 + 30) * 60 * 1000).toISOString().slice(0, 10);
    const todayOnly = (await http().get(`/admin/transactions?from=${today}&to=${today}`).set(admin).expect(200)).body;
    expect(todayOnly.total).toBe(4);
    await http().get('/admin/transactions?from=yesterday').set(admin).expect(400);
  });

  it('cash-outs and Kaapy debts show who to pay and who owes', async () => {
    const { sharma, ramesh, ravi } = await seed();
    const cashOut = await cashOuts.create({
      accountId: new Types.ObjectId(ravi.id),
      amount: 6000,
      customerId: ramesh._id,
      customerName: 'Ravi Verma',
      feesDeducted: 0,
      netAmount: 6000,
      payBy: new Date(Date.now() + DAY),
      shopId: new Types.ObjectId(sharma.id),
      upiId: 'sharma@okaxis',
    });
    await debts.create({
      accountId: new Types.ObjectId(ravi.id),
      cashOutId: cashOut._id,
      customerId: ramesh._id,
      outstanding: 6000,
      principal: 6000,
      shopId: new Types.ObjectId(sharma.id),
    });
    const pending = (await http().get('/admin/cash-outs?status=pending').set(admin).expect(200)).body;
    expect(pending).toEqual([expect.objectContaining({ netAmount: 6000, shopId: sharma.id, shopName: 'Sharma Store' })]);
    const owed = (await http().get('/admin/kaapy-debts?status=open').set(admin).expect(200)).body;
    expect(owed).toEqual([expect.objectContaining({ accountId: ravi.id, customerEmail: expect.any(String), outstanding: 6000 })]);

    const overview = (await http().get('/admin/overview').set(admin).expect(200)).body;
    expect(overview.money).toMatchObject({ kaapyDebt: { amount: 6000, count: 1 }, pendingCashOuts: { amount: 6000, count: 1 } });

    const paid = (await http().post(`/admin/cash-outs/${cashOut.id}/paid`).set(admin).send({ reference: 'UPI 1234' }).expect(200)).body;
    expect(paid).toMatchObject({ shopName: 'Sharma Store', status: 'paid' });
  });
});
