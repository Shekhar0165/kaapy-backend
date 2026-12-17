import type { Server } from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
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
import { CashOut, CashOutSchema } from '../src/credit/schemas/cash-out.schema.js';
import { KaapyDebt, KaapyDebtDocument } from '../src/credit/schemas/kaapy-debt.schema.js';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { KycGate } from '../src/kyc/kyc.gate.js';
import { KycModelsModule } from '../src/kyc/kyc-models.module.js';
import { CreditCycleModule } from '../src/score/credit-cycle.module.js';
import { CreditCycleService } from '../src/score/credit-cycle.service.js';
import { CreditCycle, CreditCycleDocument, LimitEvent, LimitEventDocument } from '../src/score/schemas/credit-cycle.schema.js';
import { ScoreEvent, ScoreEventDocument } from '../src/score/schemas/score.schema.js';
import { CustomerJwtAuthGuard } from '../src/customer-app/customer-jwt.guard.js';
import { CustomerAccount, CustomerAccountDocument } from '../src/customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument, CustomerSchema } from '../src/customer/schemas/customer.schema.js';
import { BankCrypto } from '../src/payments/bank-crypto.js';
import { buildNotificationMessage } from '../src/transaction/notification-message.js';
import { IfscService } from '../src/payments/ifsc.service.js';
import {
  AdminPaymentsController,
  CustomerPaymentsController,
  RazorpayWebhookController,
  ShopWithdrawalsController,
} from '../src/payments/payments.controller.js';
import { PaymentsService } from '../src/payments/payments.service.js';
import { RazorpayClient } from '../src/payments/razorpay.client.js';
import { Payment, PaymentDocument, PaymentSchema } from '../src/payments/schemas/payment.schema.js';
import { Withdrawal, WithdrawalDocument, WithdrawalSchema } from '../src/payments/schemas/withdrawal.schema.js';
import { summarizeCustomerBalances } from '../src/customer/customer-summary.js';
import { WithdrawalsService } from '../src/payments/withdrawals.service.js';
import { RedisService } from '../src/redis/redis.service.js';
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
import { FirebaseService } from '../src/firebase/firebase.service.js';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

const ADMIN_KEY = 'an-admin-key-that-is-long-enough-1234567890';
const KEY_SECRET = 'test_razorpay_secret';
const WEBHOOK_SECRET = 'test_webhook_secret';
const PHONE = '+919876500011';
const DAY = 24 * 60 * 60 * 1000;

