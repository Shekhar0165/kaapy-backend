import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { INestApplication, Logger } from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { CustomerAppModelsModule } from '../src/customer-app/customer-app-models.module.js';
import { CreditCycleModule } from '../src/score/credit-cycle.module.js';
import { FirebaseService } from '../src/firebase/firebase.service.js';
import { Test } from '@nestjs/testing';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Model, Types } from 'mongoose';
import request from 'supertest';
import { SessionService } from '../src/auth/session.service.js';
import type { LanguageCode } from '../src/common/languages.js';
import { createValidationPipe } from '../src/common/validation.js';
import { Customer, CustomerDocument, CustomerSchema } from '../src/customer/schemas/customer.schema.js';
import { RedisService } from '../src/redis/redis.service.js';
import { JwtAuthGuard } from '../src/shop/jwt-auth.guard.js';
import { Shop, ShopProvider, ShopSchema } from '../src/shop/schemas/shop.schema.js';
import {
  buildNotificationMessage,
  formatIst,
  formatRs,
  toGsm7,
} from '../src/transaction/notification-message.js';
import {
  NotificationEmailService,
  type ResendLike,
} from '../src/transaction/notification-email.service.js';
import {
  MAX_EMAILS_PER_CUSTOMER_PER_DAY,
  MAX_EMAILS_PER_SHOP_PER_DAY,
  NotificationService,
} from '../src/transaction/notification.service.js';
import {
  Transaction,
  TransactionDocument,
  TransactionSchema,
  TransactionType,
} from '../src/transaction/schemas/transaction.schema.js';
import { TransactionController } from '../src/transaction/transaction.controller.js';
import { TransactionService } from '../src/transaction/transaction.service.js';
import {
  CustomerAccount,
  CustomerAccountDocument,
} from '../src/customer-app/schemas/customer-account.schema.js';
import {
  CustomerNotification,
  CustomerNotificationDocument,
} from '../src/customer-app/schemas/customer-notification.schema.js';
import { DeviceToken, DeviceTokenDocument } from '../src/customer-app/schemas/device-token.schema.js';
import { FakeRedisService, JWT_SECRET } from './support/test-app.js';

// 14 Oct 2026, 11:43 AM IST
const AT = new Date('2026-10-14T06:13:00.000Z');

describe('notification message', () => {
  const base = {
    amount: 50000,
    balanceAfter: 515000,
    createdAt: AT,
    note: 'Tea, biscuits',
    shopName: 'Sharma General Store',
    type: 'gave' as const,
  };

  it('formats a "gave" entry', () => {
    expect(buildNotificationMessage(base)).toBe(
      'Sharma General Store: Rs.500 added to your khata (Tea, biscuits) on 14 Oct 2026, 11:43 AM. Total due: Rs.5,150.',
    );
  });

  it('formats a "got" entry (no note)', () => {
    expect(buildNotificationMessage({ ...base, balanceAfter: 465000, type: 'got' })).toBe(
      'Sharma General Store: Rs.500 received on 14 Oct 2026, 11:43 AM. Total due: Rs.4,650.',
    );
  });

  it('says "No dues." at zero and "Advance" when negative', () => {
    expect(buildNotificationMessage({ ...base, balanceAfter: 0, note: null, type: 'got' })).toMatch(
      / No dues\.$/,
    );
    expect(buildNotificationMessage({ ...base, balanceAfter: -25050, type: 'got' })).toMatch(
      / Advance: Rs\.250\.50\.$/,
    );
  });

  it('truncates a long note to 40 and a long shop name to 30 characters', () => {
    const text = buildNotificationMessage({
      ...base,
      note: 'Rice 5 kg, cooking oil 2 litres, sugar 1 kg, tea powder',
      shopName: 'Shri Ganesh Kirana and General Provision Store',
    });
    const shop = text.split(':')[0];
    const note = text.match(/\((.*)\)/)?.[1] ?? '';
    expect(shop.length).toBeLessThanOrEqual(30);
    expect(shop.endsWith('...')).toBe(true);
    expect(note.length).toBeLessThanOrEqual(40);
    expect(note.endsWith('...')).toBe(true);
  });

  it('keeps only GSM-7 characters (no ₹, emoji, Hindi, curly quotes)', () => {
    expect(toGsm7('चाय Tea ₹50 “2 kg” 🍪  biscuits')).toBe('Tea 50 2 kg biscuits');
    const text = buildNotificationMessage({ ...base, note: '₹ चाय 🍵', shopName: 'शर्मा Store' });
    expect(text).toBe(
      'Store: Rs.500 added to your khata on 14 Oct 2026, 11:43 AM. Total due: Rs.5,150.',
    );
    expect(/^[\x20-\x7E]*$/.test(text)).toBe(true);
  });

  it('uses Indian grouping and IST time', () => {
    expect(formatRs(12000000)).toBe('Rs.1,20,000');
    expect(formatRs(1234567800)).toBe('Rs.1,23,45,678');
    expect(formatRs(-50)).toBe('Rs.0.50');
    expect(formatIst(new Date('2026-10-13T18:45:00.000Z'))).toBe('14 Oct 2026, 12:15 AM');
    expect(formatIst(new Date('2026-10-14T12:00:00.000Z'))).toBe('14 Oct 2026, 5:30 PM');
  });
});

