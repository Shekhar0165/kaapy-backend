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
import { REF_PATTERN } from '../src/common/ref.js';
import { createValidationPipe } from '../src/common/validation.js';
import { ComplaintModelsModule } from '../src/complaints/complaint-models.module.js';
import { ComplaintNotifier } from '../src/complaints/complaint-notifier.js';
import {
  AdminComplaintsController,
  CustomerComplaintsController,
  ShopComplaintsController,
} from '../src/complaints/complaints.controller.js';
import { ComplaintsService } from '../src/complaints/complaints.service.js';
import { Complaint, ComplaintDocument } from '../src/complaints/schemas/complaint.schema.js';
import { AdminKeyGuard } from '../src/credit/admin-key.guard.js';
import { CashOut, CashOutDocument, CashOutSchema } from '../src/credit/schemas/cash-out.schema.js';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { CustomerJwtAuthGuard } from '../src/customer-app/customer-jwt.guard.js';
import { CustomerAccount, CustomerAccountDocument } from '../src/customer-app/schemas/customer-account.schema.js';
import { DeviceToken, DeviceTokenDocument } from '../src/customer-app/schemas/device-token.schema.js';
import { Customer, CustomerDocument, CustomerSchema } from '../src/customer/schemas/customer.schema.js';
import { FirebaseService } from '../src/firebase/firebase.service.js';
import { CustomerHistoryController, ShopHistoryController } from '../src/history/history.controller.js';
import { HistoryService } from '../src/history/history.service.js';
import { RecordDetailsService } from '../src/history/record-details.service.js';
import { Payment, PaymentDocument, PaymentSchema } from '../src/payments/schemas/payment.schema.js';
import { Withdrawal, WithdrawalDocument, WithdrawalSchema } from '../src/payments/schemas/withdrawal.schema.js';
import { RedisService } from '../src/redis/redis.service.js';
import { JwtAuthGuard } from '../src/shop/jwt-auth.guard.js';
import { Shop, ShopDocument, ShopProvider, ShopSchema } from '../src/shop/schemas/shop.schema.js';
import { Transaction, TransactionDocument, TransactionSchema, TransactionType } from '../src/transaction/schemas/transaction.schema.js';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

const ADMIN_KEY = 'an-admin-key-that-is-long-enough-1234567890';
const PHONE = '+919876544401';
const OTHER_PHONE = '+919876544402';

type Auth = Record<string, string>;