describe('Payments: Razorpay split, Kaapy wallet, bank details, withdrawals', () => {
  let replSet: MongoMemoryReplSet;
  let app: INestApplication<Server>;
  let jwt: JwtService;
  let customers: Model<CustomerDocument>;
  let transactions: Model<TransactionDocument>;
  let accounts: Model<CustomerAccountDocument>;
  let shops: Model<ShopDocument>;
  let debts: Model<KaapyDebtDocument>;
  let payments: Model<PaymentDocument>;
  let withdrawals: Model<WithdrawalDocument>;
  let cycles: Model<CreditCycleDocument>;
  let limitEvents: Model<LimitEventDocument>;
  let scoreEvents: Model<ScoreEventDocument>;
  let cycleService: CreditCycleService;
  const env: Record<string, string | undefined> = {};
  const fetchMock = vi.fn();

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(replSet.getUri('kaapy-payments-test')),
        MongooseModule.forFeature([
          { name: Customer.name, schema: CustomerSchema },
          { name: Transaction.name, schema: TransactionSchema },
          { name: Shop.name, schema: ShopSchema },
          { name: CashOut.name, schema: CashOutSchema },
          { name: Payment.name, schema: PaymentSchema },
          { name: Withdrawal.name, schema: WithdrawalSchema },
        ]),
        CustomerAppModelsModule,
        KycModelsModule,
        CreditCycleModule,
        JwtModule.register({ secret: JWT_SECRET }),
      ],
      controllers: [
        CustomerPaymentsController,
        RazorpayWebhookController,
        ShopWithdrawalsController,
        AdminPaymentsController,
        TransactionController,
      ],
      providers: [
        KycGate,
        PaymentsService,
        WithdrawalsService,
        RazorpayClient,
        BankCrypto,
        IfscService,
        TransactionService,
        NotificationService,
        SessionService,
        JwtAuthGuard,
        CustomerJwtAuthGuard,
        AdminKeyGuard,
        { provide: RedisService, useValue: new FakeRedisService() },
        { provide: NotificationEmailService, useValue: { send: async () => ({ ok: true }) } },
        { provide: FirebaseService, useValue: { isConfigured: false } },
        { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
      ],
    }).compile();
    app = moduleRef.createNestApplication<INestApplication<Server>>({ logger: false, rawBody: true });
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    jwt = moduleRef.get(JwtService);
    customers = moduleRef.get(getModelToken(Customer.name));
    transactions = moduleRef.get(getModelToken(Transaction.name));
    accounts = moduleRef.get(getModelToken(CustomerAccount.name));
    shops = moduleRef.get(getModelToken(Shop.name));
    debts = moduleRef.get(getModelToken(KaapyDebt.name));
    payments = moduleRef.get(getModelToken(Payment.name));
    withdrawals = moduleRef.get(getModelToken(Withdrawal.name));
    cycles = moduleRef.get(getModelToken(CreditCycle.name));
    limitEvents = moduleRef.get(getModelToken(LimitEvent.name));
    scoreEvents = moduleRef.get(getModelToken(ScoreEvent.name));
    cycleService = moduleRef.get(CreditCycleService);
    for (const model of [customers, transactions, accounts, shops, debts, payments, withdrawals, cycles, limitEvents, scoreEvents] as Model<unknown>[]) {
      await model.createCollection();
      await model.syncIndexes();
    }
    vi.stubGlobal('fetch', fetchMock);
  }, 180000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await app?.close();
    await replSet?.stop();
  });

  let orderCount = 0;
  beforeEach(async () => {
    for (const model of [customers, transactions, accounts, shops, debts, payments, withdrawals, cycles, limitEvents, scoreEvents] as Model<unknown>[]) {
      await model.deleteMany({});
    }
    Object.assign(env, {
      ADMIN_API_KEY: ADMIN_KEY,
      BANK_DETAILS_KEY: 'a-bank-details-key-that-is-long-enough-123',
      RAZORPAY_KEY_ID: 'rzp_test_key',
      RAZORPAY_KEY_SECRET: KEY_SECRET,
      RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url === 'https://api.razorpay.com/v1/orders') {
        const body = JSON.parse(init!.body!) as { amount: number };
        orderCount += 1;
        return new Response(JSON.stringify({ amount: body.amount, currency: 'INR', id: `order_test${orderCount}`, status: 'created' }));
      }
      if (url === 'https://ifsc.razorpay.com/HDFC0001234') {
        return new Response(JSON.stringify({ BANK: 'HDFC Bank', BRANCH: 'MG Road', CITY: 'Pune', STATE: 'Maharashtra' }));
      }
      if (url.startsWith('https://ifsc.razorpay.com/')) return new Response('"Not Found"', { status: 404 });
      throw new Error(`unexpected fetch ${url}`);
    });
  });

  const http = () => request(app.getHttpServer());
  const admin = { 'x-admin-key': ADMIN_KEY };
  const sign = (orderId: string, paymentId: string) =>
    createHmac('sha256', KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');

  async function newShop(name = 'Sharma Store') {
    const shop = await shops.create({
      address: 'x',
      fullName: 'Owner',
      gmail: `${randomUUID()}@gmail.com`,
      isGmailVerify: true,
      passwordHash: 'x',
      provider: ShopProvider.GAMIL,
      shopName: name,
    });
    const token = await jwt.signAsync({ gmail: 'x@gmail.com', sub: shop.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: shop.id as string };
  }

  async function newAccount(fields: Record<string, unknown> = {}) {
    const account = await accounts.create({
      creditTermsAcceptedAt: new Date(Date.now() - 30 * DAY),
      email: `${randomUUID()}@gmail.com`,
      phone: PHONE,
      ...fields,
    });
    const token = await jwt.signAsync({ role: 'customer', sub: account.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: account.id as string };
  }

  const khataAt = (shopId: string, balance: number, lastEntryAt = new Date()) =>
    customers.create({ balance, lastEntryAt, name: 'Ravi Verma', phone: PHONE, shopId: new Types.ObjectId(shopId) });

  /** Order → checkout (signed like Razorpay) → verify. */
  async function pay(auth: Record<string, string>, amount: number) {
    const order = (await http().post('/customer/payments/order').set(auth).send({ amount }).expect(201)).body;
    const razorpayPaymentId = `pay_${randomUUID().slice(0, 8)}`;
    const verified = await http()
      .post('/customer/payments/verify')
      .set(auth)
      .send({ orderId: order.orderId, razorpayPaymentId, signature: sign(order.orderId, razorpayPaymentId) })
      .expect(200);
    return { order, payment: verified.body, razorpayPaymentId };
  }

  const balanceOf = async (id: Types.ObjectId | string) => (await customers.findById(id).lean())?.balance;
  const shopBalance = async (id: string) => (await shops.findById(id).lean())?.payoutBalance ?? 0;
  const walletOf = async (id: string) => (await accounts.findById(id).lean())?.walletBalance ?? 0;

  describe('customer pays online', () => {
    it("the owner's example: ₹100 limit used up, pays ₹300 → due cleared, ₹200 wallet, ₹300 to spend", async () => {
      const customer = await newAccount();
      const shop = await newShop();
      const khata = await khataAt(shop.id, 10000);

      const summary = (await http().get('/customer/payments/summary').set(customer.auth).expect(200)).body;
      expect(summary).toMatchObject({ due: { kaapyDebt: 0, total: 10000 }, enabled: true, wallet: 0 });

      const { order, payment } = await pay(customer.auth, 30000);
      expect(order).toMatchObject({ amount: 30000, currency: 'INR', keyId: 'rzp_test_key', name: 'Kaapy' });
      expect(payment).toMatchObject({
        allocation: { kaapyDebt: 0, shops: [{ amount: 10000, khataId: khata.id, shopName: 'Sharma Store' }], wallet: 20000 },
        amount: 30000,
        status: 'paid',
      });
      expect(await balanceOf(khata._id)).toBe(0);
      expect(await shopBalance(shop.id)).toBe(10000);
      const entry = await transactions.findOne({ customerId: khata._id }).lean();
      expect(entry).toMatchObject({ amount: 10000, balanceAfter: 0, type: TransactionType.PAID_ONLINE });

      const credit = (await http().get('/customer/payments/summary').set(customer.auth).expect(200)).body;
      expect(credit).toMatchObject({ due: { total: 0 }, wallet: 20000 });
    });

    it('what Kaapy already paid the shop is repaid to Kaapy, not paid to the shop twice', async () => {
      const customer = await newAccount();
      const shop = await newShop();
      // ₹100 owed: ₹60 Kaapy paid into the shop wallet at the counter, ₹40 from before.
      const khata = await khataAt(shop.id, 10000);
      await customers.updateOne({ _id: khata._id }, { $set: { kaapyFunded: 6000 } });
      await shops.updateOne({ _id: shop.id }, { $set: { payoutBalance: 6000 } });

      const { payment } = await pay(customer.auth, 10000);
      expect(payment.allocation.shops).toEqual([{ amount: 10000, khataId: khata.id, shopName: 'Sharma Store' }]);
      expect(await balanceOf(khata._id)).toBe(0);
      expect(await shopBalance(shop.id)).toBe(10000); // only the ₹40 Kaapy hadn't paid yet
      expect((await customers.findById(khata._id).lean())?.kaapyFunded).toBe(0);
    });

    it('splits: Kaapy debt first (unblocks credit), then shops oldest first, the rest to the wallet', async () => {
      const customer = await newAccount({ creditBlockedAt: new Date() });
      const older = await newShop('Older Shop');
      const newer = await newShop('Newer Shop');
      const oldKhata = await khataAt(older.id, 10000, new Date(Date.now() - 10 * DAY));
      const newKhata = await khataAt(newer.id, 8000, new Date());
      await debts.create({
        accountId: new Types.ObjectId(customer.id),
        cashOutId: new Types.ObjectId(),
        customerId: new Types.ObjectId(),
        outstanding: 5000,
        principal: 5000,
        shopId: new Types.ObjectId(older.id),
      });

      const { payment } = await pay(customer.auth, 20000);
      expect(payment.allocation).toEqual({
        kaapyDebt: 5000,
        shops: [
          { amount: 10000, khataId: oldKhata.id, shopName: 'Older Shop' },
          { amount: 5000, khataId: newKhata.id, shopName: 'Newer Shop' },
        ],
        wallet: 0,
      });
      expect(await balanceOf(newKhata._id)).toBe(3000);
      expect((await debts.findOne().lean())?.status).toBe('closed');
      expect((await accounts.findById(customer.id).lean())?.creditBlockedAt).toBeNull();
    });

    it('verify checks the signature and applies once; the webhook covers a lost app', async () => {
      const customer = await newAccount();
      const shop = await newShop();
      await khataAt(shop.id, 5000);
      const order = (await http().post('/customer/payments/order').set(customer.auth).send({ amount: 5000 }).expect(201)).body;

      const bad = await http()
        .post('/customer/payments/verify')
        .set(customer.auth)
        .send({ orderId: order.orderId, razorpayPaymentId: 'pay_abc12', signature: 'a'.repeat(64) })
        .expect(400);
      expect(bad.body.code).toBe('invalid_signature');

      // The app died after paying: Razorpay's webhook applies it.
      const event = JSON.stringify({
        event: 'payment.captured',
        payload: { payment: { entity: { amount: 5000, id: 'pay_hook1', order_id: order.orderId } } },
      });
      await http().post('/razorpay/webhook').set('Content-Type', 'application/json').set('x-razorpay-signature', 'bad').send(event).expect(400);
      const signature = createHmac('sha256', WEBHOOK_SECRET).update(event).digest('hex');
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await http().post('/razorpay/webhook').set('Content-Type', 'application/json').set('x-razorpay-signature', signature).send(event).expect(200);
      }
      // The app comes back and verifies too: same result, nothing applied twice.
      const late = await http()
        .post('/customer/payments/verify')
        .set(customer.auth)
        .send({ orderId: order.orderId, razorpayPaymentId: 'pay_hook1', signature: sign(order.orderId, 'pay_hook1') })
        .expect(200);
      expect(late.body.status).toBe('paid');
      expect(await shopBalance(shop.id)).toBe(5000);
      expect(await transactions.countDocuments({ type: TransactionType.PAID_ONLINE })).toBe(1);
      expect((await http().get('/customer/payments').set(customer.auth).expect(200)).body).toHaveLength(1);
    });

    it('without Razorpay keys online payments are off', async () => {
      env.RAZORPAY_KEY_SECRET = undefined;
      const customer = await newAccount();
      expect((await http().get('/customer/payments/summary').set(customer.auth).expect(200)).body.enabled).toBe(false);
      const off = await http().post('/customer/payments/order').set(customer.auth).send({ amount: 5000 }).expect(503);
      expect(off.body.code).toBe('payments_unavailable');
      await http().post('/customer/payments/order').set(customer.auth).send({ amount: 50 }).expect(400);
    });
  });

  describe('Kaapy wallet pays udhaar automatically', () => {
    const give = (auth: Record<string, string>, khataId: string, amount: number) =>
      http().post(`/customers/${khataId}/transactions`).set(auth).send({ amount, clientRequestId: randomUUID(), type: 'gave' });

    it('a "You gave" is paid from the wallet first; the rest is normal udhaar within the limit', async () => {
      const customer = await newAccount({ walletBalance: 20000 });
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);

      const first = await give(shop.auth, khata.id, 15000).expect(201);
      expect(first.body.balance).toBe(0);
      expect(await walletOf(customer.id)).toBe(5000);
      expect(await shopBalance(shop.id)).toBe(15000);
      const entries = await transactions.find({ customerId: khata._id }).sort({ _id: 1 }).lean();
      expect(entries.map((entry) => [entry.type, entry.amount, entry.balanceAfter])).toEqual([
        ['gave', 15000, 15000],
        ['wallet_paid', 15000, 0],
      ]);

      // ₹50 wallet left + ₹100 limit: ₹150 more fits, ₹50 from the wallet and ₹100 as udhaar.
      await give(shop.auth, khata.id, 15000).expect(201);
      expect(await balanceOf(khata._id)).toBe(10000);
      expect(await walletOf(customer.id)).toBe(0);
      const over = await give(shop.auth, khata.id, 100).expect(422);
      expect(over.body.code).toBe('credit_limit');
    });

    it("the owner's example: ₹100 limit + ₹100 wallet: ₹120 goes through; too much reports the full ₹200 they can spend", async () => {
      const customer = await newAccount({ walletBalance: 10000 });
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);
      const tooMuch = await give(shop.auth, khata.id, 25000).expect(422);
      expect(tooMuch.body).toMatchObject({ available: 20000, code: 'credit_limit' });
      expect(await walletOf(customer.id)).toBe(10000); // refused: the wallet is untouched
      await give(shop.auth, khata.id, 12000).expect(201);
      expect(await balanceOf(khata._id)).toBe(2000); // ₹100 from the wallet, ₹20 as udhaar
      expect(await walletOf(customer.id)).toBe(0);
    });

    it('with credit off, udhaar fully paid by the wallet is still allowed; a suspended customer gets no udhaar', async () => {
      const off = await newAccount({ creditTermsAcceptedAt: null, walletBalance: 5000 });
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);
      await give(shop.auth, khata.id, 5000).expect(201);
      expect(await walletOf(off.id)).toBe(0);
      expect((await give(shop.auth, khata.id, 100).expect(422)).body.code).toBe('credit_off');

      await accounts.updateOne({ _id: off.id }, { $set: { creditTermsAcceptedAt: new Date(), suspendedAt: new Date() } });
      expect((await give(shop.auth, khata.id, 100).expect(422)).body.code).toBe('credit_limit');
    });
  });

  describe('cash advance at a shop goes into the Kaapy wallet', () => {
    const entry = (auth: Record<string, string>, khataId: string, type: 'gave' | 'got', amount: number) =>
      http().post(`/customers/${khataId}/transactions`).set(auth).send({ amount, clientRequestId: randomUUID(), type });

    it("the owner's example: ₹160 wallet, ₹100 cash advance at a shop → ₹260 wallet, spendable at any shop", async () => {
      const customer = await newAccount({ walletBalance: 16000 });
      const shop = await newShop();
      await shops.updateOne({ _id: shop.id }, { $set: { payoutBalance: 10000 } }); // ₹100 in the shop's Kaapy balance
      const other = await newShop('Gupta Kirana');
      const khata = await khataAt(shop.id, 0);

      const got = await entry(shop.auth, khata.id, 'got', 10000).expect(201);
      expect(got.body.balance).toBe(0); // no advance kept at this shop
      expect(got.body.transaction).toMatchObject({ toWallet: 10000, type: 'got' });
      expect(await walletOf(customer.id)).toBe(26000);
      expect(await shopBalance(shop.id)).toBe(0); // the shop kept the cash: its Kaapy balance paid for it
      const entries = await transactions.find({ customerId: khata._id }).sort({ _id: 1 }).lean();
      expect(entries.map((item) => [item.type, item.amount, item.balanceAfter])).toEqual([
        ['got', 10000, -10000],
        ['to_wallet', 10000, 0],
      ]);
      const ledger = (await http().get(`/customers/${khata.id}/transactions`).set(shop.auth).expect(200)).body;
      expect(ledger.items.map((item: { type: string }) => item.type)).toEqual(['to_wallet', 'got']);

      // Spent at another shop: paid from the wallet.
      const otherKhata = await khataAt(other.id, 0);
      await entry(other.auth, otherKhata.id, 'gave', 20000).expect(201);
      expect(await balanceOf(otherKhata._id)).toBe(0);
      expect(await walletOf(customer.id)).toBe(6000);
      expect(await shopBalance(other.id)).toBe(20000);

      // The message says where the money went, and no advance.
      const text = buildNotificationMessage({
        amount: 10000,
        balanceAfter: -10000,
        createdAt: new Date('2026-12-14T06:00:00.000Z'),
        note: null,
        shopName: 'Sharma Store',
        toWallet: 10000,
        type: 'got',
      });
      expect(text).toContain('Rs.100 received');
      expect(text).toContain('No dues. Rs.100 added to your Kaapy wallet.');
      expect(text).not.toContain('Advance');
    });

    it("the owner's rule: the shop can add to a customer's wallet only what its own Kaapy balance covers", async () => {
      const customer = await newAccount({ walletBalance: 16000 });
      const shop = await newShop();
      await shops.updateOne({ _id: shop.id }, { $set: { payoutBalance: 5000 } }); // only ₹50
      const khata = await khataAt(shop.id, 0);

      // ₹100 to add, ₹50 balance: refused, nothing changes.
      const refused = await entry(shop.auth, khata.id, 'got', 10000).expect(422);
      expect(refused.body).toMatchObject({ available: 5000, code: 'shop_balance_low', max: 5000 });
      expect(await walletOf(customer.id)).toBe(16000);
      expect(await shopBalance(shop.id)).toBe(5000);
      expect(await balanceOf(khata._id)).toBe(0);
      expect(await transactions.countDocuments({ customerId: khata._id })).toBe(0);

      // ₹50 fits.
      await entry(shop.auth, khata.id, 'got', 5000).expect(201);
      expect(await walletOf(customer.id)).toBe(21000);
      expect(await shopBalance(shop.id)).toBe(0);

      // Nothing left in the shop's balance: no more wallet money, but paying off udhaar always works.
      expect((await entry(shop.auth, khata.id, 'got', 100).expect(422)).body).toMatchObject({ available: 0, max: 0 });
      await customers.updateOne({ _id: khata._id }, { $set: { balance: 3000 } }); // owes ₹30
      expect((await entry(shop.auth, khata.id, 'got', 5000).expect(422)).body).toMatchObject({ available: 0, max: 3000 });
      await entry(shop.auth, khata.id, 'got', 3000).expect(201);
      expect(await balanceOf(khata._id)).toBe(0);
    });

    it('only the cash beyond what is owed goes to the wallet; customers without the app keep the advance', async () => {
      const customer = await newAccount();
      const shop = await newShop();
      await shops.updateOne({ _id: shop.id }, { $set: { payoutBalance: 10000 } });
      const khata = await khataAt(shop.id, 3000);
      await entry(shop.auth, khata.id, 'got', 10000).expect(201);
      expect(await balanceOf(khata._id)).toBe(0);
      expect(await walletOf(customer.id)).toBe(7000);
      expect(await shopBalance(shop.id)).toBe(3000);

      const noApp = await customers.create({ balance: 0, name: 'No App', phone: '+919000000001', shopId: new Types.ObjectId(shop.id) });
      await entry(shop.auth, noApp.id, 'got', 5000).expect(201);
      expect(await balanceOf(noApp._id)).toBe(-5000);
      expect(await transactions.countDocuments({ customerId: noApp._id, type: TransactionType.TO_WALLET })).toBe(0);
    });
  });

  describe('shop bank details and withdrawals', () => {
    const bankDetails = { accountNumber: '123456789012', accountType: 'savings', holderName: 'Ramesh Sharma', ifsc: 'hdfc0001234' };

    it("the owner's example: ₹20 udhaar is due to the shop until it withdraws it; then received; ₹10 more is due again", async () => {
      const customer = await newAccount();
      const shop = await newShop();
      await http().put('/shops/me/bank').set(shop.auth).send(bankDetails).expect(200);
      const khata = await khataAt(shop.id, 0);
      const gave = (amount: number) =>
        http().post(`/customers/${khata.id}/transactions`).set(shop.auth).send({ amount, clientRequestId: randomUUID(), type: 'gave' }).expect(201);
      const shopView = async () => {
        const ledger = (await http().get(`/customers/${khata.id}/transactions`).set(shop.auth).expect(200)).body;
        const summary = await summarizeCustomerBalances(customers, new Types.ObjectId(shop.id));
        return { balance: ledger.balance, receivedFromKaapy: ledger.receivedFromKaapy, shopDue: ledger.shopDue, totalDue: summary.totalDue };
      };

      await gave(2000);
      expect(await shopView()).toEqual({ balance: 2000, receivedFromKaapy: 0, shopDue: 2000, totalDue: 2000 });

      // The shop withdraws the ₹20: it has its money; the customer still owes ₹20 (to Kaapy).
      const first = (await http().post('/shops/me/withdrawals').set(shop.auth).send({ amount: 2000, clientRequestId: randomUUID() }).expect(201)).body;
      expect(await shopView()).toEqual({ balance: 2000, receivedFromKaapy: 2000, shopDue: 0, totalDue: 0 });
      const mine = (await http().get('/customer/payments/summary').set(customer.auth).expect(200)).body;
      expect(mine.due.total).toBe(2000);

      // ₹10 more: due to the shop right away.
      await gave(1000);
      expect(await shopView()).toEqual({ balance: 3000, receivedFromKaapy: 2000, shopDue: 1000, totalDue: 1000 });

      // A withdrawal the bank refused was never received: due again.
      await http().post(`/admin/withdrawals/${first.id}/failed`).set(admin).send({ reason: 'Bank rejected' }).expect(200);
      expect(await shopView()).toEqual({ balance: 3000, receivedFromKaapy: 0, shopDue: 3000, totalDue: 3000 });

      // The customer pays ₹30 online: Kaapy is repaid, but the shop hasn't withdrawn the ₹30 in its wallet: still due.
      await pay(customer.auth, 3000);
      expect(await shopView()).toEqual({ balance: 0, receivedFromKaapy: 0, shopDue: 3000, totalDue: 3000 });
      expect(await shopBalance(shop.id)).toBe(3000);
      await http().post('/shops/me/withdrawals').set(shop.auth).send({ amount: 3000, clientRequestId: randomUUID() }).expect(201);
      expect(await shopView()).toEqual({ balance: 0, receivedFromKaapy: 0, shopDue: 0, totalDue: 0 });
    });

    it('due until withdrawn never counts money that is gone: cash taken for withdrawn Kaapy udhaar, then udhaar while owing Kaapy', async () => {
      await newAccount();
      const shop = await newShop();
      await http().put('/shops/me/bank').set(shop.auth).send(bankDetails).expect(200);
      const khata = await khataAt(shop.id, 0);
      const entry = (type: 'gave' | 'got', amount: number) =>
        http().post(`/customers/${khata.id}/transactions`).set(shop.auth).send({ amount, clientRequestId: randomUUID(), type }).expect(201);
      const shopView = async () => {
        const ledger = (await http().get(`/customers/${khata.id}/transactions`).set(shop.auth).expect(200)).body;
        const summary = await summarizeCustomerBalances(customers, new Types.ObjectId(shop.id));
        return { kaapyMoney: await shopBalance(shop.id), shopDue: ledger.shopDue, totalDue: summary.totalDue };
      };

      // ₹100 Kaapy-credit udhaar, withdrawn; then the shop also takes ₹100 cash for it: paid twice, owes Kaapy ₹100.
      await entry('gave', 10000);
      await http().post('/shops/me/withdrawals').set(shop.auth).send({ amount: 10000, clientRequestId: randomUUID() }).expect(201);
      await entry('got', 10000);
      expect(await shopView()).toEqual({ kaapyMoney: -10000, shopDue: 0, totalDue: 0 });

      // ₹21 more udhaar: Kaapy pays it, but that only brings the debt to ₹79. Nothing to withdraw, so nothing "due".
      await entry('gave', 2100);
      expect(await shopView()).toEqual({ kaapyMoney: -7900, shopDue: 0, totalDue: 0 });
    });

    it('a shop whose due drifted above its Kaapy money is corrected when its khatas are read', async () => {
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);
      await customers.updateOne({ _id: khata._id }, { $set: { walletUnsettled: 20000 } });
      await shops.updateOne({ _id: shop.id }, { $set: { payoutBalance: -7900 } });

      // Opening the khata (any shop read of its customers) runs the check first.
      const ledger = (await http().get(`/customers/${khata.id}/transactions`).set(shop.auth).expect(200)).body;
      expect(ledger.shopDue).toBe(0);
      expect((await summarizeCustomerBalances(customers, new Types.ObjectId(shop.id))).totalDue).toBe(0);
      expect((await customers.findById(khata._id).lean())?.walletUnsettled).toBe(0);
      // Only the "due" count is corrected; the shop's Kaapy money is untouched.
      expect(await shopBalance(shop.id)).toBe(-7900);
    });

    it('bank details: IFSC fills bank and branch; the number is stored encrypted, apps see the last 4', async () => {
      const shop = await newShop();
      expect((await http().get('/shops/me/bank').set(shop.auth).expect(200)).body).toEqual({});
      expect((await http().get('/banks/ifsc/HDFC0001234').set(shop.auth).expect(200)).body).toMatchObject({ bank: 'HDFC Bank', branch: 'MG Road' });
      expect((await http().get('/banks/ifsc/ABCD0999999').set(shop.auth).expect(404)).body.code).toBe('ifsc_not_found');

      const saved = (await http().put('/shops/me/bank').set(shop.auth).send(bankDetails).expect(200)).body;
      expect(saved).toMatchObject({ accountNumberLast4: '9012', bankName: 'HDFC Bank', branch: 'MG Road', city: 'Pune', ifsc: 'HDFC0001234' });
      expect(saved.accountNumber).toBeUndefined();
      const stored = (await shops.findById(shop.id).lean())!.bankDetails!;
      expect(stored.accountNumberEnc).not.toContain('123456789012');

      await http().put('/shops/me/bank').set(shop.auth).send({ ...bankDetails, accountNumber: '12ab' }).expect(400);
      env.BANK_DETAILS_KEY = undefined;
      expect((await http().put('/shops/me/bank').set(shop.auth).send(bankDetails).expect(503)).body.code).toBe('bank_details_unavailable');
    });

    it("the owner's example: ₹160 wallet + ₹100 credit, ₹250 udhaar: the shop sees ₹250 due until it withdraws it", async () => {
      const customer = await newAccount({ walletBalance: 16000 });
      const shop = await newShop();
      await http().put('/shops/me/bank').set(shop.auth).send(bankDetails).expect(200);
      const khata = await khataAt(shop.id, 0);
      const entry = (type: 'gave' | 'got', amount: number) =>
        http().post(`/customers/${khata.id}/transactions`).set(shop.auth).send({ amount, clientRequestId: randomUUID(), type }).expect(201);
      const withdraw = async (amount: number) =>
        (await http().post('/shops/me/withdrawals').set(shop.auth).send({ amount, clientRequestId: randomUUID() }).expect(201)).body;
      const shopView = async () => {
        const ledger = (await http().get(`/customers/${khata.id}/transactions`).set(shop.auth).expect(200)).body;
        const summary = await summarizeCustomerBalances(customers, new Types.ObjectId(shop.id));
        return { balance: ledger.balance, shopDue: ledger.shopDue, totalDue: summary.totalDue };
      };

      // ₹160 from the wallet, ₹90 Kaapy credit: the customer owes ₹90, but the shop gave ₹250 and hasn't withdrawn any.
      await entry('gave', 25000);
      expect(await walletOf(customer.id)).toBe(0);
      expect(await shopBalance(shop.id)).toBe(25000);
      expect(await shopView()).toEqual({ balance: 9000, shopDue: 25000, totalDue: 25000 });

      // Withdrawing it all: received, nothing due. A refused withdrawal makes it due again.
      const all = await withdraw(25000);
      expect(await shopView()).toEqual({ balance: 9000, shopDue: 0, totalDue: 0 });
      await http().post(`/admin/withdrawals/${all.id}/failed`).set(admin).send({ reason: 'Bank rejected' }).expect(200);
      expect(await shopView()).toEqual({ balance: 9000, shopDue: 25000, totalDue: 25000 });

      // Part withdrawn (the Kaapy-credit ₹90 settles first), then the customer pays ₹90 cash:
      // Kaapy takes ₹90 back from the shop's wallet, which leaves ₹70 there, still due.
      await withdraw(9000);
      expect(await shopView()).toEqual({ balance: 9000, shopDue: 16000, totalDue: 16000 });
      await entry('got', 9000);
      expect(await shopBalance(shop.id)).toBe(7000);
      expect(await shopView()).toEqual({ balance: 0, shopDue: 7000, totalDue: 7000 });
      await withdraw(7000);
      expect(await shopView()).toEqual({ balance: 0, shopDue: 0, totalDue: 0 });
    });

    it("the owner's example: a deposit changes nothing the shop sees; its due stays until it withdraws", async () => {
      // ₹100 wallet + ₹100 credit: ₹200 udhaar is ₹100 from the wallet and ₹100 Kaapy credit.
      const customer = await newAccount({ walletBalance: 10000 });
      const shop = await newShop();
      await http().put('/shops/me/bank').set(shop.auth).send(bankDetails).expect(200);
      const khata = await khataAt(shop.id, 0);
      await http().post(`/customers/${khata.id}/transactions`).set(shop.auth).send({ amount: 20000, clientRequestId: randomUUID(), type: 'gave' }).expect(201);
      const shopView = async () => {
        const ledger = (await http().get(`/customers/${khata.id}/transactions`).set(shop.auth).expect(200)).body;
        return {
          entries: ledger.items.map((item: { type: string }) => item.type),
          shopDue: ledger.shopDue,
          totalDue: (await summarizeCustomerBalances(customers, new Types.ObjectId(shop.id))).totalDue,
        };
      };
      const before = { entries: ['wallet_paid', 'gave'], shopDue: 20000, totalDue: 20000 };
      expect(await shopView()).toEqual(before);

      // ₹100 deposit repays the Kaapy credit: the customer owes nothing, the shop sees no change and no entry.
      await pay(customer.auth, 10000);
      expect(await balanceOf(khata._id)).toBe(0);
      expect(await shopBalance(shop.id)).toBe(20000);
      expect(await shopView()).toEqual(before);
      // Another deposit with nothing due goes to the wallet only.
      await pay(customer.auth, 5000);
      expect(await walletOf(customer.id)).toBe(5000);
      expect(await shopView()).toEqual(before);

      // Withdrawn: nothing due.
      await http().post('/shops/me/withdrawals').set(shop.auth).send({ amount: 20000, clientRequestId: randomUUID() }).expect(201);
      expect(await shopView()).toMatchObject({ shopDue: 0, totalDue: 0 });
    });

    it('withdraw: needs bank details and balance; no fee; staff pay or fail it (failed returns the money)', async () => {
      const shop = await newShop();
      await shops.updateOne({ _id: shop.id }, { $set: { payoutBalance: 50000 } });
      const withdraw = (amount: number, clientRequestId = randomUUID()) =>
        http().post('/shops/me/withdrawals').set(shop.auth).send({ amount, clientRequestId });

      expect((await withdraw(10000).expect(400)).body.code).toBe('bank_details_required');
      await http().put('/shops/me/bank').set(shop.auth).send(bankDetails).expect(200);
      expect((await withdraw(60000).expect(400)).body.code).toBe('insufficient_balance');

      // No fee: Kaapy's 1% of interest is kept when interest is charged, not here.
      expect((await http().get('/shops/me/withdrawals').set(shop.auth).expect(200)).body).toMatchObject({
        available: 50000,
        balance: 50000,
        feesOwed: 0,
      });

      const id = randomUUID();
      const created = (await withdraw(30000, id).expect(201)).body;
      expect(created).toMatchObject({ amount: 30000, bank: { accountNumberLast4: '9012' }, feesDeducted: 0, netAmount: 30000, status: 'pending' });
      expect(new Date(created.payBy).getTime() - new Date(created.createdAt).getTime()).toBe(DAY);
      expect((await withdraw(30000, id).expect(200)).body.id).toBe(created.id); // retry: same one
      expect(await shopBalance(shop.id)).toBe(20000);

      const listed = (await http().get('/admin/withdrawals?status=pending').set(admin).expect(200)).body;
      expect(listed).toEqual([
        expect.objectContaining({ bank: expect.objectContaining({ accountNumber: '123456789012', bankName: 'HDFC Bank' }), shopName: 'Sharma Store' }),
      ]);

      const failed = (await http().post(`/admin/withdrawals/${created.id}/failed`).set(admin).send({ reason: 'Bank rejected' }).expect(200)).body;
      expect(failed).toMatchObject({ failureReason: 'Bank rejected', status: 'failed' });
      expect(await shopBalance(shop.id)).toBe(50000);
      expect((await http().post(`/admin/withdrawals/${created.id}/paid`).set(admin).send({ reference: 'IMPS 1' }).expect(409)).body.code).toBe('not_pending');
      const again = (await withdraw(50000).expect(201)).body;
      expect(again).toMatchObject({ feesDeducted: 0, netAmount: 50000 });
      const paid = (await http().post(`/admin/withdrawals/${again.id}/paid`).set(admin).send({ reference: 'IMPS 2' }).expect(200)).body;
      expect(paid).toMatchObject({ paymentReference: 'IMPS 2', status: 'paid' });
      expect(await shopBalance(shop.id)).toBe(0);
    });
  });

  describe('Kaapy limit: repayment cycles raise the score and the limit', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const entry = (auth: Record<string, string>, khataId: string, type: 'gave' | 'got', amount: number) =>
      http().post(`/customers/${khataId}/transactions`).set(auth).send({ amount, clientRequestId: randomUUID(), type }).expect(201);
    /** An account that joined `days` ago (the ladder checks account age). */
    async function member(days: number, fields: Record<string, unknown> = {}) {
      const customer = await newAccount(fields);
      await accounts.collection.updateOne({ _id: new Types.ObjectId(customer.id) }, { $set: { createdAt: new Date(Date.now() - days * DAY) } });
      return customer;
    }
    /** Moves the open cycle's start back, as if the udhaar was given `days` ago. */
    const startedDaysAgo = (days: number) => cycles.updateOne({ status: 'open' }, { $set: { startedAt: new Date(Date.now() - days * DAY) } });
    const account = async (id: string) => (await accounts.findById(id).lean())!;

    it("the owner's example: ₹100 limit, ₹100 udhaar paid back on time → score up, limit ₹250", async () => {
      const customer = await member(10);
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);
      await entry(shop.auth, khata.id, 'gave', 10000);
      expect(await cycles.findOne({ status: 'open' }).lean()).toMatchObject({ limitAtStart: 10000, peakUsed: 10000 });

      await startedDaysAgo(3);
      await entry(shop.auth, khata.id, 'got', 10000);
      expect(await cycles.findOne().lean()).toMatchObject({ limitAfter: 25000, limitBefore: 10000, points: 2, repaidCash: 10000, status: 'good' });
      expect(await account(customer.id)).toMatchObject({ creditLimit: 25000, score: 77 });
      expect(await scoreEvents.findOne().lean()).toMatchObject({ delta: 2, type: 'good_cycle' });
      expect(await limitEvents.findOne().lean()).toMatchObject({ after: 25000, before: 10000, reason: 'good_cycle' });

      // What the next step needs, for the app.
      const progress = (await cycleService.progress(new Types.ObjectId(customer.id)))!;
      expect(progress).toMatchObject({ cycle: null, goodCycles: 1, limit: 25000, max: 500000, next: { limit: 50000 } });
      expect(progress.next!.requirements.map((item) => [item.key, item.ok])).toEqual([['score', false], ['cycles', false], ['age', false]]);
    });

    it('online repayment counts too; repaid within 30 days (not 7) gives +1', async () => {
      const customer = await member(10);
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);
      await entry(shop.auth, khata.id, 'gave', 6000);
      await startedDaysAgo(12);
      await pay(customer.auth, 6000);
      expect(await cycles.findOne().lean()).toMatchObject({ points: 1, repaidOnline: 6000, status: 'good' });
      expect(await account(customer.id)).toMatchObject({ creditLimit: 25000, score: 76 });
    });

    it("doesn't count: repaid within 24 hours, under half the limit, or later than 30 days", async () => {
      const customer = await member(10);
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);

      await entry(shop.auth, khata.id, 'gave', 10000);
      await entry(shop.auth, khata.id, 'got', 10000); // at once
      await entry(shop.auth, khata.id, 'gave', 4000); // under half of ₹100
      await startedDaysAgo(2);
      await entry(shop.auth, khata.id, 'got', 4000);
      await entry(shop.auth, khata.id, 'gave', 10000);
      await startedDaysAgo(31);
      await entry(shop.auth, khata.id, 'got', 10000);

      const ended = await cycles.find().sort({ startedAt: -1 }).lean();
      expect(ended.map((cycle) => [cycle.status, cycle.reasons]).sort()).toEqual([
        ['not_counted', ['late']],
        ['not_counted', ['low_use']],
        ['not_counted', ['too_quick']],
      ]);
      expect(await account(customer.id)).toMatchObject({ creditLimit: 10000, score: 75 });
    });

    it("wallet-paid udhaar isn't credit use; part paid back keeps the cycle open", async () => {
      await member(10, { walletBalance: 10000 });
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);
      await entry(shop.auth, khata.id, 'gave', 10000);
      expect(await cycles.countDocuments()).toBe(0);

      await entry(shop.auth, khata.id, 'gave', 8000);
      await startedDaysAgo(2);
      await entry(shop.auth, khata.id, 'got', 3000);
      expect(await cycles.findOne().lean()).toMatchObject({ repaidCash: 3000, status: 'open' });
    });

    it('another good cycle within 7 days gives nothing; the ladder needs account age', async () => {
      const customer = await member(3);
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);
      await entry(shop.auth, khata.id, 'gave', 10000);
      await startedDaysAgo(2);
      await entry(shop.auth, khata.id, 'got', 10000);
      // Good (+2), but the account is 3 days old: ₹250 needs 7 days.
      expect(await cycles.findOne().lean()).toMatchObject({ points: 2, status: 'good', stepBlockers: ['age'] });
      expect(await account(customer.id)).toMatchObject({ creditLimit: 10000, score: 77 });

      await entry(shop.auth, khata.id, 'gave', 10000);
      await startedDaysAgo(2);
      await entry(shop.auth, khata.id, 'got', 10000);
      expect(await cycles.findOne({ status: 'not_counted' }).lean()).toMatchObject({ reasons: ['too_soon'] });
      expect((await account(customer.id)).score).toBe(77);
    });

    it('a partly paid bill freezes the next step; the freeze is used up by good cycles', async () => {
      const customer = await member(30, { limitFreezeCycles: 1 });
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);
      await entry(shop.auth, khata.id, 'gave', 10000);
      await startedDaysAgo(2);
      await entry(shop.auth, khata.id, 'got', 10000);
      expect(await cycles.findOne().lean()).toMatchObject({ points: 2, stepBlockers: ['frozen'] });
      expect(await account(customer.id)).toMatchObject({ creditLimit: 10000, limitFreezeCycles: 0 });
    });

    it('nobody goes above ₹5,000: older higher limits read as the cap', async () => {
      const customer = await member(400, { creditLimit: 900000 });
      const shop = await newShop();
      const khata = await khataAt(shop.id, 0);
      const refused = await http()
        .post(`/customers/${khata.id}/transactions`)
        .set(shop.auth)
        .send({ amount: 500100, clientRequestId: randomUUID(), type: 'gave' })
        .expect(422);
      expect(refused.body).toMatchObject({ available: 500000, code: 'credit_limit' });
      expect((await cycleService.progress(new Types.ObjectId(customer.id)))!).toMatchObject({ limit: 500000, next: null });
    });
  });
});