describe('NotificationEmailService', () => {
  const params = { subject: 'Sharma: khata update', text: 'Hello', to: 'c@example.com', transactionId: 'tx1' };

  it('sends text and plain HTML with an idempotency key, no links', async () => {
    const send = vi.fn().mockResolvedValue({ error: null });
    const result = await NotificationEmailService.withClient({ emails: { send } }).send(params);
    expect(result).toEqual({ ok: true });
    const [payload, options] = send.mock.calls[0];
    expect(payload).toMatchObject({ subject: 'Sharma: khata update', text: 'Hello', to: 'c@example.com' });
    expect(payload.html).toBe('<p>Hello</p>');
    expect(options).toEqual({ idempotencyKey: 'kaapy-entry-tx1' });
  });

  it('retries once on a network error with the same idempotency key', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValue({ error: null });
    const result = await NotificationEmailService.withClient({ emails: { send } }).send(params);
    expect(result).toEqual({ ok: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toEqual(send.mock.calls[0][1]);
  });

  it('gives up after one retry', async () => {
    const send = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    const result = await NotificationEmailService.withClient({ emails: { send } }).send(params);
    expect(result).toEqual({ error: 'network', ok: false });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not retry a provider error', async () => {
    const send = vi.fn().mockResolvedValue({ error: { statusCode: 422 } });
    const result = await NotificationEmailService.withClient({ emails: { send } }).send(params);
    expect(result).toEqual({ error: 'provider_error', ok: false });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('times out after 8 seconds without retrying', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(() => new Promise<never>(() => undefined));
      const pending = NotificationEmailService.withClient({ emails: { send } } as ResendLike).send(params);
      await vi.advanceTimersByTimeAsync(8000);
      expect(await pending).toEqual({ error: 'timeout', ok: false });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports not_configured without an API key', async () => {
    expect(await NotificationEmailService.withClient(null).send(params)).toEqual({
      error: 'not_configured',
      ok: false,
    });
  });

  it('never logs addresses or message text', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const consoleSpies = (['log', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    try {
      const send = vi.fn().mockResolvedValue({ error: { statusCode: 500 } });
      await NotificationEmailService.withClient({ emails: { send } }).send({
        ...params,
        text: 'SECRET-TEXT',
        to: 'secret@example.com',
      });
      const logged = [...write.mock.calls, ...consoleSpies.flatMap((s) => s.mock.calls)].flat().join(' ');
      expect(logged).not.toContain('secret@example.com');
      expect(logged).not.toContain('SECRET-TEXT');
    } finally {
      write.mockRestore();
      consoleSpies.forEach((s) => s.mockRestore());
    }
  });
});

describe('customer email on a new entry', () => {
  let replSet: MongoMemoryReplSet;
  let app: INestApplication<Server>;
  let customers: Model<CustomerDocument>;
  let transactions: Model<TransactionDocument>;
  let shops: Model<Shop>;
  let jwt: JwtService;
  let redis: FakeRedisService;
  let notifications: NotificationService;
  let accounts: Model<CustomerAccountDocument>;
  let inbox: Model<CustomerNotificationDocument>;
  let devices: Model<DeviceTokenDocument>;
  const emailSend = vi.fn();
  const firebase = { isConfigured: true, sendToTokens: vi.fn() };

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    redis = new FakeRedisService();
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(replSet.getUri('kaapy-notify-test')),
        MongooseModule.forFeature([
          { name: Customer.name, schema: CustomerSchema },
          { name: Transaction.name, schema: TransactionSchema },
          { name: Shop.name, schema: ShopSchema },
        ]),
        CustomerAppModelsModule,
        CreditCycleModule,
        JwtModule.register({ secret: JWT_SECRET }),
      ],
      controllers: [TransactionController],
      providers: [
        TransactionService,
        NotificationService,
        SessionService,
        JwtAuthGuard,
        { provide: RedisService, useValue: redis },
        { provide: NotificationEmailService, useValue: { send: emailSend } },
        { provide: FirebaseService, useValue: firebase },
      ],
    }).compile();

    app = moduleRef.createNestApplication<INestApplication<Server>>({ logger: false });
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    customers = moduleRef.get(getModelToken(Customer.name));
    transactions = moduleRef.get(getModelToken(Transaction.name));
    shops = moduleRef.get(getModelToken(Shop.name));
    jwt = moduleRef.get(JwtService);
    notifications = moduleRef.get(NotificationService);
    accounts = moduleRef.get(getModelToken(CustomerAccount.name));
    inbox = moduleRef.get(getModelToken(CustomerNotification.name));
    devices = moduleRef.get(getModelToken(DeviceToken.name));
    for (const model of [customers, transactions, shops, accounts, inbox, devices] as Model<unknown>[]) {
      await model.createCollection();
      await model.syncIndexes();
    }
  }, 180000);

  afterAll(async () => {
    await app?.close();
    await replSet?.stop();
  });

  beforeEach(async () => {
    await transactions.deleteMany({});
    await customers.deleteMany({});
    await shops.deleteMany({});
    await accounts.deleteMany({});
    await inbox.deleteMany({});
    await devices.deleteMany({});
    redis.data.clear();
    emailSend.mockReset();
    emailSend.mockResolvedValue({ ok: true });
    firebase.isConfigured = true;
    firebase.sendToTokens.mockReset();
    firebase.sendToTokens.mockResolvedValue({ invalidTokens: [], successCount: 1 });
  });

  const http = () => request(app.getHttpServer());

  async function newShop(overrides: Record<string, unknown> = {}) {
    const doc = await shops.create({
      address: 'Not provided',
      fullName: 'Rakesh Sharma',
      gmail: `${randomUUID()}@gmail.com`,
      isGmailVerify: true,
      passwordHash: 'x',
      provider: ShopProvider.GAMIL,
      shopName: 'Sharma General Store',
      ...overrides,
    });
    const shopId = doc.id as string;
    const token = await jwt.signAsync({ sub: shopId, gmail: 'x@gmail.com', type: 'access' }, { expiresIn: '1h' });
    return { auth: { Authorization: `Bearer ${token}` }, shopId };
  }

  async function newCustomer(shopId: string, email: string | null = 'customer@example.com') {
    const doc = await customers.create({
      email,
      name: 'Ramesh Kumar',
      phone: `+919${Math.floor(100000000 + Math.random() * 899999999)}`,
      shopId: new Types.ObjectId(shopId),
    });
    return doc.id as string;
  }

  function postEntry(
    shop: { auth: Record<string, string> },
    customerId: string,
    { note = 'Tea, biscuits', clientRequestId = randomUUID() } = {},
  ) {
    return http()
      .post(`/customers/${customerId}/transactions`)
      .set(shop.auth)
      .send({ amount: 50000, clientRequestId, note, type: 'gave' });
  }

  async function newEntry(shop: { auth: Record<string, string> }, customerId: string, note = 'Tea, biscuits') {
    const { body } = await postEntry(shop, customerId, { note }).expect(201);
    return body;
  }

  const stored = async (id: string) => (await transactions.findById(id).lean())?.notification;

  /** The email goes out in the background after the save: wait for its outcome. */
  async function settled(id: string) {
    await vi.waitFor(async () => expect((await stored(id))?.status).not.toBe('pending'), { timeout: 5000 });
    return stored(id);
  }

  /** The text of the one email sent so far. */
  const sentText = () => emailSend.mock.calls[0]?.[0]?.text as string;

  it('saving an entry for a customer with an email emails them from the server', async () => {
    const shop = await newShop();
    const body = await newEntry(shop, await newCustomer(shop.shopId, 'ramesh@example.com'));

    // Saved straight away; the email follows in the background.
    expect(body.transaction.notification).toEqual({ status: 'pending' });
    expect((await settled(body.transaction.id))?.status).toBe('email_sent');
    expect(emailSend).toHaveBeenCalledTimes(1);
    expect(emailSend).toHaveBeenCalledWith({
      subject: 'Sharma General Store: khata update',
      text: expect.stringMatching(
        /^Sharma General Store: Rs\.500 added to your khata \(Tea, biscuits\) on \d{1,2} \w{3} \d{4}, \d{1,2}:\d{2} (AM|PM)\. Total due: Rs\.500\.$/,
      ),
      to: 'ramesh@example.com',
      transactionId: body.transaction.id,
    });
    // The date in the email is the stored createdAt in IST.
    expect(sentText()).toContain(formatIst(new Date(body.transaction.createdAt)));
  });

  it('the response carries nothing for sending an SMS', async () => {
    const shop = await newShop();
    const body = await newEntry(shop, await newCustomer(shop.shopId));
    expect(Object.keys(body).sort()).toEqual(['balance', 'transaction']);
    expect(body.transaction.notification).not.toHaveProperty('smsDelivered');
    await settled(body.transaction.id);
  });

  it('the old SMS report endpoint is gone', async () => {
    const shop = await newShop();
    const body = await newEntry(shop, await newCustomer(shop.shopId));
    await settled(body.transaction.id);
    await http()
      .post(`/transactions/${body.transaction.id}/notification`)
      .set(shop.auth)
      .send({ smsResult: 'sent' })
      .expect(404);
  });

  it("a customer without an email: 'skipped', nothing sent", async () => {
    const shop = await newShop();
    const body = await newEntry(shop, await newCustomer(shop.shopId, null));

    expect(body.transaction.notification.status).toBe('skipped');
    expect((await stored(body.transaction.id))?.status).toBe('skipped');
    expect(emailSend).not.toHaveBeenCalled();
  });

  it('Resend failing: not_delivered with a short error code', async () => {
    emailSend.mockResolvedValue({ error: 'provider_error', ok: false });
    const shop = await newShop();
    const entry = await newEntry(shop, await newCustomer(shop.shopId));

    const notification = await settled(entry.transaction.id);
    expect(notification).toMatchObject({ emailError: 'provider_error', emailSent: false, status: 'not_delivered' });
  });

  it('a retry with the same clientRequestId never emails twice', async () => {
    const shop = await newShop();
    const customerId = await newCustomer(shop.shopId);
    const clientRequestId = randomUUID();

    const first = await postEntry(shop, customerId, { clientRequestId }).expect(201);
    await settled(first.body.transaction.id);
    const retry = await postEntry(shop, customerId, { clientRequestId }).expect(200);

    expect(retry.body.transaction.id).toBe(first.body.transaction.id);
    expect(retry.body.transaction.notification.status).toBe('email_sent');
    expect(emailSend).toHaveBeenCalledTimes(1);
  });

  it('a double tap (parallel saves with one clientRequestId) sends exactly one email', async () => {
    // A slow email widens the race window.
    emailSend.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 150)));
    const shop = await newShop();
    const customerId = await newCustomer(shop.shopId);
    const clientRequestId = randomUUID();

    const responses = await Promise.all(
      Array.from({ length: 6 }, () => postEntry(shop, customerId, { clientRequestId })),
    );

    expect(responses.every((r) => r.status === 201 || r.status === 200)).toBe(true);
    await settled(responses[0].body.transaction.id);
    expect(emailSend).toHaveBeenCalledTimes(1);
  });

  it('the email goes only to the address saved on the customer', async () => {
    const shop = await newShop();
    const customerId = await newCustomer(shop.shopId, 'saved@example.com');
    await http()
      .post(`/customers/${customerId}/transactions`)
      .set(shop.auth)
      .send({ amount: 50000, clientRequestId: randomUUID(), email: 'attacker@example.com', type: 'gave' })
      .expect(400);
    const entry = await newEntry(shop, customerId);
    await settled(entry.transaction.id);
    expect(emailSend).toHaveBeenCalledWith(expect.objectContaining({ to: 'saved@example.com' }));
  });

  it('an email removed after saving: not_delivered, nothing sent', async () => {
    const shop = await newShop();
    const customerId = await newCustomer(shop.shopId);
    const entry = await insertPending(shop.shopId, customerId);
    await customers.updateOne({ _id: customerId }, { $set: { email: null } });

    expect(await notifications.sendEntryNotification(new Types.ObjectId(shop.shopId), entry._id)).toBe('not_delivered');
    expect((await stored(entry.id))?.emailError).toBe('no_email');
    expect(emailSend).not.toHaveBeenCalled();
  });

  it('sendEntryNotification leaves a finished entry alone and never throws', async () => {
    const shop = await newShop();
    const body = await newEntry(shop, await newCustomer(shop.shopId));
    await settled(body.transaction.id);

    const id = new Types.ObjectId(body.transaction.id);
    expect(await notifications.sendEntryNotification(new Types.ObjectId(shop.shopId), id)).toBeNull();
    // Another shop's entry: nothing happens.
    expect(await notifications.sendEntryNotification(new Types.ObjectId(), id)).toBeNull();
    expect(emailSend).toHaveBeenCalledTimes(1);
  });

  it('logs ids, codes and booleans only', async () => {
    const logSpy = vi.spyOn(Logger.prototype, 'log');
    emailSend.mockResolvedValue({ error: 'provider_error', ok: false });
    const shop = await newShop();
    const customerId = await newCustomer(shop.shopId, 'private@example.com');
    const entry = await newEntry(shop, customerId);
    await settled(entry.transaction.id);

    const line = logSpy.mock.calls.map((call) => String(call[0])).find((text) => text.includes(entry.transaction.id));
    expect(line).toBe(
      `Entry ${entry.transaction.id} notification: not_delivered ` +
        '(inApp=false, pushSent=false, emailError=provider_error, emailAttempted=true, customerHasEmail=true)',
    );
    const phone = (await customers.findById(customerId).lean())?.phone as string;
    const everything = logSpy.mock.calls.flat().join(' ');
    expect(everything).not.toContain('private@example.com');
    expect(everything).not.toContain(phone);
    expect(everything).not.toContain('Tea, biscuits');
    logSpy.mockRestore();
  });

  it(`stops at ${MAX_EMAILS_PER_CUSTOMER_PER_DAY} emails per customer per day`, async () => {
    const shop = await newShop();
    const customerId = await newCustomer(shop.shopId);
    const statuses: string[] = [];
    for (let i = 0; i < MAX_EMAILS_PER_CUSTOMER_PER_DAY + 1; i += 1) {
      const entry = await newEntry(shop, customerId);
      statuses.push((await settled(entry.transaction.id))?.status as string);
    }
    expect(statuses.slice(0, MAX_EMAILS_PER_CUSTOMER_PER_DAY).every((s) => s === 'email_sent')).toBe(true);
    expect(statuses.at(-1)).toBe('not_delivered');
    expect(emailSend).toHaveBeenCalledTimes(MAX_EMAILS_PER_CUSTOMER_PER_DAY);

    // Another customer of the same shop is unaffected.
    const other = await newEntry(shop, await newCustomer(shop.shopId));
    expect((await settled(other.transaction.id))?.status).toBe('email_sent');
  });

  it(`stops at ${MAX_EMAILS_PER_SHOP_PER_DAY} emails per shop per day`, async () => {
    const shop = await newShop();
    // Pretend the shop already used today's allowance (key uses the IST day).
    const day = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
    redis.data.set(`notify:email:shop:${shop.shopId}:${day}`, String(MAX_EMAILS_PER_SHOP_PER_DAY));

    const entry = await newEntry(shop, await newCustomer(shop.shopId));
    const notification = await settled(entry.transaction.id);

    expect(notification).toMatchObject({ emailError: 'rate_limited', status: 'not_delivered' });
    expect(emailSend).not.toHaveBeenCalled();
  });

  /** A 'pending' entry written directly, as if the server stopped before emailing. */
  async function insertPending(
    shopId: string,
    customerId: string,
    createdAt = new Date(),
    language: LanguageCode = 'en',
  ): Promise<TransactionDocument> {
    return transactions.create({
      amount: 50000,
      balanceAfter: 50000,
      clientRequestId: randomUUID(),
      createdAt,
      customerId: new Types.ObjectId(customerId),
      note: 'Tea',
      notification: { includeNote: true, language, status: 'pending' },
      shopId: new Types.ObjectId(shopId),
      type: TransactionType.GAVE,
    });
  }

  it('cleanup turns 24h-old pending entries into unknown and never emails', async () => {
    const shop = await newShop();
    const customerId = await newCustomer(shop.shopId);
    const now = new Date();
    const old = await insertPending(shop.shopId, customerId, new Date(now.getTime() - 25 * 60 * 60 * 1000));
    const fresh = await insertPending(shop.shopId, customerId, new Date(now.getTime() - 60 * 1000));
    const done = await newEntry(shop, customerId);
    await settled(done.transaction.id);
    emailSend.mockClear();

    expect(await notifications.markStaleAsUnknown(now)).toBe(1);
    expect((await stored(old.id))?.status).toBe('unknown');
    expect((await stored(fresh.id))?.status).toBe('pending');
    expect((await stored(done.transaction.id))?.status).toBe('email_sent');

    // An 'unknown' entry is never emailed later.
    expect(await notifications.sendEntryNotification(new Types.ObjectId(shop.shopId), old._id)).toBeNull();
    expect(emailSend).not.toHaveBeenCalled();
  });

  describe('customers with the Kaapy app (push, else email)', () => {
    /** Signs the shop's customer in to the app, optionally with phones registered for push. */
    async function signInCustomer(customerId: string, tokens: string[] = [], language: LanguageCode = 'en') {
      const customer = await customers.findById(customerId).orFail();
      // A high Kaapy credit limit: these tests are about messages, not the ₹100 limit.
      const account = await accounts.create({
        creditLimit: 10_000_000,
        creditTermsAcceptedAt: new Date(),
        email: `${randomUUID()}@example.com`,
        language,
        phone: customer.phone,
      });
      for (const token of tokens) {
        await devices.create({ accountId: account._id, platform: 'android', token });
      }
      return account;
    }

    it('records the entry in the app, pushes it to every phone, and sends no email', async () => {
      const shop = await newShop();
      const customerId = await newCustomer(shop.shopId, 'ramesh@example.com');
      const account = await signInCustomer(customerId, ['token-phone-one-aaaaaaaaaa', 'token-phone-two-bbbbbbbbbb']);

      const body = await newEntry(shop, customerId);
      expect(body.transaction.notification).toEqual({ status: 'pending' });
      const final = await settled(body.transaction.id);
      expect(final?.status).toBe('app_sent');
      expect(final?.pushSent).toBe(true);
      expect(emailSend).not.toHaveBeenCalled();

      const saved = await inbox.findOne({ transactionId: body.transaction.id }).lean().orFail();
      expect(saved.accountId.equals(account._id)).toBe(true);
      expect(saved.khataId.toString()).toBe(customerId);
      expect(saved.title).toBe('Sharma General Store: khata update');
      expect(saved.body).toMatch(/^Sharma General Store: Rs\.500 added to your khata \(Tea, biscuits\)/);
      expect(saved.pushedAt).toBeInstanceOf(Date);
      expect(saved.readAt).toBeNull();

      expect(firebase.sendToTokens).toHaveBeenCalledTimes(1);
      const [tokens, message] = firebase.sendToTokens.mock.calls[0];
      expect([...tokens].sort()).toEqual(['token-phone-one-aaaaaaaaaa', 'token-phone-two-bbbbbbbbbb']);
      expect(message).toEqual({
        body: saved.body,
        data: { khataId: customerId, kind: 'ledger_entry', notificationId: saved._id.toString(), shopId: shop.shopId },
        title: saved.title,
      });
    });

    it('a customer with the app but no email is notified, not skipped', async () => {
      const shop = await newShop();
      const customerId = await newCustomer(shop.shopId, null);
      await signInCustomer(customerId, ['token-phone-one-aaaaaaaaaa']);
      const body = await newEntry(shop, customerId);
      expect((await settled(body.transaction.id))?.status).toBe('app_sent');
    });

    it('uses the language the customer chose in the app', async () => {
      const shop = await newShop();
      const customerId = await newCustomer(shop.shopId);
      await signInCustomer(customerId, ['token-phone-one-aaaaaaaaaa'], 'hi');
      const body = await newEntry(shop, customerId);
      await settled(body.transaction.id);
      const saved = await inbox.findOne({ transactionId: body.transaction.id }).lean().orFail();
      expect(saved.body).toBe(
        buildNotificationMessage({
          amount: 50000,
          balanceAfter: 50000,
          createdAt: new Date(body.transaction.createdAt),
          includeNote: true,
          language: 'hi',
          note: 'Tea, biscuits',
          shopName: 'Sharma General Store',
          type: TransactionType.GAVE,
        }),
      );
    });

    it('no phone registered: kept in the app list and emailed instead', async () => {
      const shop = await newShop();
      const customerId = await newCustomer(shop.shopId, 'ramesh@example.com');
      await signInCustomer(customerId);
      const body = await newEntry(shop, customerId);
      const final = await settled(body.transaction.id);
      expect(final?.status).toBe('email_sent');
      expect(final?.pushSent).toBe(false);
      expect(firebase.sendToTokens).not.toHaveBeenCalled();
      expect(await inbox.countDocuments({ transactionId: body.transaction.id })).toBe(1);
    });

    it('push failing with no email: still app_sent (it is in the app list)', async () => {
      firebase.sendToTokens.mockResolvedValue({ invalidTokens: [], successCount: 0 });
      const shop = await newShop();
      const customerId = await newCustomer(shop.shopId, null);
      await signInCustomer(customerId, ['token-phone-one-aaaaaaaaaa']);
      const body = await newEntry(shop, customerId);
      const final = await settled(body.transaction.id);
      expect(final?.status).toBe('app_sent');
      expect(final?.pushSent).toBe(false);
    });

    it('Firebase not configured: no push is tried, email is the fallback', async () => {
      firebase.isConfigured = false;
      const shop = await newShop();
      const customerId = await newCustomer(shop.shopId, 'ramesh@example.com');
      await signInCustomer(customerId, ['token-phone-one-aaaaaaaaaa']);
      const body = await newEntry(shop, customerId);
      expect((await settled(body.transaction.id))?.status).toBe('email_sent');
      expect(firebase.sendToTokens).not.toHaveBeenCalled();
    });

    it('deletes tokens FCM says are dead', async () => {
      firebase.sendToTokens.mockResolvedValue({ invalidTokens: ['token-dead-cccccccccccccccc'], successCount: 1 });
      const shop = await newShop();
      const customerId = await newCustomer(shop.shopId);
      await signInCustomer(customerId, ['token-dead-cccccccccccccccc', 'token-live-dddddddddddddddd']);
      const body = await newEntry(shop, customerId);
      await settled(body.transaction.id);
      expect((await devices.find().lean()).map((device) => device.token)).toEqual(['token-live-dddddddddddddddd']);
    });

    it('a retried request never notifies twice', async () => {
      const shop = await newShop();
      const customerId = await newCustomer(shop.shopId);
      await signInCustomer(customerId, ['token-phone-one-aaaaaaaaaa']);
      const clientRequestId = randomUUID();
      const first = await postEntry(shop, customerId, { clientRequestId }).expect(201);
      await settled(first.body.transaction.id);
      await postEntry(shop, customerId, { clientRequestId }).expect(200);
      expect(firebase.sendToTokens).toHaveBeenCalledTimes(1);
      expect(await inbox.countDocuments()).toBe(1);
    });

    it('messages turned off: nothing reaches the app either', async () => {
      const shop = await newShop({ settings: { notifyCustomers: false } });
      const customerId = await newCustomer(shop.shopId);
      await signInCustomer(customerId, ['token-phone-one-aaaaaaaaaa']);
      const body = await newEntry(shop, customerId);
      expect(body.transaction.notification).toEqual({ status: 'skipped' });
      expect(await inbox.countDocuments()).toBe(0);
      expect(firebase.sendToTokens).not.toHaveBeenCalled();
    });
  });

  it('notification updates cannot touch the immutable ledger fields', async () => {
    const shop = await newShop();
    const entry = await newEntry(shop, await newCustomer(shop.shopId));
    await settled(entry.transaction.id);
    await expect(
      transactions.updateOne(
        { _id: entry.transaction.id },
        { $set: { 'notification.status': 'email_sent', amount: 1 } },
      ),
    ).rejects.toThrow('immutable');
    expect((await transactions.findById(entry.transaction.id).lean())?.amount).toBe(50000);
  });

  it("entries saved while the app sent SMS still list with their status", async () => {
    const shop = await newShop();
    const customerId = await newCustomer(shop.shopId);
    // As stored by the SMS version (extra fields included).
    await transactions.collection.insertOne({
      amount: 100,
      balanceAfter: 100,
      clientRequestId: randomUUID(),
      createdAt: new Date(),
      customerId: new Types.ObjectId(customerId),
      note: null,
      notification: { emailSent: false, smsDelivered: true, smsResult: 'sent', status: 'sms_sent' },
      shopId: new Types.ObjectId(shop.shopId),
      type: 'gave',
    });

    const list = await http().get(`/customers/${customerId}/transactions`).set(shop.auth).expect(200);
    expect(list.body.items[0].notification).toEqual({ status: 'sms_sent' });
  });

  describe('shop message settings (read on the server when the entry is saved)', () => {
    const settings = (values: Record<string, unknown>) => ({
      settings: { emailFallback: true, includeNote: true, messageLanguage: 'en', notifyCustomers: true, ...values },
    });

    it("notifyCustomers off: the entry is saved, status 'skipped', nothing sent", async () => {
      const shop = await newShop(settings({ notifyCustomers: false }));
      const customerId = await newCustomer(shop.shopId);
      const body = await newEntry(shop, customerId);

      expect(body.transaction.amount).toBe(50000);
      expect(body.balance).toBe(50000);
      expect(body.transaction.notification.status).toBe('skipped');
      expect(emailSend).not.toHaveBeenCalled();

      // The ledger lists it as skipped too.
      const list = await http().get(`/customers/${customerId}/transactions`).set(shop.auth).expect(200);
      expect(list.body.items[0].notification.status).toBe('skipped');
    });

    it("messageLanguage 'app' with Hindi: Hindi text with ₹ and Latin digits", async () => {
      const shop = await newShop({ language: 'hi', ...settings({ messageLanguage: 'app' }) });
      const body = await newEntry(shop, await newCustomer(shop.shopId), 'चाय');
      await settled(body.transaction.id);
      expect(sentText()).toContain('आपके खाते में ₹500 उधार लिखा (चाय)');
      expect(sentText()).toContain('कुल बाकी: ₹500');
      expect(sentText()).not.toMatch(/[०-९]/);
    });

    it("messageLanguage 'en' keeps English even for a Hindi shop, and 'app' with 'en' is English", async () => {
      const hindi = await newShop({ language: 'hi', ...settings({ messageLanguage: 'en' }) });
      const english = await newShop({ language: 'en', ...settings({ messageLanguage: 'app' }) });
      const a = await newEntry(hindi, await newCustomer(hindi.shopId));
      const b = await newEntry(english, await newCustomer(english.shopId));
      await settled(a.transaction.id);
      await settled(b.transaction.id);
      for (const [payload] of emailSend.mock.calls) {
        expect(payload.text).toMatch(/^Sharma General Store: Rs\.500 added to your khata \(Tea, biscuits\)/);
      }
      expect(emailSend).toHaveBeenCalledTimes(2);
    });

    it('includeNote off leaves the item out of the email', async () => {
      const shop = await newShop(settings({ includeNote: false }));
      const body = await newEntry(shop, await newCustomer(shop.shopId), 'Secret item');
      await settled(body.transaction.id);
      expect(sentText()).not.toContain('Secret item');
      expect(sentText()).toMatch(/^Sharma General Store: Rs\.500 added to your khata on /);
      // The entry itself still keeps the note.
      expect(body.transaction.note).toBe('Secret item');
    });

    it('the old emailFallback setting no longer stops the email', async () => {
      const shop = await newShop(settings({ emailFallback: false }));
      const entry = await newEntry(shop, await newCustomer(shop.shopId));
      expect((await settled(entry.transaction.id))?.status).toBe('email_sent');
    });

    it('the email uses the message language for the text and the subject', async () => {
      const shop = await newShop({ language: 'ta', ...settings({ messageLanguage: 'app' }) });
      const entry = await newEntry(shop, await newCustomer(shop.shopId), 'அரிசி');
      await settled(entry.transaction.id);
      expect(emailSend).toHaveBeenCalledWith(
        expect.objectContaining({ subject: 'Sharma General Store: கணக்கு விவரம்' }),
      );
      expect(sentText()).toContain('₹500');
    });

    it('settings changed after saving do not change that entry', async () => {
      const shop = await newShop(settings({}));
      const customerId = await newCustomer(shop.shopId);
      // Saved in English, then the shop switches to Hindi before the email goes out.
      const entry = await insertPending(shop.shopId, customerId, new Date(), 'en');
      await shops.updateOne({ _id: shop.shopId }, { $set: { language: 'hi', 'settings.messageLanguage': 'app' } });

      expect(await notifications.sendEntryNotification(new Types.ObjectId(shop.shopId), entry._id)).toBe('email_sent');
      expect(sentText()).toMatch(/^Sharma General Store: Rs\./);
    });
  });
});
