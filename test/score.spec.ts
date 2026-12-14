import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Connection, Model, Types } from 'mongoose';
import request from 'supertest';
import { SessionService } from '../src/auth/session.service.js';
import { createValidationPipe } from '../src/common/validation.js';
import { AdminKeyGuard } from '../src/credit/admin-key.guard.js';
import { KaapyDebt, KaapyDebtDocument } from '../src/credit/schemas/kaapy-debt.schema.js';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { CustomerJwtAuthGuard } from '../src/customer-app/customer-jwt.guard.js';
import { CustomerAccount, CustomerAccountDocument } from '../src/customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument, CustomerSchema } from '../src/customer/schemas/customer.schema.js';
import { RedisService } from '../src/redis/redis.service.js';
import { ScoreEvent, ScoreEventDocument, ScoreEventSchema, ScoreStatement, ScoreStatementDocument, ScoreStatementSchema } from '../src/score/schemas/score.schema.js';
import { AdminScoreController, CustomerScoreController } from '../src/score/score.controller.js';
import { bandOf, pointsBack, reviewStatement } from '../src/score/score.rules.js';
import { ScoreService } from '../src/score/score.service.js';
import { Transaction, TransactionDocument, TransactionSchema, TransactionType } from '../src/transaction/schemas/transaction.schema.js';
import { getConnectionToken } from '@nestjs/mongoose';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

const ADMIN_KEY = 'an-admin-key-that-is-long-enough-1234567890';
/** 00:00 India time on a day. */
const ist = (day: string, time = '00:00') => new Date(`${day}T${time}:00+05:30`);

describe('Kaapy score rules', () => {
  it('reviews a statement', () => {
    expect(reviewStatement(0, 0, 0)).toEqual({ outcome: 'nothing_due' });
    expect(reviewStatement(10000, 10000, 0)).toEqual({ delta: 3, outcome: 'on_time' });
    expect(reviewStatement(10000, 0, 0)).toEqual({ delta: -10, lateMonths: 1, outcome: 'late', remaining: 10000 });
    expect(reviewStatement(10000, 5000, 0)).toEqual({ delta: -5, lateMonths: 1, outcome: 'partial', remaining: 5000 });
    expect((reviewStatement(10000, 0, 1) as { delta: number }).delta).toBe(-15);
    expect((reviewStatement(10000, 0, 5) as { delta: number }).delta).toBe(-20);
  });

  it('bands and points back', () => {
    expect([100, 85, 84, 70, 69, 50, 49, 0].map(bandOf)).toEqual(['excellent', 'excellent', 'good', 'good', 'fair', 'fair', 'poor', 'poor']);
    expect(pointsBack(25, 2)).toBe(21);
    expect(pointsBack(5, 3)).toBe(0);
  });
});

