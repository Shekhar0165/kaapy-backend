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
import { CashOut, CashOutDocument, CashOutSchema } from '../src/credit/schemas/cash-out.schema.js';
import { ComplaintModelsModule } from '../src/complaints/complaint-models.module.js';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { CustomerJwtAuthGuard } from '../src/customer-app/customer-jwt.guard.js';
import { CustomerAccount, CustomerAccountDocument } from '../src/customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument, CustomerSchema } from '../src/customer/schemas/customer.schema.js';
import { CustomerHistoryController, ShopHistoryController } from '../src/history/history.controller.js';
import { HistoryService } from '../src/history/history.service.js';
import { Payment, PaymentDocument, PaymentSchema } from '../src/payments/schemas/payment.schema.js';
import { Withdrawal, WithdrawalDocument, WithdrawalSchema } from '../src/payments/schemas/withdrawal.schema.js';
import { RedisService } from '../src/redis/redis.service.js';
import { JwtAuthGuard } from '../src/shop/jwt-auth.guard.js';
import { Shop, ShopDocument, ShopProvider, ShopSchema } from '../src/shop/schemas/shop.schema.js';
import { Transaction, TransactionDocument, TransactionSchema, TransactionType } from '../src/transaction/schemas/transaction.schema.js';
import { RecordDetailsService } from '../src/history/record-details.service.js';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

const PHONE = '+919876511111';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));

