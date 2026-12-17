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
import { CashOutService } from '../src/credit/cash-out.service.js';
import { summarizeCustomerBalances } from '../src/customer/customer-summary.js';
import { AdminCreditController, CustomerCreditController } from '../src/credit/credit.controller.js';
import { InterestService, periodKey } from '../src/credit/interest.service.js';
import { CashOut, CashOutDocument, CashOutSchema } from '../src/credit/schemas/cash-out.schema.js';
import { Withdrawal, WithdrawalSchema } from '../src/payments/schemas/withdrawal.schema.js';
import { KaapyDebt, KaapyDebtDocument } from '../src/credit/schemas/kaapy-debt.schema.js';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { KycGate } from '../src/kyc/kyc.gate.js';
import { KycModelsModule } from '../src/kyc/kyc-models.module.js';
import { CreditCycleModule } from '../src/score/credit-cycle.module.js';
import { CustomerJwtAuthGuard } from '../src/customer-app/customer-jwt.guard.js';
import { CustomerAccount, CustomerAccountDocument } from '../src/customer-app/schemas/customer-account.schema.js';
import { CustomerController } from '../src/customer/customer.controller.js';
import { CustomerService } from '../src/customer/customer.service.js';
import { Customer, CustomerDocument, CustomerSchema } from '../src/customer/schemas/customer.schema.js';
import { FirebaseService } from '../src/firebase/firebase.service.js';
import { RedisService } from '../src/redis/redis.service.js';
import { istPeriodStart } from '../src/reports/ist-period.js';
import { JwtAuthGuard } from '../src/shop/jwt-auth.guard.js';
import { Shop, ShopDocument, ShopProvider, ShopSchema } from '../src/shop/schemas/shop.schema.js';
import { NotificationEmailService } from '../src/transaction/notification-email.service.js';
import { NotificationService } from '../src/transaction/notification.service.js';
import {
  Transaction,
  TransactionDocument,
  TransactionSchema,
  TransactionType,
} from '../src/transaction/schemas/transaction.schema.js';
import { TransactionController } from '../src/transaction/transaction.controller.js';
import { TransactionService } from '../src/transaction/transaction.service.js';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

const ADMIN_KEY = 'an-admin-key-that-is-long-enough-1234567890';
const PHONE = '+919876500002';
const DAY = 24 * 60 * 60 * 1000;