describe('Complaints', () => {
  let replSet: MongoMemoryReplSet;
  let app: INestApplication<Server>;
  let jwt: JwtService;
  let shops: Model<ShopDocument>;
  let customers: Model<CustomerDocument>;
  let transactions: Model<TransactionDocument>;
  let accounts: Model<CustomerAccountDocument>;
  let withdrawals: Model<WithdrawalDocument>;
  let cashOuts: Model<CashOutDocument>;
  let payments: Model<PaymentDocument>;
  let devices: Model<DeviceTokenDocument>;
  let complaints: Model<ComplaintDocument>;
  const firebase = { isConfigured: true, sendToTokens: vi.fn() };
  const admin = { 'x-admin-key': ADMIN_KEY };

  // The world: Sharma Store with Ravi's khata (Ravi uses the app), Meena's khata (someone else).
  let sharma: { id: Types.ObjectId; auth: Auth };
  let gupta: { id: Types.ObjectId; auth: Auth };
  let ravi: { id: Types.ObjectId; auth: Auth };
  let gaveRef: string;
  let gotRef: string;
  let walletPaidRef: string;
  let meenaGaveRef: string;
  let paymentRef: string;
  let withdrawalRef: string;
  let cashOutRef: string;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(replSet.getUri('kaapy-complaints-test')),
        MongooseModule.forFeature([
          { name: Customer.name, schema: CustomerSchema },
          { name: Shop.name, schema: ShopSchema },
          { name: Transaction.name, schema: TransactionSchema },
          { name: Withdrawal.name, schema: WithdrawalSchema },
          { name: CashOut.name, schema: CashOutSchema },
          { name: Payment.name, schema: PaymentSchema },
        ]),
        CustomerAppModelsModule,
        ComplaintModelsModule,
        JwtModule.register({ secret: JWT_SECRET }),
      ],
      controllers: [
        CustomerComplaintsController,
        ShopComplaintsController,
        AdminComplaintsController,
        ShopHistoryController,
        CustomerHistoryController,
      ],
      providers: [
        ComplaintsService,
        ComplaintNotifier,
        HistoryService,
        RecordDetailsService,
        SessionService,
        JwtAuthGuard,
        CustomerJwtAuthGuard,
        AdminKeyGuard,
        { provide: FirebaseService, useValue: firebase },
        { provide: RedisService, useValue: new FakeRedisService() },
        { provide: ConfigService, useValue: { get: (key: string) => (key === 'ADMIN_API_KEY' ? ADMIN_KEY : undefined) } },
      ],
    }).compile();
    app = moduleRef.createNestApplication<INestApplication<Server>>({ logger: false });
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    jwt = moduleRef.get(JwtService);
    shops = moduleRef.get(getModelToken(Shop.name));
    customers = moduleRef.get(getModelToken(Customer.name));
    transactions = moduleRef.get(getModelToken(Transaction.name));
    accounts = moduleRef.get(getModelToken(CustomerAccount.name));
    withdrawals = moduleRef.get(getModelToken(Withdrawal.name));
    cashOuts = moduleRef.get(getModelToken(CashOut.name));
    payments = moduleRef.get(getModelToken(Payment.name));
    devices = moduleRef.get(getModelToken(DeviceToken.name));
    complaints = moduleRef.get(getModelToken(Complaint.name));
    await complaints.syncIndexes();

    sharma = await shop('Sharma Store');
    gupta = await shop('Gupta Dairy');
    const raviKhata = await customers.create({ balance: 0, name: 'Ravi (shop name)', phone: PHONE, shopId: sharma.id });
    const meenaKhata = await customers.create({ balance: 0, name: 'Meena', phone: OTHER_PHONE, shopId: sharma.id });
    const account = await accounts.create({ email: `${randomUUID()}@gmail.com`, name: 'Ravi Verma', phone: PHONE });
    await devices.create({ accountId: account._id, platform: 'android', token: 'ravi-phone' });
    const token = await jwt.signAsync({ role: 'customer', sub: account.id as string, type: 'access' }, { expiresIn: '1h' });
    ravi = { auth: { Authorization: `Bearer ${token}` }, id: account._id };

    gaveRef = (await entry(sharma.id, raviKhata._id, TransactionType.GAVE, 10000)).ref!;
    gotRef = (await entry(sharma.id, raviKhata._id, TransactionType.GOT, 4000)).ref!;
    walletPaidRef = (await entry(sharma.id, raviKhata._id, TransactionType.WALLET_PAID, 2000)).ref!;
    meenaGaveRef = (await entry(sharma.id, meenaKhata._id, TransactionType.GAVE, 700)).ref!;
    paymentRef = (
      await payments.create({ accountId: account._id, amount: 30000, paidAt: new Date(), razorpayOrderId: `order_${randomUUID()}`, status: 'paid' })
    ).ref!;
    withdrawalRef = (await withdrawal(sharma.id)).ref!;
    cashOutRef = (
      await cashOuts.create({
        accountId: account._id, amount: 5000, customerId: raviKhata._id, customerName: 'Ravi', feesDeducted: 0, netAmount: 5000, payBy: new Date(), shopId: sharma.id, upiId: 'a@b',
      })
    ).ref!;
  }, 180000);

  afterAll(async () => {
    await app?.close();
    await replSet?.stop();
  });

  beforeEach(() => {
    firebase.sendToTokens.mockReset();
    firebase.sendToTokens.mockResolvedValue({ invalidTokens: [], successCount: 1 });
  });

  const http = () => request(app.getHttpServer());

  async function shop(name: string) {
    const doc = await shops.create({
      address: 'x', fullName: 'Owner', gmail: `${randomUUID()}@gmail.com`, isGmailVerify: true, passwordHash: 'x', provider: ShopProvider.GAMIL, shopName: name,
    });
    const token = await jwt.signAsync({ gmail: 'x@gmail.com', sub: doc.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: doc._id };
  }

  const entry = (shopId: Types.ObjectId, customerId: Types.ObjectId, type: TransactionType, amount: number) =>
    transactions.create({ amount, balanceAfter: 0, clientRequestId: randomUUID(), createdAt: new Date(), customerId, notification: { status: 'skipped' }, shopId, type });

  const withdrawal = (shopId: Types.ObjectId) =>
    withdrawals.create({
      amount: 10000,
      bank: { accountNumberEnc: 'x', accountNumberLast4: '9012', accountType: 'savings', bankName: 'HDFC Bank', branch: 'b', city: 'c', holderName: 'h', ifsc: 'HDFC0001234', updatedAt: new Date() },
      clientRequestId: randomUUID(), feesDeducted: 0, netAmount: 10000, payBy: new Date(), shopId,
    });

  // Filled in as the story goes on.
  let toShopRef: string;
  let toKaapyRef: string;
  let shopToKaapyRef: string;
  let escalatedRef: string;

  it('customer → shop, customer → Kaapy, shop → Kaapy', async () => {
    const toShop = (
      await http().post('/customer/complaints').set(ravi.auth).send({ message: '  I took only ₹50  ', reason: 'wrong_amount', recordRef: gaveRef.toLowerCase(), sentTo: 'shop' }).expect(201)
    ).body;
    expect(toShop).toMatchObject({
      customer: null, escalatedFrom: null, escalatedTo: null, message: 'I took only ₹50', raisedBy: 'customer', reason: 'wrong_amount', recordRef: gaveRef,
      recordSource: 'entry', recordSummary: { amount: 10000, type: 'gave' }, replies: [], resolvedAt: null, sentTo: 'shop', shop: { id: sharma.id.toString(), name: 'Sharma Store' }, status: 'open',
    });
    expect(toShop.ref).toMatch(REF_PATTERN);
    expect(toShop.ref.startsWith('CP-')).toBe(true);
    expect(toShop.id).toBeUndefined(); // admin-only fields
    toShopRef = toShop.ref;

    const toKaapy = (await http().post('/customer/complaints').set(ravi.auth).send({ reason: 'payment_missing', recordRef: paymentRef, sentTo: 'kaapy' }).expect(201)).body;
    expect(toKaapy).toMatchObject({ message: null, recordSource: 'payment', recordSummary: { amount: 30000 }, sentTo: 'kaapy', shop: null });
    expect(toKaapy.recordSummary.type).toBeUndefined();
    toKaapyRef = toKaapy.ref;

    const fromShop = (await http().post('/shops/me/complaints').set(sharma.auth).send({ reason: 'withdrawal_missing', recordRef: withdrawalRef }).expect(201)).body;
    expect(fromShop).toMatchObject({ customer: null, raisedBy: 'shop', recordSource: 'withdrawal', sentTo: 'kaapy', shop: { name: 'Sharma Store' } });
    shopToKaapyRef = fromShop.ref;

    // Other entries a shop didn't type itself, and cash-outs, are fine too (sentTo in the body is not accepted).
    const aboutWallet = (await http().post('/shops/me/complaints').set(sharma.auth).send({ reason: 'other', recordRef: walletPaidRef }).expect(201)).body;
    expect(aboutWallet.customer).toEqual({ name: 'Ravi (shop name)' });
    await http().post('/shops/me/complaints').set(sharma.auth).send({ reason: 'other', recordRef: cashOutRef }).expect(201);
    await http().post('/shops/me/complaints').set(sharma.auth).send({ reason: 'other', recordRef: cashOutRef, sentTo: 'shop' }).expect(400);
  });

  it('refuses what is not allowed', async () => {
    // The shop typed its own gave/got entries.
    for (const recordRef of [gaveRef, gotRef]) {
      const res = await http().post('/shops/me/complaints').set(sharma.auth).send({ reason: 'wrong_amount', recordRef }).expect(400);
      expect(res.body.code).toBe('complaint_not_allowed');
    }
    // A payment spans shops: only Kaapy.
    const toShop = await http().post('/customer/complaints').set(ravi.auth).send({ reason: 'payment_missing', recordRef: paymentRef, sentTo: 'shop' }).expect(400);
    expect(toShop.body.code).toBe('complaint_not_allowed');
    // Someone else's records, or not a record at all: 404.
    await http().post('/customer/complaints').set(ravi.auth).send({ reason: 'not_mine', recordRef: meenaGaveRef, sentTo: 'kaapy' }).expect(404);
    await http().post('/customer/complaints').set(ravi.auth).send({ reason: 'not_mine', recordRef: withdrawalRef, sentTo: 'kaapy' }).expect(404);
    await http().post('/customer/complaints').set(ravi.auth).send({ reason: 'not_mine', recordRef: toShopRef, sentTo: 'kaapy' }).expect(404);
    await http().post('/shops/me/complaints').set(gupta.auth).send({ reason: 'other', recordRef: withdrawalRef }).expect(404);
    await http().post('/shops/me/complaints').set(sharma.auth).send({ reason: 'other', recordRef: paymentRef }).expect(404);
    // Validation.
    await http().post('/customer/complaints').set(ravi.auth).send({ reason: 'angry', recordRef: gaveRef, sentTo: 'shop' }).expect(400);
    await http().post('/customer/complaints').set(ravi.auth).send({ message: 'x'.repeat(501), reason: 'other', recordRef: gaveRef, sentTo: 'kaapy' }).expect(400);
    await http().post('/customer/complaints').send({ reason: 'other', recordRef: gaveRef, sentTo: 'kaapy' }).expect(401);
  });

  it('one open complaint per record, raiser and recipient', async () => {
    const again = await http().post('/customer/complaints').set(ravi.auth).send({ reason: 'other', recordRef: gaveRef, sentTo: 'shop' }).expect(409);
    expect(again.body).toMatchObject({ code: 'complaint_exists', complaintRef: toShopRef });
    const shopAgain = await http().post('/shops/me/complaints').set(sharma.auth).send({ reason: 'other', recordRef: withdrawalRef }).expect(409);
    expect(shopAgain.body).toMatchObject({ code: 'complaint_exists', complaintRef: shopToKaapyRef });
  });

  it('at most 5 new complaints a day per raiser', async () => {
    const refs = await Promise.all(Array.from({ length: 6 }, async () => (await withdrawal(gupta.id)).ref!));
    for (const recordRef of refs.slice(0, 5)) {
      await http().post('/shops/me/complaints').set(gupta.auth).send({ reason: 'withdrawal_missing', recordRef }).expect(201);
    }
    const sixth = await http().post('/shops/me/complaints').set(gupta.auth).send({ reason: 'withdrawal_missing', recordRef: refs[5] }).expect(429);
    expect(sixth.body.code).toBe('complaint_limit');
  });

  it('record details show the viewer\'s complaints and where they can still complain', async () => {
    const customerGave = (await http().get(`/customer/history/items/${gaveRef}`).set(ravi.auth).expect(200)).body;
    expect(customerGave.complaints).toEqual([{ raisedBy: 'customer', ref: toShopRef, sentTo: 'shop', status: 'open' }]);
    expect(customerGave.canComplain).toEqual({ kaapy: true, shop: false });
    const customerPayment = (await http().get(`/customer/history/items/${paymentRef}`).set(ravi.auth).expect(200)).body;
    expect(customerPayment.canComplain).toEqual({ kaapy: false, shop: false });
    const customerGot = (await http().get(`/customer/history/items/${gotRef}`).set(ravi.auth).expect(200)).body;
    expect(customerGot).toMatchObject({ canComplain: { kaapy: true, shop: true }, complaints: [] });

    // The shop sees the customer's complaint sent to it, but may not complain about its own entry.
    const shopGave = (await http().get(`/shops/me/history/items/${gaveRef}`).set(sharma.auth).expect(200)).body;
    expect(shopGave.complaints).toEqual([{ raisedBy: 'customer', ref: toShopRef, sentTo: 'shop', status: 'open' }]);
    expect(shopGave.canComplain).toEqual({ kaapy: false, shop: false });
    const shopWithdrawal = (await http().get(`/shops/me/history/items/${withdrawalRef}`).set(sharma.auth).expect(200)).body;
    expect(shopWithdrawal).toMatchObject({ canComplain: { kaapy: false, shop: false }, complaints: [{ raisedBy: 'shop', ref: shopToKaapyRef, sentTo: 'kaapy' }] });
  });

  it('shop answers complaints sent to it, never those sent to Kaapy', async () => {
    const received = (await http().get('/shops/me/complaints?box=received').set(sharma.auth).expect(200)).body;
    expect(received.items.map((item: { ref: string }) => item.ref)).toEqual([toShopRef]);
    expect(received.items[0].customer).toEqual({ name: 'Ravi (shop name)' });
    expect(received.nextCursor).toBeNull();
    const mine = (await http().get('/shops/me/complaints?box=mine&limit=2').set(sharma.auth).expect(200)).body;
    expect(mine.items).toHaveLength(2);
    const rest = (await http().get(`/shops/me/complaints?box=mine&limit=2&cursor=${mine.nextCursor}`).set(sharma.auth).expect(200)).body;
    expect([...mine.items, ...rest.items].map((item: { ref: string }) => item.ref)).toContain(shopToKaapyRef);
    expect(rest.nextCursor).toBeNull();
    expect((await http().get('/shops/me/complaints/counts').set(sharma.auth).expect(200)).body).toEqual({ receivedOpen: 1 });

    // Another shop can't see it; nobody sees the customer's complaint to Kaapy.
    await http().get(`/shops/me/complaints/${toShopRef}`).set(gupta.auth).expect(404);
    await http().get(`/shops/me/complaints/${toKaapyRef}`).set(sharma.auth).expect(404);

    // Its own complaint to Kaapy is read-only.
    const own = await http().post(`/shops/me/complaints/${shopToKaapyRef}/replies`).set(sharma.auth).send({ text: 'Any news?' }).expect(403);
    expect(own.body.code).toBe('complaint_read_only');

    // Resolving needs a reply.
    const bare = await http().post(`/shops/me/complaints/${toShopRef}/replies`).set(sharma.auth).send({ status: 'resolved' }).expect(400);
    expect(bare.body.code).toBe('reply_required');
    await http().post(`/shops/me/complaints/${toShopRef}/replies`).set(sharma.auth).send({}).expect(400);

    const reviewing = (await http().post(`/shops/me/complaints/${toShopRef}/replies`).set(sharma.auth).send({ status: 'in_review' }).expect(200)).body;
    expect(reviewing.status).toBe('in_review');
    expect(firebase.sendToTokens).toHaveBeenCalledWith(['ravi-phone'], expect.objectContaining({
      data: { complaintRef: toShopRef, kind: 'complaint', recordRef: gaveRef, status: 'in_review' },
    }));

    // The customer adds a follow-up while it's open.
    const followUp = (await http().post(`/customer/complaints/${toShopRef}/replies`).set(ravi.auth).send({ text: 'Please check the bill' }).expect(200)).body;
    expect(followUp.replies).toMatchObject([{ by: 'customer', text: 'Please check the bill' }]);

    firebase.sendToTokens.mockClear();
    const answered = (await http().post(`/shops/me/complaints/${toShopRef}/replies`).set(sharma.auth).send({ status: 'rejected', text: 'The bill says ₹100' }).expect(200)).body;
    expect(answered).toMatchObject({ status: 'rejected' });
    expect(answered.replies.map((reply: { by: string }) => reply.by)).toEqual(['customer', 'shop']);
    expect(answered.resolvedAt).toBeTruthy();
    expect(firebase.sendToTokens).toHaveBeenCalledTimes(1);
    expect(firebase.sendToTokens.mock.calls[0][1]).toMatchObject({ body: 'Sharma Store: The bill says ₹100', data: { kind: 'complaint', status: 'rejected' } });

    // Closed: no more replies from anyone.
    expect((await http().post(`/shops/me/complaints/${toShopRef}/replies`).set(sharma.auth).send({ text: 'more' }).expect(409)).body.code).toBe('complaint_closed');
    expect((await http().post(`/customer/complaints/${toShopRef}/replies`).set(ravi.auth).send({ text: 'more' }).expect(409)).body.code).toBe('complaint_closed');
    expect((await http().get('/shops/me/complaints/counts').set(sharma.auth).expect(200)).body).toEqual({ receivedOpen: 0 });
  });

  it('customer escalates the shop complaint to Kaapy; both link, the original stays', async () => {
    const before = (await http().get(`/customer/complaints/${toShopRef}`).set(ravi.auth).expect(200)).body;
    const escalated = (await http().post(`/customer/complaints/${toShopRef}/escalate`).set(ravi.auth).expect(201)).body;
    expect(escalated).toMatchObject({
      escalatedFrom: toShopRef, message: 'I took only ₹50', reason: 'wrong_amount', recordRef: gaveRef, sentTo: 'kaapy', shop: { name: 'Sharma Store' }, status: 'open',
    });
    expect(escalated.replies.map((reply: { by: string; text: string }) => `${reply.by}:${reply.text}`)).toEqual([
      'customer:Please check the bill', 'shop:The bill says ₹100',
    ]);
    escalatedRef = escalated.ref;

    const after = (await http().get(`/customer/complaints/${toShopRef}`).set(ravi.auth).expect(200)).body;
    expect(after).toEqual({ ...before, escalatedTo: escalatedRef });

    const twice = await http().post(`/customer/complaints/${toShopRef}/escalate`).set(ravi.auth).expect(409);
    expect(twice.body).toMatchObject({ code: 'complaint_escalated', complaintRef: escalatedRef });
    expect((await http().post(`/customer/complaints/${toKaapyRef}/escalate`).set(ravi.auth).expect(400)).body.code).toBe('complaint_not_allowed');

    // Newest first; the escalation didn't count to the daily limit (3 made today, 2 left).
    const list = (await http().get('/customer/complaints').set(ravi.auth).expect(200)).body;
    expect(list.items.map((item: { ref: string }) => item.ref)).toEqual([escalatedRef, toKaapyRef, toShopRef]);
    const open = (await http().get('/customer/complaints?status=open').set(ravi.auth).expect(200)).body;
    expect(open.items.map((item: { ref: string }) => item.ref)).toEqual([escalatedRef, toKaapyRef]);
    await http().get(`/customer/complaints/${shopToKaapyRef}`).set(ravi.auth).expect(404);

    // The details screen: no new complaint to Kaapy while one is open; to the shop again is fine (that one is closed).
    const details = (await http().get(`/customer/history/items/${gaveRef}`).set(ravi.auth).expect(200)).body;
    expect(details.canComplain).toEqual({ kaapy: false, shop: true });
    expect(details.complaints.map((item: { ref: string }) => item.ref)).toEqual([escalatedRef, toShopRef]);
  });

  it('admin: lists with filters, counts, details with record and chain, answers Kaapy complaints only', async () => {
    await http().get('/admin/complaints').expect(401);
    const all = (await http().get('/admin/complaints').set(admin).expect(200)).body;
    expect(all).toMatchObject({ page: 1, pageSize: 25 });
    expect(all.total).toBe(await complaints.countDocuments());

    const kaapyFromCustomers = (await http().get('/admin/complaints?sentTo=kaapy&raisedBy=customer').set(admin).expect(200)).body;
    expect(kaapyFromCustomers.items.map((item: { ref: string }) => item.ref)).toEqual([escalatedRef, toKaapyRef]);
    expect(kaapyFromCustomers.items[0]).toMatchObject({
      accountId: ravi.id.toString(), customer: { name: 'Ravi Verma', phone: PHONE }, shopId: sharma.id.toString(),
    });
    const byRecord = (await http().get(`/admin/complaints?search=${gaveRef.toLowerCase()}`).set(admin).expect(200)).body;
    expect(byRecord.items.map((item: { ref: string }) => item.ref)).toEqual([escalatedRef, toShopRef]);
    const byOwnRef = (await http().get(`/admin/complaints?search=${toKaapyRef}`).set(admin).expect(200)).body;
    expect(byOwnRef.items.map((item: { ref: string }) => item.ref)).toEqual([toKaapyRef]);
    const byStart = (await http().get(`/admin/complaints?search=${toKaapyRef.slice(0, 6)}`).set(admin).expect(200)).body;
    expect(byStart.items.map((item: { ref: string }) => item.ref)).toContain(toKaapyRef);
    const rejected = (await http().get('/admin/complaints?status=rejected&reason=wrong_amount').set(admin).expect(200)).body;
    expect(rejected.items.map((item: { ref: string }) => item.ref)).toEqual([toShopRef]);
    const gupta5 = (await http().get(`/admin/complaints?shopId=${gupta.id.toString()}&pageSize=2&page=3`).set(admin).expect(200)).body;
    expect(gupta5).toMatchObject({ page: 3, pageSize: 2, total: 5 });
    expect(gupta5.items).toHaveLength(1);
    await http().get('/admin/complaints?sentTo=nobody').set(admin).expect(400);

    const counts = (await http().get('/admin/complaints/counts').set(admin).expect(200)).body;
    // Kaapy: 2 from Ravi, 3 from Sharma, 5 from Gupta; shops: none open (Ravi's was rejected).
    expect(counts).toEqual({ kaapyOpen: 10, shopOpen: 0 });

    const one = (await http().get(`/admin/complaints/${escalatedRef}`).set(admin).expect(200)).body;
    expect(one.record).toMatchObject({ amount: 10000, ref: gaveRef, shopId: sharma.id.toString(), source: 'entry' });
    expect(one.chain.map((item: { ref: string; sentTo: string }) => `${item.ref}:${item.sentTo}`)).toEqual([`${toShopRef}:shop`, `${escalatedRef}:kaapy`]);
    const original = (await http().get(`/admin/complaints/${toShopRef}`).set(admin).expect(200)).body;
    expect(original).toMatchObject({ escalatedTo: escalatedRef, khataId: expect.any(String) });
    expect(original.chain).toHaveLength(2);

    // Shop complaints are read-only for Kaapy.
    expect((await http().post(`/admin/complaints/${toShopRef}/replies`).set(admin).send({ text: 'hi' }).expect(403)).body.code).toBe('complaint_read_only');

    firebase.sendToTokens.mockClear();
    const answered = (await http().post(`/admin/complaints/${escalatedRef}/replies`).set(admin).send({ status: 'resolved', text: 'Sharma Store fixed it' }).expect(200)).body;
    expect(answered).toMatchObject({ id: expect.any(String), status: 'resolved' });
    expect(answered.replies.at(-1)).toMatchObject({ by: 'kaapy', text: 'Sharma Store fixed it' });
    expect(firebase.sendToTokens.mock.calls[0][1]).toMatchObject({
      body: 'Kaapy: Sharma Store fixed it', data: { complaintRef: escalatedRef, kind: 'complaint', status: 'resolved' }, title: 'Your complaint is resolved',
    });

    // Answering a shop's complaint: nothing to push to (shops have no push tokens), still fine.
    firebase.sendToTokens.mockClear();
    await http().post(`/admin/complaints/${shopToKaapyRef}/replies`).set(admin).send({ text: 'We are checking with the bank' }).expect(200);
    expect(firebase.sendToTokens).not.toHaveBeenCalled();
    const shopView = (await http().get(`/shops/me/complaints/${shopToKaapyRef}`).set(sharma.auth).expect(200)).body;
    expect(shopView.replies).toMatchObject([{ by: 'kaapy', text: 'We are checking with the bank' }]);
    await http().get('/admin/complaints/CP-2222-2222').set(admin).expect(404);
    await http().get('/admin/complaints/not-a-ref').set(admin).expect(404);
  });

  it('a failing push never fails the request', async () => {
    firebase.sendToTokens.mockRejectedValue(new Error('FCM down'));
    const created = (await http().post('/customer/complaints').set(ravi.auth).send({ reason: 'other', recordRef: gotRef, sentTo: 'shop' }).expect(201)).body;
    const answered = (await http().post(`/shops/me/complaints/${created.ref}/replies`).set(sharma.auth).send({ status: 'resolved', text: 'Done' }).expect(200)).body;
    expect(answered.status).toBe('resolved');
    expect(firebase.sendToTokens).toHaveBeenCalled();
  });
});