describe('History tabs', () => {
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

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(replSet.getUri('kaapy-history-test')),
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
      controllers: [ShopHistoryController, CustomerHistoryController],
      providers: [
        HistoryService,
        RecordDetailsService,
        SessionService,
        JwtAuthGuard,
        CustomerJwtAuthGuard,
        { provide: RedisService, useValue: new FakeRedisService() },
        { provide: ConfigService, useValue: { get: () => undefined } },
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
  }, 180000);

  afterAll(async () => {
    await app?.close();
    await replSet?.stop();
  });

  const http = () => request(app.getHttpServer());

  async function shop(name: string) {
    const doc = await shops.create({
      address: 'x', fullName: 'Owner', gmail: `${randomUUID()}@gmail.com`, isGmailVerify: true, passwordHash: 'x', provider: ShopProvider.GAMIL, shopName: name,
    });
    const token = await jwt.signAsync({ gmail: 'x@gmail.com', sub: doc.id as string, type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, id: doc._id };
  }

  const entry = (shopId: Types.ObjectId, customerId: Types.ObjectId, type: TransactionType, amount: number, minute: number, note?: string) =>
    transactions.create({
      amount, balanceAfter: 0, clientRequestId: randomUUID(), createdAt: at(minute), customerId, note, notification: { status: 'skipped' }, shopId, type,
    });

  it('shop: its own entries, withdrawals and cash-outs, filtered and paged; customer: their shops and payments', async () => {
    const sharma = await shop('Sharma Store');
    const gupta = await shop('Gupta Dairy');
    const raviAtSharma = await customers.create({ balance: 0, name: 'Ravi', phone: PHONE, shopId: sharma.id });
    const raviAtGupta = await customers.create({ balance: 0, name: 'Ravi V', phone: PHONE, shopId: gupta.id });
    const other = await customers.create({ balance: 0, name: 'Meena', phone: '+919876522222', shopId: sharma.id });

    await entry(sharma.id, raviAtSharma._id, TransactionType.GAVE, 30000, 1, 'Ration');
    await entry(sharma.id, raviAtSharma._id, TransactionType.PAID_ONLINE, 10000, 5);
    await entry(sharma.id, other._id, TransactionType.GOT, 5000, 6);
    await entry(sharma.id, raviAtSharma._id, TransactionType.INTEREST, 400, 7);
    await entry(gupta.id, raviAtGupta._id, TransactionType.GAVE, 8000, 2);
    await entry(gupta.id, raviAtGupta._id, TransactionType.WALLET_PAID, 8000, 2);
    const bank = { accountNumberEnc: 'x', accountNumberLast4: '9012', accountType: 'savings' as const, bankName: 'HDFC Bank', branch: 'b', city: 'c', holderName: 'h', ifsc: 'HDFC0001234', updatedAt: at(0) };
    await withdrawals.create({ amount: 10000, bank, clientRequestId: randomUUID(), createdAt: at(8), feesDeducted: 0, netAmount: 10000, payBy: at(9), shopId: sharma.id });
    await cashOuts.create({
      accountId: new Types.ObjectId(), amount: 5000, createdAt: at(9), customerId: other._id, customerName: 'Meena', feesDeducted: 0, netAmount: 5000, payBy: at(10), shopId: sharma.id, upiId: 'a@b',
    });

    const all = (await http().get('/shops/me/history').set(sharma.auth).expect(200)).body;
    // A customer's online payment (paid_online) is never shown to the shop.
    expect(all.totals).toEqual({ gave: 30000, got: 5000 });
    expect(all.items.map((item: { source: string; type?: string }) => item.type ?? item.source)).toEqual([
      'cash_out', 'withdrawal', 'interest', 'got', 'gave',
    ]);
    expect(all.items[4]).toMatchObject({ amount: 30000, customerName: 'Ravi', note: 'Ration', source: 'entry' });
    expect(all.items[1]).toMatchObject({ accountNumberLast4: '9012', bankName: 'HDFC Bank', netAmount: 10000, status: 'pending' });
    expect(JSON.stringify(all)).not.toContain('Gupta'); // never another shop's

    // Paged: 4 then 1, nothing twice, nothing missed.
    const first = (await http().get('/shops/me/history?limit=4').set(sharma.auth).expect(200)).body;
    const second = (await http().get(`/shops/me/history?limit=4&cursor=${first.nextCursor}`).set(sharma.auth).expect(200)).body;
    expect([...first.items, ...second.items].map((item: { id: string }) => item.id)).toEqual(all.items.map((item: { id: string }) => item.id));
    expect(second.nextCursor).toBeNull();

    const payouts = (await http().get('/shops/me/history?filter=payouts').set(sharma.auth).expect(200)).body;
    expect(payouts.items.map((item: { source: string }) => item.source)).toEqual(['cash_out', 'withdrawal']);
    const got = (await http().get('/shops/me/history?filter=got').set(sharma.auth).expect(200)).body;
    expect(got.items.map((item: { type: string }) => item.type)).toEqual(['got']);
    await http().get('/shops/me/history?filter=nope').set(sharma.auth).expect(400);
    await http().get('/shops/me/history?cursor=%%%').set(sharma.auth).expect(400);

    // Customer: both shops, the payment instead of its paid_online entry.
    const account = await accounts.create({ email: `${randomUUID()}@gmail.com`, phone: PHONE });
    await payments.create({
      accountId: account._id, allocation: { kaapyDebt: 0, shops: [{ amount: 10000, khataId: raviAtSharma._id, shopId: sharma.id, shopName: 'Sharma Store' }], wallet: 20000 },
      amount: 30000, paidAt: at(5), razorpayOrderId: `order_${randomUUID()}`, razorpayPaymentId: 'pay_1', status: 'paid',
    });
    await payments.create({ accountId: account._id, amount: 999, razorpayOrderId: `order_${randomUUID()}`, status: 'created' });
    const token = await jwt.signAsync({ role: 'customer', sub: account.id as string, type: 'access' }, { expiresIn: '1h' });
    const auth = { Authorization: `Bearer ${token}` };
    const mine = (await http().get('/customer/history').set(auth).expect(200)).body;
    expect(mine.totals).toEqual({ paid: 30000, took: 38000 });
    expect(mine.items.map((item: { source: string; type?: string; shopName?: string }) => `${item.type ?? item.source}${item.shopName ? `@${item.shopName}` : ''}`)).toEqual([
      'interest@Sharma Store', 'payment', 'wallet_paid@Gupta Dairy', 'gave@Gupta Dairy', 'gave@Sharma Store', // same minute: newer first
    ]);
    expect(mine.items.find((item: { source: string }) => item.source === 'payment')).toMatchObject({
      allocation: { kaapyDebt: 0, shops: [{ amount: 10000, shopName: 'Sharma Store' }], wallet: 20000 }, amount: 30000,
    });
    expect(JSON.stringify(mine)).not.toContain('Meena'); // never another customer's
    const took = (await http().get('/customer/history?filter=took').set(auth).expect(200)).body;
    expect(took.items.map((item: { shopName: string }) => item.shopName)).toEqual(['Gupta Dairy', 'Sharma Store']);
    const paid = (await http().get('/customer/history?filter=paid').set(auth).expect(200)).body;
    expect(paid.items.map((item: { source: string; type?: string }) => item.type ?? item.source)).toEqual(['payment', 'wallet_paid']);
  });
});
