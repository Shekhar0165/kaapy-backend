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
import { AdminController } from '../src/admin/admin.controller.js';
import { AdminService } from '../src/admin/admin.service.js';
import { SessionService } from '../src/auth/session.service.js';
import { newRef, normalizeRef, REF_PATTERN } from '../src/common/ref.js';
import { RefBackfillService } from '../src/common/ref-backfill.js';
import { createValidationPipe } from '../src/common/validation.js';
import { AdminKeyGuard } from '../src/credit/admin-key.guard.js';
import { CashOutService } from '../src/credit/cash-out.service.js';
import { CashOut, CashOutDocument, CashOutSchema } from '../src/credit/schemas/cash-out.schema.js';
import { ComplaintModelsModule } from '../src/complaints/complaint-models.module.js';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { CustomerJwtAuthGuard } from '../src/customer-app/customer-jwt.guard.js';
import { CustomerAccount, CustomerAccountDocument } from '../src/customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument, CustomerSchema } from '../src/customer/schemas/customer.schema.js';
import { FirebaseService } from '../src/firebase/firebase.service.js';
import { CustomerHistoryController, ShopHistoryController } from '../src/history/history.controller.js';
import { HistoryService } from '../src/history/history.service.js';
import { RecordDetailsService } from '../src/history/record-details.service.js';
import { KycGate } from '../src/kyc/kyc.gate.js';
import { KycModelsModule } from '../src/kyc/kyc-models.module.js';
import { BankCrypto } from '../src/payments/bank-crypto.js';
import { IfscService } from '../src/payments/ifsc.service.js';
import { CustomerPaymentsController, ShopWithdrawalsController } from '../src/payments/payments.controller.js';
import { PaymentsService } from '../src/payments/payments.service.js';
import { RazorpayClient } from '../src/payments/razorpay.client.js';
import { Payment, PaymentDocument, PaymentSchema } from '../src/payments/schemas/payment.schema.js';
import { Withdrawal, WithdrawalDocument, WithdrawalSchema } from '../src/payments/schemas/withdrawal.schema.js';
import { WithdrawalsService } from '../src/payments/withdrawals.service.js';
import { RedisService } from '../src/redis/redis.service.js';
import { CreditCycleModule } from '../src/score/credit-cycle.module.js';
import { ScoreEvent, ScoreEventSchema, ScoreStatement, ScoreStatementSchema } from '../src/score/schemas/score.schema.js';
import { ScoreService } from '../src/score/score.service.js';
import { JwtAuthGuard } from '../src/shop/jwt-auth.guard.js';
import { Shop, ShopDocument, ShopProvider, ShopSchema } from '../src/shop/schemas/shop.schema.js';
import { NotificationEmailService } from '../src/transaction/notification-email.service.js';
import { NotificationService } from '../src/transaction/notification.service.js';
import { Transaction, TransactionDocument, TransactionSchema, TransactionType } from '../src/transaction/schemas/transaction.schema.js';
import { TransactionController } from '../src/transaction/transaction.controller.js';
import { TransactionService } from '../src/transaction/transaction.service.js';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

const ADMIN_KEY = 'an-admin-key-that-is-long-enough-1234567890';
const KEY_SECRET = 'test_razorpay_secret';
const PHONE = '+919876533301';
const OTHER_PHONE = '+919876533302';
const DAY = 24 * 60 * 60 * 1000;