describe('Kaapy score: monthly statements, reviews, recovery', () => {
  let replSet: MongoMemoryReplSet;
  let app: INestApplication<Server>;
  let jwt: JwtService;
  let scores: ScoreService;
  let connection: Connection;
  let accounts: Model<CustomerAccountDocument>;
  let customers: Model<CustomerDocument>;
  let transactions: Model<TransactionDocument>;
  let debts: Model<KaapyDebtDocument>;
  let statements: Model<ScoreStatementDocument>;
  let events: Model<ScoreEventDocument>;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(replSet.getUri('kaapy-score-test')),
        MongooseModule.forFeature([
          { name: Customer.name, schema: CustomerSchema },
          { name: Transaction.name, schema: TransactionSchema },
          { name: ScoreStatement.name, schema: ScoreStatementSchema },
          { name: ScoreEvent.name, schema: ScoreEventSchema },
        ]),
        CustomerAppModelsModule,
        JwtModule.register({ secret: JWT_SECRET }),
      ],
      controllers: [CustomerScoreController, AdminScoreController],
      providers: [
        ScoreService,
        SessionService,
        CustomerJwtAuthGuard,
        AdminKeyGuard,
        { provide: RedisService, useValue: new FakeRedisService() },
        { provide: ConfigService, useValue: { get: (key: string) => (key === 'ADMIN_API_KEY' ? ADMIN_KEY : undefined) } },
      ],
    }).compile();
    app = moduleRef.createNestApplication<INestApplication<Server>>({ logger: false });
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    jwt = moduleRef.get(JwtService);
    scores = moduleRef.get(ScoreService);
    connection = moduleRef.get(getConnectionToken());
    accounts = moduleRef.get(getModelToken(CustomerAccount.name));
    customers = moduleRef.get(getModelToken(Customer.name));
    transactions = moduleRef.get(getModelToken(Transaction.name));
    debts = moduleRef.get(getModelToken(KaapyDebt.name));
    statements = moduleRef.get(getModelToken(ScoreStatement.name));
    events = moduleRef.get(getModelToken(ScoreEvent.name));
    for (const model of [accounts, customers, transactions, debts, statements, events] as Model<unknown>[]) {
      await model.createCollection();
      await model.syncIndexes();
    }
  }, 180000);

  afterAll(async () => {
    await app?.close();
    await replSet?.stop();
  });

  beforeEach(async () => {
    for (const model of [accounts, customers, transactions, debts, statements, events] as Model<unknown>[]) {
      await model.deleteMany({});
    }
    await connection.collection('score_runs').deleteMany({});
    await connection.collection('credit_interest_runs').deleteMany({});
  });

  const http = () => request(app.getHttpServer());
  let phoneSeq = 0;

  async function newCustomer() {
    phoneSeq += 1;
    const phone = `+9198765${String(phoneSeq).padStart(5, '0')}`;
    const account = await accounts.create({ creditTermsAcceptedAt: ist('2025-09-01'), email: `${randomUUID()}@gmail.com`, phone });
    const khata = await customers.create({ balance: 0, name: 'Ravi', phone, shopId: new Types.ObjectId() });
    const token = await jwt.signAsync({ role: 'customer', sub: account.id as string, type: 'access' }, { expiresIn: '1h' });
    let balance = 0;
    /** One ledger entry at a time; `amount` raises (gave, interest) or lowers (payments) the balance. */
    const entry = async (type: TransactionType, amount: number, at: Date, extra: Record<string, unknown> = {}) => {
      balance += [TransactionType.GAVE, TransactionType.INTEREST].includes(type) ? amount : -amount;
      await transactions.create({
        amount,
        balanceAfter: balance,
        clientRequestId: randomUUID(),
        createdAt: at,
        customerId: khata._id,
        notification: { status: 'skipped' },
        shopId: khata.shopId,
        type,
        ...extra,
      });
      await customers.updateOne({ _id: khata._id }, { $set: { balance } });
    };
    return { account, auth: { Authorization: `Bearer ${token}` }, entry, id: account.id as string };
  }

  /** The 1st: interest has run (the marker), then the score review. */
  async function firstOfMonth(day: string) {
    await connection.collection<{ _id: string }>('credit_interest_runs').insertOne({ _id: day.slice(0, 7), finishedAt: new Date() } as never);
    return scores.runDue(ist(day, '06:00'));
  }

  const scoreOf = async (id: string) => (await accounts.findById(id).lean())!.score;

  it('pays the statement (with interest) in full by the next 1st: +3', async () => {
    const ravi = await newCustomer();
    await ravi.entry(TransactionType.GAVE, 10000, ist('2025-10-15'));
    await ravi.entry(TransactionType.INTEREST, 200, ist('2025-11-01', '00:05'), { interestPeriod: '2025-11', kaapyShare: 100, shopShare: 100 });

    const nov = await firstOfMonth('2025-11-01');
    expect(nov).toMatchObject({ alreadyDone: false, period: '2025-11', reviewed: 0, statements: 1 });
    expect(await statements.findOne({ accountId: ravi.account._id }).lean()).toMatchObject({ due: 10200, kaapyDue: 0, outcome: 'open', shopsDue: 10200 });

    // Mid-month: the open statement shows what is paid so far.
    await ravi.entry(TransactionType.GOT, 4000, ist('2025-11-10'));
    const mid = (await http().get('/customer/score').set(ravi.auth).expect(200)).body;
    expect(mid).toMatchObject({ band: 'good', current: { due: 10200, outcome: 'open', paid: 4000, period: '2025-11' }, events: [], max: 100, overdue: null, score: 75 });

    await ravi.entry(TransactionType.PAID_ONLINE, 6200, ist('2025-11-25'));
    const dec = await firstOfMonth('2025-12-01');
    expect(dec).toMatchObject({ reviewed: 1, statements: 1 });
    expect(await scoreOf(ravi.id)).toBe(78);
    const view = (await http().get('/customer/score').set(ravi.auth).expect(200)).body;
    expect(view.events).toEqual([expect.objectContaining({ delta: 3, due: 10200, paid: 10200, period: '2025-11', scoreAfter: 78, type: 'on_time' })]);
    expect(view.current).toMatchObject({ due: 0, period: '2025-12' });

    // Runs once a month, even if asked again.
    expect(await firstOfMonth('2025-12-01').catch(() => scores.runDue(ist('2025-12-01', '07:00')))).toMatchObject({ alreadyDone: true });
  });

  it('late two months in a row (-10, -15), then pays it back: points return minus the late mark', async () => {
    const ravi = await newCustomer();
    await ravi.entry(TransactionType.GAVE, 10000, ist('2025-10-15'));
    await firstOfMonth('2025-11-01');
    await firstOfMonth('2025-12-01');
    expect(await scoreOf(ravi.id)).toBe(65);
    await firstOfMonth('2026-01-01');
    expect(await scoreOf(ravi.id)).toBe(50);
    let view = (await http().get('/customer/score').set(ravi.auth).expect(200)).body;
    expect(view).toMatchObject({ band: 'fair', overdue: { lateMonths: 2, pointsBack: 21, pointsLost: 25, remaining: 10000 } });
    expect(view.events.map((event: { type: string; lateMonths: number }) => [event.type, event.lateMonths])).toEqual([
      ['late', 2],
      ['late', 1],
    ]);

    // Pays part: still overdue.
    await ravi.entry(TransactionType.GOT, 6000, ist('2026-01-05'));
    view = (await http().get('/customer/score').set(ravi.auth).expect(200)).body;
    expect(view.overdue).toMatchObject({ remaining: 4000 });
    // Pays the rest: recovered at once (seen on the next look, no need to wait for the 1st).
    await ravi.entry(TransactionType.GOT, 4000, ist('2026-01-10'));
    view = (await http().get('/customer/score').set(ravi.auth).expect(200)).body;
    expect(view).toMatchObject({ band: 'good', overdue: null, score: 71 });
    expect(view.events[0]).toMatchObject({ delta: 21, lateMonths: 2, scoreAfter: 71, type: 'recovered' });
    // Seen again: nothing applied twice.
    expect((await http().get('/customer/score').set(ravi.auth).expect(200)).body.score).toBe(71);
    expect(await events.countDocuments({ type: 'recovered' })).toBe(1);

    // Its January statement was paid during January too: on time next 1st, the late mark starts fading.
    await firstOfMonth('2026-02-01');
    expect(await scoreOf(ravi.id)).toBe(74);
  });

  it('paying at least half costs half; the hourly sweep recovers without anyone looking', async () => {
    const ravi = await newCustomer();
    await ravi.entry(TransactionType.GAVE, 10000, ist('2025-10-15'));
    await firstOfMonth('2025-11-01');
    await ravi.entry(TransactionType.GOT, 6000, ist('2025-11-20'));
    await firstOfMonth('2025-12-01');
    expect(await scoreOf(ravi.id)).toBe(70);
    expect((await events.findOne().lean())).toMatchObject({ delta: -5, paid: 6000, type: 'partial' });

    await ravi.entry(TransactionType.GOT, 4000, ist('2025-12-03'));
    expect(await scores.sweepOverdue(ist('2025-12-04'))).toBe(1);
    expect(await scoreOf(ravi.id)).toBe(73); // 5 lost, 2 kept as the late mark
  });

  it('includes what they owe Kaapy after a cash-out, and repayments to Kaapy count', async () => {
    const ravi = await newCustomer();
    await debts.create({
      accountId: ravi.account._id,
      cashOutId: new Types.ObjectId(),
      createdAt: ist('2025-10-20'),
      customerId: new Types.ObjectId(),
      events: [{ amount: 5000, at: ist('2025-10-20'), outstandingAfter: 5000, type: 'opened' }],
      outstanding: 5000,
      principal: 5000,
      shopId: new Types.ObjectId(),
    });
    await firstOfMonth('2025-11-01');
    expect(await statements.findOne().lean()).toMatchObject({ due: 5000, kaapyDue: 5000, shopsDue: 0 });
    await debts.updateOne({}, { $push: { events: { amount: 5000, at: ist('2025-11-15'), outstandingAfter: 0, reference: 'razorpay:x', type: 'repayment' } } });
    await firstOfMonth('2025-12-01');
    expect(await scoreOf(ravi.id)).toBe(78);
  });

  it('waits for the month’s interest; nothing owed means no change; never above 100', async () => {
    const ravi = await newCustomer();
    expect(await scores.runDue(ist('2025-11-01', '06:00'))).toMatchObject({ statements: 0 });
    await firstOfMonth('2025-11-01');
    await firstOfMonth('2025-12-01');
    expect(await scoreOf(ravi.id)).toBe(75);
    expect(await events.countDocuments()).toBe(0);
    expect(await statements.findOne({ period: '2025-11' }).lean()).toMatchObject({ outcome: 'nothing_due' });

    await accounts.updateOne({ _id: ravi.id }, { $set: { score: 99 } });
    await ravi.entry(TransactionType.GAVE, 1000, ist('2025-12-10'));
    await firstOfMonth('2026-01-01');
    await ravi.entry(TransactionType.GOT, 1000, ist('2026-01-10'));
    await firstOfMonth('2026-02-01');
    expect(await scoreOf(ravi.id)).toBe(100);
    expect((await events.findOne({ type: 'on_time' }).lean())?.delta).toBe(1);
  });

  it('admin can run the review on demand', async () => {
    const ravi = await newCustomer();
    await ravi.entry(TransactionType.GAVE, 1000, ist('2025-10-15'));
    await http().post('/admin/scores/run').expect(401);
    const run = (await http().post('/admin/scores/run').set('x-admin-key', ADMIN_KEY).expect(200)).body;
    expect(run).toEqual({ period: expect.stringMatching(/^\d{4}-\d{2}$/), recovered: 0, reviewed: 0, statements: 0 });
  });
});