describe('Kaapy credit: turn on, monthly interest, cash-out, Kaapy debt', () => {
  let replSet: MongoMemoryReplSet;
  let app: INestApplication<Server>;
  let jwt: JwtService;
  let interest: InterestService;
  let customers: Model<CustomerDocument>;
  let transactions: Model<TransactionDocument>;
  let accounts: Model<CustomerAccountDocument>;
  let shops: Model<ShopDocument>;
  let debts: Model<KaapyDebtDocument>;
  let cashOuts: Model<CashOutDocument>;
  let cashOutService: CashOutService;
  const config = { adminKey: ADMIN_KEY as string | undefined };
  const firebase = { isConfigured: true, sendToTokens: vi.fn() };

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(replSet.getUri('kaapy-credit-test')),
        MongooseModule.forFeature([
          { name: Customer.name, schema: CustomerSchema },
          { name: Transaction.name, schema: TransactionSchema },
          { name: Shop.name, schema: ShopSchema },
          { name: CashOut.name, schema: CashOutSchema },
          { name: Withdrawal.name, schema: WithdrawalSchema },
        ]),
        CustomerAppModelsModule,
        KycModelsModule,
        CreditCycleModule,
        JwtModule.register({ secret: JWT_SECRET }),
      ],
      controllers: [
        CustomerController,
        TransactionController,
        CustomerCreditController,
        AdminCreditController,
      ],
      providers: [
        KycGate,
        CustomerService,
        TransactionService,
        NotificationService,
        SessionService,
        JwtAuthGuard,
        CustomerJwtAuthGuard,
        AdminKeyGuard,
        CashOutService,
        InterestService,
        { provide: RedisService, useValue: new FakeRedisService() },
        { provide: NotificationEmailService, useValue: { send: async () => ({ ok: true }) } },
        { provide: FirebaseService, useValue: firebase },
        { provide: ConfigService, useValue: { get: (key: string) => (key === 'ADMIN_API_KEY' ? config.adminKey : undefined) } },
      ],
    }).compile();
    app = moduleRef.createNestApplication<INestApplication<Server>>({ logger: false });
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    jwt = moduleRef.get(JwtService);
    interest = moduleRef.get(InterestService);
    customers = moduleRef.get(getModelToken(Customer.name));
    transactions = moduleRef.get(getModelToken(Transaction.name));
    accounts = moduleRef.get(getModelToken(CustomerAccount.name));
    shops = moduleRef.get(getModelToken(Shop.name));
    debts = moduleRef.get(getModelToken(KaapyDebt.name));
    cashOuts = moduleRef.get(getModelToken(CashOut.name));
    cashOutService = moduleRef.get(CashOutService);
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
    await customers.db.collection('credit_interest_runs').deleteMany({});
    config.adminKey = ADMIN_KEY;
    firebase.sendToTokens.mockReset();
    firebase.sendToTokens.mockResolvedValue({ invalidTokens: [], successCount: 1 });
  });

  const http = () => request(app.getHttpServer());
  const admin = { 'x-admin-key': ADMIN_KEY };
  const monthStart = () => istPeriodStart('month')!;

  async function newShop(name = 'Sharma Store', upi: string | null = 'sharma@okaxis') {
    const shop = await shops.create({
      address: 'x',
      fullName: 'Owner',
      gmail: `${randomUUID()}@gmail.com`,
      isGmailVerify: true,
      passwordHash: 'x',
      provider: ShopProvider.GAMIL,
      shopName: name,
      ...(upi ? { payoutUpiId: upi } : {}),
    });
    const token = await jwt.signAsync({ gmail: 'x@gmail.com', sub: shop.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: shop.id as string, shop };
  }

  async function newAccount(fields: Record<string, unknown> = {}) {
    const account = await accounts.create({
      creditTermsAcceptedAt: new Date(Date.now() - 90 * DAY),
      email: `${randomUUID()}@gmail.com`,
      phone: PHONE,
      ...fields,
    });
    const token = await jwt.signAsync({ role: 'customer', sub: account.id as string, type: 'access' }, { expiresIn: '1h' });
    return { account, auth: { Authorization: `Bearer ${token}` } };
  }

  const khataAt = (shopId: string, balance = 0, extra: Record<string, unknown> = {}) =>
    customers.create({ balance, name: 'Ramesh Kumar', phone: PHONE, shopId: new Types.ObjectId(shopId), ...extra });

  /** An entry saved in the past (for interest: what was owed on the 1st). */
  const pastEntry = (khata: CustomerDocument, type: TransactionType, amount: number, balanceAfter: number, at: Date) =>
    transactions.create({
      amount,
      balanceAfter,
      clientRequestId: randomUUID(),
      createdAt: at,
      customerId: khata._id,
      notification: { status: 'skipped' },
      shopId: khata.shopId,
      type,
    });

  const addEntry = (auth: Record<string, string>, customerId: string, type: 'gave' | 'got', amount: number) =>
    http().post(`/customers/${customerId}/transactions`).set(auth).send({ amount, clientRequestId: randomUUID(), type });

  const balanceOf = async (id: Types.ObjectId | string) => (await customers.findById(id).lean())?.balance;

  describe('turning credit on', () => {
    it('udhaar needs the customer to turn Kaapy credit on; then ₹100 is usable', async () => {
      const { auth } = await newAccount({ creditTermsAcceptedAt: null });
      const shop = await newShop();
      const khata = await khataAt(shop.id);

      const off = await addEntry(shop.auth, khata.id, 'gave', 2000).expect(422);
      expect(off.body.code).toBe('credit_off');
      await shops.updateOne({ _id: shop.shop._id }, { $set: { payoutBalance: 500 } }); // covers the ₹5 for their wallet
      await addEntry(shop.auth, khata.id, 'got', 500).expect(201); // ₹5 into their Kaapy wallet
      expect((await http().get(`/customers/${khata.id}`).set(shop.auth).expect(200)).body.credit).toMatchObject({
        available: 500,
        status: 'off',
      });

      const before = (await http().get('/customer/credit').set(auth).expect(200)).body;
      expect(before).toMatchObject({ credit: { available: 500, limit: 10000, status: 'off' }, debtTotal: 0, termsAcceptedAt: null });
      const on = (await http().post('/customer/credit/turn-on').set(auth).expect(200)).body;
      expect(on.credit).toMatchObject({ status: 'on', available: 10500 }); // ₹100 credit + ₹5 wallet
      expect(on.termsAcceptedAt).toEqual(expect.any(String));

      // The ₹5 wallet pays first: ₹105 of udhaar fits.
      await addEntry(shop.auth, khata.id, 'gave', 10500).expect(201);
      expect((await addEntry(shop.auth, khata.id, 'gave', 100).expect(422)).body.code).toBe('credit_limit');
    });

    it('a shop cannot send interest or kaapy_paid entries itself', async () => {
      const shop = await newShop();
      const khata = await khataAt(shop.id);
      for (const type of ['interest', 'kaapy_paid']) {
        await http()
          .post(`/customers/${khata.id}/transactions`)
          .set(shop.auth)
          .send({ amount: 100, clientRequestId: randomUUID(), type })
          .expect(400);
      }
    });
  });

  describe('monthly interest (1st to 1st, India time)', () => {
    it('2% of what was owed on the 1st, split 1%/1%, once a month; udhaar after the 1st waits', async () => {
      const { account } = await newAccount();
      const shopA = await newShop('A Store');
      const shopB = await newShop('B Store');
      const start = monthStart();
      // A: ₹100 owed before the 1st, then ₹50 more after it.
      const atA = await khataAt(shopA.id, 15000);
      await pastEntry(atA, TransactionType.GAVE, 10000, 10000, new Date(start.getTime() - 10 * DAY));
      await pastEntry(atA, TransactionType.GAVE, 5000, 15000, new Date(start.getTime() + 60 * 1000));
      // B: udhaar only after the 1st: free this month.
      const atB = await khataAt(shopB.id, 4000);
      await pastEntry(atB, TransactionType.GAVE, 4000, 4000, new Date(start.getTime() + 60 * 1000));

      const result = await interest.runDue();
      expect(result).toMatchObject({ alreadyDone: false, khatasCharged: 1, period: periodKey(start) });
      expect(await balanceOf(atA._id)).toBe(15200);
      expect(await balanceOf(atB._id)).toBe(4000);
      const entry = await transactions.findOne({ customerId: atA._id, type: TransactionType.INTEREST }).lean();
      expect(entry).toMatchObject({ amount: 200, balanceAfter: 15200, interestPeriod: periodKey(start), kaapyShare: 100, shopShare: 100 });
      expect(firebase.sendToTokens).not.toHaveBeenCalled(); // no devices registered

      // Again (another hourly check, or a second server): nothing more.
      expect((await interest.runDue()).alreadyDone).toBe(true);
      await customers.db.collection('credit_interest_runs').deleteMany({});
      expect((await interest.runDue()).khatasCharged).toBe(0);
      expect(await balanceOf(atA._id)).toBe(15200);

      // The shop sees it in the ledger with the shares.
      const ledger = (await http().get(`/customers/${atA.id}/transactions`).set(shopA.auth).expect(200)).body;
      expect(ledger.items[0]).toMatchObject({ amount: 200, kaapyShare: 100, shopShare: 100, type: 'interest' });
      void account;
    });

    it('no interest without credit turned on before the 1st, or on an advance', async () => {
      await newAccount({ creditTermsAcceptedAt: new Date() });
      const shop = await newShop();
      const start = monthStart();
      const khata = await khataAt(shop.id, 10000);
      await pastEntry(khata, TransactionType.GAVE, 10000, 10000, new Date(start.getTime() - DAY));
      await accounts.create({ creditTermsAcceptedAt: new Date(start.getTime() - DAY), email: 'b@gmail.com', phone: '+919876500003' });
      const advance = await customers.create({ balance: -5000, name: 'Bina', phone: '+919876500003', shopId: shop.shop._id });
      await pastEntry(advance, TransactionType.GOT, 5000, -5000, new Date(start.getTime() - DAY));

      expect((await interest.runDue()).khatasCharged).toBe(0);
    });

    it('Kaapy debts also get 2% on the 1st, all of it Kaapy’s', async () => {
      const { account } = await newAccount();
      const shop = await newShop();
      const start = monthStart();
      const opened = new Date(start.getTime() - 5 * DAY);
      const debt = await debts.create({
        accountId: account._id,
        cashOutId: new Types.ObjectId(),
        createdAt: opened,
        customerId: new Types.ObjectId(),
        events: [{ amount: 10000, at: opened, outstandingAfter: 10000, type: 'opened' }],
        outstanding: 10000,
        principal: 10000,
        shopId: shop.shop._id,
      });
      expect((await interest.runDue()).debtsCharged).toBe(1);
      const after = await debts.findById(debt._id).lean();
      expect(after).toMatchObject({ interestPeriods: [periodKey(start)], outstanding: 10200 });
    });
  });

  describe("the shop's Kaapy wallet", () => {
    const wallet = async (shopId: string) => (await shops.findById(shopId).lean())?.payoutBalance ?? 0;

    it('Kaapy pays every Kaapy-credit udhaar into the shop wallet at once; cash for it is taken back', async () => {
      await newAccount();
      const shop = await newShop();
      await shops.updateOne({ _id: shop.shop._id }, { $set: { payoutBalance: 10000 } }); // ₹100 already there
      const khata = await khataAt(shop.id);

      const gave = (await addEntry(shop.auth, khata.id, 'gave', 6000).expect(201)).body;
      expect(gave.transaction).toMatchObject({ toShopWallet: 6000, type: 'gave' });
      expect(await wallet(shop.id)).toBe(16000); // ₹160 to withdraw
      expect((await customers.findById(khata._id).lean())?.kaapyFunded).toBe(6000);
      // Still due to the shop until it withdraws the money.
      expect(await summarizeCustomerBalances(customers, shop.shop._id)).toMatchObject({ customersWithDue: 1, totalDue: 6000 });

      // Over the limit: refused, and nothing paid.
      await addEntry(shop.auth, khata.id, 'gave', 5000).expect(422);
      expect(await wallet(shop.id)).toBe(16000);

      // The customer pays ₹40 in cash: the shop keeps the cash, Kaapy takes ₹40 back.
      const got = (await addEntry(shop.auth, khata.id, 'got', 4000).expect(201)).body;
      expect(got.transaction).toMatchObject({ fromShopWallet: 4000, type: 'got' });
      expect(await wallet(shop.id)).toBe(12000);
      // ₹50 more: ₹20 is what Kaapy paid (taken back); the extra ₹30 goes into the customer's
      // Kaapy wallet, and the shop, which kept that cash, gives ₹30 more back.
      await addEntry(shop.auth, khata.id, 'got', 5000).expect(201);
      expect(await wallet(shop.id)).toBe(7000);
      expect(await balanceOf(khata._id)).toBe(0);
      expect((await customers.findById(khata._id).lean())?.kaapyFunded).toBe(0);
    });

    it('customers without Kaapy credit: a normal khata, Kaapy pays nothing', async () => {
      const shop = await newShop();
      const noApp = await customers.create({ balance: 0, name: 'Naveen', phone: '+919876500008', shopId: shop.shop._id });
      const gave = (await addEntry(shop.auth, noApp.id, 'gave', 50000).expect(201)).body;
      expect(gave.transaction.toShopWallet).toBeUndefined();
      await addEntry(shop.auth, noApp.id, 'got', 20000).expect(201);
      expect(await wallet(shop.id)).toBe(0);
    });

    it("interest: the shop's 1% goes into its wallet when charged; withdrawals keep no fee", async () => {
      await newAccount();
      const shop = await newShop();
      const start = monthStart();
      const khata = await khataAt(shop.id, 10000);
      await pastEntry(khata, TransactionType.GAVE, 10000, 10000, new Date(start.getTime() - 10 * DAY));
      await interest.runDue();
      expect(await wallet(shop.id)).toBe(100);
      expect((await customers.findById(khata._id).lean())?.kaapyFunded).toBe(200);
      const entry = await transactions.findOne({ customerId: khata._id, type: TransactionType.INTEREST }).lean();
      expect(entry).toMatchObject({ shopShare: 100, toShopWallet: 100 });
    });
  });

  describe('cash-outs made before (admin)', () => {
    async function owing(amount = 8000) {
      const customer = await newAccount();
      const shop = await newShop();
      const khata = await khataAt(shop.id);
      await addEntry(shop.auth, khata.id, 'gave', amount).expect(201);
      return { ...customer, khata, shop };
    }

    it('Kaapy pays the shop and records the customer’s repayment; paid in full unblocks them', async () => {
      const { account, auth, khata, shop } = await owing(8000);
      // Their limit had grown: a cash-out sends it back to ₹100 and cancels the repayment cycle.
      await accounts.updateOne({ _id: account._id }, { $set: { creditLimit: 50000 } });
      const cashOut = await cashOutService.cashOut(shop.id, khata.id);
      expect((await accounts.findById(account._id).lean())?.creditLimit).toBe(10000);
      const cycleModel = app.get(getModelToken('CreditCycle')) as Model<{ status: string; reasons: string[] }>;
      expect(await cycleModel.findOne({ accountId: account._id }).lean()).toMatchObject({ reasons: ['cash_out'], status: 'cancelled' });

      const pending = (await http().get('/admin/cash-outs?status=pending').set(admin).expect(200)).body;
      expect(pending.map((item: { id: string }) => item.id)).toEqual([cashOut.id]);
      const paid = (await http().post(`/admin/cash-outs/${cashOut.id}/paid`).set(admin).send({ reference: 'UPI 4123' }).expect(200)).body;
      expect(paid).toMatchObject({ paymentReference: 'UPI 4123', status: 'paid' });
      await http().post(`/admin/cash-outs/${cashOut.id}/paid`).set(admin).send({ reference: 'again' }).expect(409);

      const [debt] = (await http().get('/admin/kaapy-debts?status=open').set(admin).expect(200)).body;
      await http().post(`/admin/kaapy-debts/${debt.id}/repayments`).set(admin).send({ amount: 9000, reference: 'too much' }).expect(400);
      await http().post(`/admin/kaapy-debts/${debt.id}/repayments`).set(admin).send({ amount: 3000, reference: 'part' }).expect(200);
      expect((await accounts.findById(account._id).lean())?.creditBlockedAt).not.toBeNull();
      const closed = (await http().post(`/admin/kaapy-debts/${debt.id}/repayments`).set(admin).send({ amount: 5000, reference: 'rest' }).expect(200)).body;
      expect(closed).toMatchObject({ outstanding: 0, status: 'closed' });
      expect((await http().get('/customer/credit').set(auth).expect(200)).body).toMatchObject({
        credit: { available: 10000, status: 'on' },
        debtTotal: 0,
        debts: [],
      });
    });

    it('admin routes need the admin key, and do not exist without ADMIN_API_KEY', async () => {
      await http().get('/admin/cash-outs').expect(401);
      await http().get('/admin/cash-outs').set({ 'x-admin-key': 'wrong' }).expect(401);
      const shop = await newShop();
      await http().get('/admin/cash-outs').set(shop.auth).expect(401);
      config.adminKey = undefined;
      await http().get('/admin/cash-outs').set(admin).expect(404);
      config.adminKey = 'too-short';
      await http().get('/admin/cash-outs').set(admin).expect(404);
    });
  });
});