describe('normalizeRef / newRef', () => {
  it('makes KP-/WD- refs of the right shape from the safe alphabet', () => {
    const refs = new Set<string>();
    for (let index = 0; index < 2000; index++) {
      const kp = newRef('KP');
      expect(kp).toMatch(REF_PATTERN);
      expect(kp.startsWith('KP-')).toBe(true);
      expect(kp).not.toMatch(/[01IO]/);
      refs.add(kp);
    }
    expect(refs.size).toBe(2000);
    expect(newRef('WD')).toMatch(/^WD-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
  });

  it('accepts any case, spaces and missing dashes; rejects what cannot be a ref', () => {
    expect(normalizeRef('kp-7xk2-9m4q')).toBe('KP-7XK2-9M4Q');
    expect(normalizeRef(' KP 7XK2 9M4Q ')).toBe('KP-7XK2-9M4Q');
    expect(normalizeRef('kp7xk29m4q')).toBe('KP-7XK2-9M4Q');
    expect(normalizeRef('wd-3h8k-qz2m')).toBe('WD-3H8K-QZ2M');
    expect(normalizeRef('K-P7XK-29M4Q')).toBe('KP-7XK2-9M4Q');
    expect(normalizeRef('XX-7XK2-9M4Q')).toBeNull(); // unknown prefix
    expect(normalizeRef('KP-7XK2-9M4O')).toBeNull(); // O is not in the alphabet
    expect(normalizeRef('KP-7XK2-9M41')).toBeNull(); // nor 1
    expect(normalizeRef('KP-7XK2-9M4')).toBeNull(); // too short
    expect(normalizeRef('KP-7XK2-9M4QQ')).toBeNull(); // too long
    expect(normalizeRef('')).toBeNull();
    expect(normalizeRef(undefined)).toBeNull();
    expect(normalizeRef('Ravi Verma')).toBeNull();
  });
});

describe('Refs: on every record, details by ref, admin lookup, backfill', () => {
  let replSet: MongoMemoryReplSet;
  let app: INestApplication<Server>;
  let jwt: JwtService;
  let customers: Model<CustomerDocument>;
  let transactions: Model<TransactionDocument>;
  let accounts: Model<CustomerAccountDocument>;
  let shops: Model<ShopDocument>;
  let payments: Model<PaymentDocument>;
  let withdrawals: Model<WithdrawalDocument>;
  let cashOuts: Model<CashOutDocument>;
  let cashOutService: CashOutService;
  let backfill: RefBackfillService;
  const env: Record<string, string | undefined> = { ADMIN_API_KEY: ADMIN_KEY, RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: KEY_SECRET };
  const fetchMock = vi.fn();

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(replSet.getUri('kaapy-refs-test')),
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
      controllers: [
        TransactionController,
        CustomerPaymentsController,
        ShopWithdrawalsController,
        ShopHistoryController,
        CustomerHistoryController,
        AdminController,
      ],
      providers: [
        KycGate,
        TransactionService,
        NotificationService,
        PaymentsService,
        WithdrawalsService,
        CashOutService,
        RazorpayClient,
        BankCrypto,
        IfscService,
        HistoryService,
        RecordDetailsService,
        RefBackfillService,
        AdminService,
        ScoreService,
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
    app = moduleRef.createNestApplication<INestApplication<Server>>({ logger: false });
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    jwt = moduleRef.get(JwtService);
    customers = moduleRef.get(getModelToken(Customer.name));
    transactions = moduleRef.get(getModelToken(Transaction.name));
    accounts = moduleRef.get(getModelToken(CustomerAccount.name));
    shops = moduleRef.get(getModelToken(Shop.name));
    payments = moduleRef.get(getModelToken(Payment.name));
    withdrawals = moduleRef.get(getModelToken(Withdrawal.name));
    cashOuts = moduleRef.get(getModelToken(CashOut.name));
    cashOutService = moduleRef.get(CashOutService);
    backfill = moduleRef.get(RefBackfillService);
    for (const model of [customers, transactions, accounts, shops, payments, withdrawals, cashOuts] as Model<unknown>[]) {
      await model.createCollection();
      await model.syncIndexes();
    }
    let orders = 0;
    fetchMock.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url === 'https://api.razorpay.com/v1/orders') {
        const body = JSON.parse(init!.body!) as { amount: number };
        orders += 1;
        return new Response(JSON.stringify({ amount: body.amount, currency: 'INR', id: `order_ref${orders}`, status: 'created' }));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
  }, 180000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await app?.close();
    await replSet?.stop();
  });

  const http = () => request(app.getHttpServer());
  const admin = { 'x-admin-key': ADMIN_KEY };
  const loose = (ref: string) => ref.toLowerCase().replace(/-/g, ' ');

  async function newShop(name: string) {
    const shop = await shops.create({
      address: 'x',
      bankDetails: {
        accountNumberEnc: 'x',
        accountNumberLast4: '9012',
        accountType: 'savings',
        bankName: 'HDFC Bank',
        branch: 'MG Road',
        city: 'Pune',
        holderName: 'Owner',
        ifsc: 'HDFC0001234',
        updatedAt: new Date(),
      },
      fullName: 'Owner',
      gmail: `${randomUUID()}@gmail.com`,
      isGmailVerify: true,
      passwordHash: 'x',
      payoutUpiId: 'shop@upi',
      provider: ShopProvider.GAMIL,
      shopName: name,
    });
    const token = await jwt.signAsync({ gmail: 'x@gmail.com', sub: shop.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: shop.id as string };
  }

  async function newAccount(phone: string, fields: Record<string, unknown> = {}) {
    const account = await accounts.create({
      creditTermsAcceptedAt: new Date(Date.now() - 30 * DAY),
      email: `${randomUUID()}@gmail.com`,
      phone,
      ...fields,
    });
    const token = await jwt.signAsync({ role: 'customer', sub: account.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: account.id as string };
  }

  async function pay(auth: Record<string, string>, amount: number) {
    const order = (await http().post('/customer/payments/order').set(auth).send({ amount }).expect(201)).body;
    const razorpayPaymentId = `pay_${randomUUID().slice(0, 8)}`;
    const signature = createHmac('sha256', KEY_SECRET).update(`${order.orderId}|${razorpayPaymentId}`).digest('hex');
    return (await http().post('/customer/payments/verify').set(auth).send({ orderId: order.orderId, razorpayPaymentId, signature }).expect(200)).body;
  }

  it('every create path gives a unique ref; lists, details and admin lookups use it', async () => {
    const sharma = await newShop('Sharma Store');
    const gupta = await newShop('Gupta Dairy');
    const ravi = await newAccount(PHONE, { name: 'Ravi Verma', walletBalance: 5000 });
    const meena = await newAccount(OTHER_PHONE, { name: 'Meena' });
    const khata = await customers.create({ balance: 0, name: 'Ravi (Sharma)', phone: PHONE, shopId: new Types.ObjectId(sharma.id) });

    // ---- gave, paid partly from the Kaapy wallet: gave + wallet_paid entries
    const gave = (
      await http()
        .post(`/customers/${khata.id as string}/transactions`)
        .set(sharma.auth)
        .send({ amount: 8000, clientRequestId: randomUUID(), note: 'Ration', type: 'gave' })
        .expect(201)
    ).body;
    expect(gave.transaction.ref).toMatch(REF_PATTERN);
    expect(gave.transaction.ref.startsWith('KP-')).toBe(true);
    const walletPaid = await transactions.findOne({ customerId: khata._id, type: TransactionType.WALLET_PAID }).lean();
    expect(walletPaid?.ref).toMatch(REF_PATTERN);
    expect(walletPaid).toMatchObject({ amount: 5000 });

    // ---- got, with the extra cash moved into the Kaapy wallet: got + to_wallet entries
    const got = (
      await http()
        .post(`/customers/${khata.id as string}/transactions`)
        .set(sharma.auth)
        .send({ amount: 5000, clientRequestId: randomUUID(), type: 'got' })
        .expect(201)
    ).body;
    expect(got.transaction).toMatchObject({ fromShopWallet: 3000, toWallet: 2000 });
    expect(got.transaction.ref).toMatch(REF_PATTERN);
    const toWallet = await transactions.findOne({ customerId: khata._id, type: TransactionType.TO_WALLET }).lean();
    expect(toWallet?.ref).toMatch(REF_PATTERN);

    // A retry answers with the same entry and ref.
    const list = (await http().get(`/customers/${khata.id as string}/transactions`).set(sharma.auth).expect(200)).body;
    expect(list.items.map((item: { ref: string }) => item.ref)).toEqual(
      expect.arrayContaining([gave.transaction.ref, got.transaction.ref, walletPaid!.ref, toWallet!.ref]),
    );

    // ---- online payment: payment + paid_online entry at Gupta
    const guptaKhata = await customers.create({ balance: 4000, name: 'Ravi (Gupta)', phone: PHONE, shopId: new Types.ObjectId(gupta.id) });
    const payment = await pay(ravi.auth, 6000);
    expect(payment.ref).toMatch(REF_PATTERN);
    expect(payment.ref.startsWith('KP-')).toBe(true);
    const paidOnline = await transactions.findOne({ customerId: guptaKhata._id, type: TransactionType.PAID_ONLINE }).lean();
    expect(paidOnline?.ref).toMatch(REF_PATTERN);
    const paymentList = (await http().get('/customer/payments').set(ravi.auth).expect(200)).body;
    expect(paymentList[0].ref).toBe(payment.ref);

    // ---- withdrawal (WD-)
    const withdrawal = (
      await http().post('/shops/me/withdrawals').set(sharma.auth).send({ amount: 1000, clientRequestId: randomUUID() }).expect(201)
    ).body;
    expect(withdrawal.ref).toMatch(/^WD-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    const summary = (await http().get('/shops/me/withdrawals').set(sharma.auth).expect(200)).body;
    expect(summary.items[0].ref).toBe(withdrawal.ref);

    // ---- cash-out: cash_out + kaapy_paid entry (Meena's khata at Sharma)
    const meenaKhata = await customers.create({ balance: 2500, name: 'Meena (Sharma)', phone: OTHER_PHONE, shopId: new Types.ObjectId(sharma.id) });
    const cashOut = await cashOutService.cashOut(sharma.id, meenaKhata.id as string);
    expect(cashOut.ref).toMatch(REF_PATTERN);
    const kaapyPaid = await transactions.findOne({ customerId: meenaKhata._id, type: TransactionType.KAAPY_PAID }).lean();
    expect(kaapyPaid?.ref).toMatch(REF_PATTERN);

    // ---- every record has a different ref
    const all = [
      ...(await transactions.find().lean()).map((doc) => doc.ref),
      ...(await payments.find().lean()).map((doc) => doc.ref),
      ...(await withdrawals.find().lean()).map((doc) => doc.ref),
      ...(await cashOuts.find().lean()).map((doc) => doc.ref),
    ];
    expect(all.every((ref) => typeof ref === 'string' && REF_PATTERN.test(ref))).toBe(true);
    expect(new Set(all).size).toBe(all.length);

    // ---- history lists carry refs
    const shopHistory = (await http().get('/shops/me/history').set(sharma.auth).expect(200)).body;
    expect(shopHistory.items.every((item: { ref: string }) => REF_PATTERN.test(item.ref))).toBe(true);
    expect(shopHistory.items.map((item: { ref: string }) => item.ref)).toEqual(expect.arrayContaining([withdrawal.ref, cashOut.ref, gave.transaction.ref]));
    const customerHistory = (await http().get('/customer/history').set(ravi.auth).expect(200)).body;
    expect(customerHistory.items.every((item: { ref: string }) => REF_PATTERN.test(item.ref))).toBe(true);
    expect(customerHistory.items.map((item: { ref: string }) => item.ref)).toEqual(expect.arrayContaining([payment.ref, gave.transaction.ref]));

    // ---- shop details: the gave, with what the wallet and Kaapy paid, linked to its wallet_paid entry
    const gaveDetails = (await http().get(`/shops/me/history/items/${gave.transaction.ref as string}`).set(sharma.auth).expect(200)).body;
    expect(gaveDetails).toMatchObject({
      amount: 8000,
      balanceAfter: 8000,
      customer: { id: khata.id, name: 'Ravi (Sharma)' },
      moneyMoved: { kaapyPaidShop: 3000, walletPaid: 5000 },
      note: 'Ration',
      ref: gave.transaction.ref,
      related: [{ amount: 5000, ref: walletPaid!.ref, source: 'entry', type: 'wallet_paid' }],
      shop: { id: sharma.id, name: 'Sharma Store' },
      source: 'entry',
      type: 'gave',
    });
    expect(gaveDetails.notification.status).toBeDefined();
    expect(gaveDetails.shopId).toBeUndefined(); // admin-only fields stay out
    // Any spelling of the ref.
    await http().get(`/shops/me/history/items/${gave.transaction.ref.toLowerCase().replace(/-/g, '')}`).set(sharma.auth).expect(200);
    const walletDetails = (await http().get(`/shops/me/history/items/${walletPaid!.ref}`).set(sharma.auth).expect(200)).body;
    expect(walletDetails).toMatchObject({ moneyMoved: { walletPaid: 5000 }, related: [{ ref: gave.transaction.ref, type: 'gave' }], type: 'wallet_paid' });

    const gotDetails = (await http().get(`/shops/me/history/items/${got.transaction.ref as string}`).set(sharma.auth).expect(200)).body;
    expect(gotDetails).toMatchObject({
      moneyMoved: { cashBackFromShopWallet: 3000, toCustomerWallet: 2000 },
      related: [{ amount: 2000, ref: toWallet!.ref, type: 'to_wallet' }],
      type: 'got',
    });

    const withdrawalDetails = (await http().get(`/shops/me/history/items/${withdrawal.ref as string}`).set(sharma.auth).expect(200)).body;
    expect(withdrawalDetails).toMatchObject({
      amount: 1000,
      bank: { accountNumberLast4: '9012', bankName: 'HDFC Bank' },
      failureReason: null,
      netAmount: 1000,
      paidAt: null,
      shop: { id: sharma.id, name: 'Sharma Store' },
      source: 'withdrawal',
      status: 'pending',
    });
    expect(JSON.stringify(withdrawalDetails)).not.toContain('accountNumberEnc');

    const cashOutDetails = (await http().get(`/shops/me/history/items/${cashOut.ref as string}`).set(sharma.auth).expect(200)).body;
    expect(cashOutDetails).toMatchObject({
      amount: 2500,
      customer: { id: meenaKhata.id, name: 'Meena (Sharma)' },
      netAmount: 2500,
      related: [{ amount: 2500, ref: kaapyPaid!.ref, type: 'kaapy_paid' }],
      source: 'cash_out',
      status: 'pending',
    });
    const kaapyPaidDetails = (await http().get(`/shops/me/history/items/${kaapyPaid!.ref}`).set(sharma.auth).expect(200)).body;
    expect(kaapyPaidDetails.related).toEqual([{ amount: 2500, ref: cashOut.ref, source: 'cash_out' }]);

    // ---- shop ownership: another shop's records, payments and paid_online entries are 404
    await http().get(`/shops/me/history/items/${gave.transaction.ref as string}`).set(gupta.auth).expect(404);
    await http().get(`/shops/me/history/items/${withdrawal.ref as string}`).set(gupta.auth).expect(404);
    await http().get(`/shops/me/history/items/${cashOut.ref as string}`).set(gupta.auth).expect(404);
    await http().get(`/shops/me/history/items/${payment.ref as string}`).set(gupta.auth).expect(404);
    await http().get(`/shops/me/history/items/${paidOnline!.ref}`).set(gupta.auth).expect(404); // never shown to the shop
    await http().get('/shops/me/history/items/KP-2222-2222').set(sharma.auth).expect(404);
    await http().get('/shops/me/history/items/not-a-ref').set(sharma.auth).expect(404);
    await http().get(`/shops/me/history/items/${gave.transaction.ref as string}`).expect(401);

    // ---- customer details: their own name, no notification, the payment's split and its entries
    const mine = (await http().get(`/customer/history/items/${gave.transaction.ref as string}`).set(ravi.auth).expect(200)).body;
    expect(mine).toMatchObject({
      balanceAfter: 8000,
      customer: { id: khata.id, name: 'Ravi Verma' },
      moneyMoved: { kaapyPaidShop: 3000, walletPaid: 5000 },
      related: [{ ref: walletPaid!.ref, type: 'wallet_paid' }],
      shop: { id: sharma.id, name: 'Sharma Store' },
      type: 'gave',
    });
    expect(mine.notification).toBeUndefined();
    const myPayment = (await http().get(`/customer/history/items/${loose(payment.ref)}`).set(ravi.auth).expect(200)).body;
    expect(myPayment).toMatchObject({
      allocation: { kaapyDebt: 0, shops: [{ amount: 4000, khataId: guptaKhata.id, shopId: gupta.id, shopName: 'Gupta Dairy' }], wallet: 2000 },
      amount: 6000,
      customer: { id: ravi.id, name: 'Ravi Verma' },
      related: [{ amount: 4000, ref: paidOnline!.ref, source: 'entry', type: 'paid_online' }],
      source: 'payment',
      status: 'paid',
    });
    const myPaidOnline = (await http().get(`/customer/history/items/${paidOnline!.ref}`).set(ravi.auth).expect(200)).body;
    expect(myPaidOnline.related).toEqual([{ amount: 6000, ref: payment.ref, source: 'payment' }]);

    // ---- customer ownership: someone else's entries and payments, withdrawals and cash-outs are 404
    await http().get(`/customer/history/items/${gave.transaction.ref as string}`).set(meena.auth).expect(404);
    await http().get(`/customer/history/items/${payment.ref as string}`).set(meena.auth).expect(404);
    await http().get(`/customer/history/items/${withdrawal.ref as string}`).set(ravi.auth).expect(404);
    await http().get(`/customer/history/items/${cashOut.ref as string}`).set(meena.auth).expect(404);
    const meenasOwn = (await http().get(`/customer/history/items/${kaapyPaid!.ref}`).set(meena.auth).expect(200)).body;
    expect(meenasOwn).toMatchObject({ customer: { name: 'Meena' }, type: 'kaapy_paid' });
    expect(meenasOwn.related).toBeUndefined(); // the cash-out itself is the shop's record

    // ---- admin: any record by ref, any spelling, with ids for linking
    await http().get(`/admin/records/${gave.transaction.ref as string}`).expect(401);
    const adminEntry = (await http().get(`/admin/records/${encodeURIComponent(` ${loose(gave.transaction.ref)} `)}`).set(admin).expect(200)).body;
    expect(adminEntry).toMatchObject({
      accountId: ravi.id,
      customerId: khata.id,
      moneyMoved: { kaapyPaidShop: 3000, walletPaid: 5000 },
      ref: gave.transaction.ref,
      shopId: sharma.id,
      source: 'entry',
    });
    const adminPayment = (await http().get(`/admin/records/${payment.ref.toLowerCase() as string}`).set(admin).expect(200)).body;
    expect(adminPayment).toMatchObject({ accountId: ravi.id, razorpayOrderId: expect.any(String), source: 'payment' });
    const adminWithdrawal = (await http().get(`/admin/records/${withdrawal.ref.replace(/-/g, '') as string}`).set(admin).expect(200)).body;
    expect(adminWithdrawal).toMatchObject({ shopId: sharma.id, source: 'withdrawal' });
    const adminCashOut = (await http().get(`/admin/records/${cashOut.ref as string}`).set(admin).expect(200)).body;
    expect(adminCashOut).toMatchObject({ customerId: meenaKhata.id, shopId: sharma.id, source: 'cash_out' });
    expect(adminCashOut.accountId).toBe(meena.id);
    await http().get('/admin/records/KP-2222-2222').set(admin).expect(404);

    // Admin transactions search: an entry's ref, or a payment's / cash-out's ref (finds the entries it made).
    const byEntryRef = (await http().get('/admin/transactions').query({ search: loose(gave.transaction.ref) }).set(admin).expect(200)).body;
    expect(byEntryRef.items.map((item: { ref: string }) => item.ref)).toEqual([gave.transaction.ref]);
    const byPaymentRef = (await http().get('/admin/transactions').query({ search: payment.ref.toLowerCase() }).set(admin).expect(200)).body;
    expect(byPaymentRef.items.map((item: { ref: string }) => item.ref)).toEqual([paidOnline!.ref]);
    const byCashOutRef = (await http().get('/admin/transactions').query({ search: cashOut.ref }).set(admin).expect(200)).body;
    expect(byCashOutRef.items.map((item: { ref: string }) => item.ref)).toEqual([kaapyPaid!.ref]);
    const byName = (await http().get('/admin/transactions').query({ search: 'Meena' }).set(admin).expect(200)).body;
    expect(byName.items.map((item: { ref: string }) => item.ref)).toEqual([kaapyPaid!.ref]);
    const paymentSearch = (await http().get('/admin/payments').query({ search: loose(payment.ref) }).set(admin).expect(200)).body;
    expect(paymentSearch.items.map((item: { ref: string }) => item.ref)).toEqual([payment.ref]);
  });

  it('refs are unique (the index), set by insertMany, and never changed', async () => {
    const indexes = await transactions.collection.indexes();
    expect(indexes.find((index) => index.name === 'ref_1')).toMatchObject({ partialFilterExpression: { ref: { $type: 'string' } }, unique: true });
    for (const model of [payments, withdrawals, cashOuts] as Model<unknown>[]) {
      expect((await model.collection.indexes()).some((index) => index.name === 'ref_1' && index.unique)).toBe(true);
    }

    const shopId = new Types.ObjectId();
    const base = { amount: 100, balanceAfter: 100, createdAt: new Date(), customerId: new Types.ObjectId(), notification: { status: 'skipped' as const }, shopId, type: TransactionType.GAVE };
    const [one, two] = await transactions.insertMany([
      { ...base, clientRequestId: randomUUID() },
      { ...base, clientRequestId: randomUUID() },
    ]);
    expect(one.ref).toMatch(REF_PATTERN);
    expect(two.ref).toMatch(REF_PATTERN);
    expect(one.ref).not.toBe(two.ref);

    // The same ref twice is refused.
    await expect(transactions.create({ ...base, clientRequestId: randomUUID(), ref: one.ref })).rejects.toMatchObject({ code: 11000 });
    // Immutable: an update through Mongoose can't change it.
    const doc = await withdrawals.create({
      amount: 100,
      bank: { accountNumberEnc: 'x', accountNumberLast4: '1', accountType: 'savings', bankName: 'b', branch: 'b', city: 'c', holderName: 'h', ifsc: 'HDFC0001234', updatedAt: new Date() },
      clientRequestId: randomUUID(),
      feesDeducted: 0,
      netAmount: 100,
      payBy: new Date(),
      shopId,
    });
    expect(doc.ref?.startsWith('WD-')).toBe(true);
    await withdrawals.updateOne({ _id: doc._id }, { $set: { ref: 'WD-2222-2222', status: 'paid' } });
    const after = await withdrawals.findById(doc._id).lean();
    expect(after).toMatchObject({ ref: doc.ref, status: 'paid' });
  });

  it('backfill gives refs to older records, once, and only where missing', async () => {
    const shopId = new Types.ObjectId();
    const oldEntries = Array.from({ length: 1203 }, (_, index) => ({
      amount: 100,
      balanceAfter: 100,
      clientRequestId: `old-${index}-${randomUUID()}`,
      createdAt: new Date(),
      customerId: new Types.ObjectId(),
      notification: { status: 'skipped' },
      shopId,
      type: 'gave',
    }));
    // Saved before refs existed: straight into the collections, without one.
    await transactions.collection.insertMany(oldEntries);
    await payments.collection.insertMany([
      { accountId: new Types.ObjectId(), amount: 500, razorpayOrderId: `order_old_${randomUUID()}`, status: 'paid' },
    ]);
    await withdrawals.collection.insertMany([
      { amount: 100, clientRequestId: randomUUID(), shopId, status: 'pending' },
      { amount: 200, clientRequestId: randomUUID(), shopId, status: 'paid' },
    ]);
    await cashOuts.collection.insertMany([{ amount: 300, shopId, status: 'paid' }]);
    const kept = await transactions.findOne({ ref: { $exists: true } }).lean();

    const first = await backfill.run();
    expect(first.transactions).toBeGreaterThanOrEqual(1203);
    expect(first).toMatchObject({ cash_outs: 1, payments: 1, withdrawals: 2 });
    for (const model of [transactions, payments, withdrawals, cashOuts] as Model<unknown>[]) {
      expect(await model.collection.countDocuments({ ref: { $exists: false } })).toBe(0);
    }
    const withdrawn = await withdrawals.collection.find({ shopId }).toArray();
    expect(withdrawn.every((doc) => (doc.ref as string).startsWith('WD-'))).toBe(true);
    const backfilled = await transactions.collection.find({ shopId, clientRequestId: /^old-/ }).toArray();
    expect(backfilled.every((doc) => REF_PATTERN.test(doc.ref as string) && (doc.ref as string).startsWith('KP-'))).toBe(true);
    expect(new Set(backfilled.map((doc) => doc.ref)).size).toBe(backfilled.length);
    // A ref that was already there stays.
    if (kept) expect((await transactions.findById(kept._id).lean())?.ref).toBe(kept.ref);

    // Nothing left: a second run (or a second app instance) changes nothing.
    const refsBefore = new Map(backfilled.map((doc) => [doc._id.toString(), doc.ref]));
    const [second, third] = await Promise.all([backfill.run(), backfill.run()]);
    expect(second).toEqual({ cash_outs: 0, payments: 0, transactions: 0, withdrawals: 0 });
    expect(third).toEqual({ cash_outs: 0, payments: 0, transactions: 0, withdrawals: 0 });
    const again = await transactions.collection.find({ shopId, clientRequestId: /^old-/ }).toArray();
    expect(again.every((doc) => refsBefore.get(doc._id.toString()) === doc.ref)).toBe(true);
  });

  it('two instances backfilling at once give each record exactly one ref', async () => {
    const shopId = new Types.ObjectId();
    await transactions.collection.insertMany(
      Array.from({ length: 800 }, (_, index) => ({
        amount: 100,
        balanceAfter: 100,
        clientRequestId: `race-${index}-${randomUUID()}`,
        createdAt: new Date(),
        customerId: new Types.ObjectId(),
        notification: { status: 'skipped' },
        shopId,
        type: 'gave',
      })),
    );
    const [a, b] = await Promise.all([backfill.run(), backfill.run()]);
    expect(a.transactions + b.transactions).toBe(800);
    expect(await transactions.collection.countDocuments({ ref: { $exists: false } })).toBe(0);
  });
});
