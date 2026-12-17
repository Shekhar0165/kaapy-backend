import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { timingSafeEqual } from 'node:crypto';
import { isValidObjectId, Model, Types, type QueryFilter } from 'mongoose';
import { isMasterOtp, masterOtp } from '../common/master-otp.js';
import { normalizeIndianMobile } from '../customer/phone.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { creditOf, creditUsed } from '../credit/credit.js';
import { FirebaseNotConfiguredError, FirebaseService } from '../firebase/firebase.service.js';
import { GeocodingService, type ReverseGeocodeResult } from '../geocoding/geocoding.service.js';
import { RedisService } from '../redis/redis.service.js';
import { settingsOf, Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import { Transaction, TransactionDocument } from '../transaction/schemas/transaction.schema.js';
import { decodeCursor, encodeCursor } from '../transaction/transaction.service.js';
import {
  CursorQueryDto,
  CustomerNotificationDto,
  CustomerNotificationListDto,
  CustomerProfileDto,
  KhataDto,
  KhataEntriesDto,
  KhataListDto,
  MarkNotificationsReadDto,
  RegisterDeviceDto,
  SetCustomerLocationDto,
  TestPhoneCodeDto,
  TestPhoneCodeSentDto,
  TestPhoneConfirmDto,
  UnreadCountDto,
  UpdateCustomerProfileDto,
  VerifyPhoneDto,
} from './dto/customer-app.dto.js';
import { CustomerAccount, CustomerAccountDocument } from './schemas/customer-account.schema.js';
import {
  CustomerNotification,
  CustomerNotificationDocument,
} from './schemas/customer-notification.schema.js';
import { DeviceToken, DeviceTokenDocument } from './schemas/device-token.schema.js';

const DEFAULT_LIMIT = 30;
/** Location saves per account per minute (each one may call the geocoding provider). */
const MAX_LOCATION_SAVES = 5;
const LOCATION_WINDOW_SECONDS = 60;
const NO_AREA: Omit<ReverseGeocodeResult, 'line1'> = { area: '', city: '', pincode: '', state: '' };
const DUPLICATE_KEY_ERROR = 11000;
/** Test mode: how long an asked-for number waits for its code, and wrong codes allowed. */
const TEST_CODE_TTL = 600;
const MAX_TEST_CODE_ATTEMPTS = 5;
const testPhoneKeys = {
  attempts: (accountId: string) => `customer-phone:test-attempts:${accountId}`,
  pending: (accountId: string) => `customer-phone:test-pending:${accountId}`,
};

function phoneUnavailable() {
  return new HttpException(
    {
      code: 'phone_verification_unavailable',
      message: 'Phone verification is not available yet',
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
    },
    HttpStatus.SERVICE_UNAVAILABLE,
  );
}

function unsupportedPhone() {
  return new BadRequestException({
    code: 'unsupported_phone',
    message: 'Only Indian mobile numbers are supported',
    statusCode: HttpStatus.BAD_REQUEST,
  });
}

function phoneInUse() {
  return new HttpException(
    {
      code: 'phone_in_use',
      message: 'This mobile number is already used by another customer account',
      statusCode: HttpStatus.CONFLICT,
    },
    HttpStatus.CONFLICT,
  );
}

function codeError(code: 'invalid_code' | 'code_expired' | 'too_many_attempts', message: string) {
  return new BadRequestException({ code, message, statusCode: HttpStatus.BAD_REQUEST });
}

type ShopSummary = Pick<Shop, 'shopName' | 'addressDetails' | 'settings'> & { _id: Types.ObjectId };

/**
 * What a signed-in customer sees. Read-only on ledger data: a customer can
 * never change an entry or a balance. Every khata is found by the account's
 * phone number, which an SMS code verified (looked up from the access token's
 * account, never taken from the client). No verified phone, no khatas.
 */
@Injectable()
export class CustomerAppService implements OnModuleInit {
  private readonly logger = new Logger(CustomerAppService.name);
  /** CUSTOMER_PHONE_TEST_OTP: a fixed code that confirms any number without an SMS (testing only). */
  private readonly testOtp: string | null;

  constructor(
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(CustomerNotification.name)
    private readonly notificationModel: Model<CustomerNotificationDocument>,
    @InjectModel(DeviceToken.name) private readonly deviceTokenModel: Model<DeviceTokenDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    private readonly firebase: FirebaseService,
    private readonly redisService: RedisService,
    private readonly geocoding: GeocodingService,
    config: ConfigService,
  ) {
    const testOtp = config.get<string>('CUSTOMER_PHONE_TEST_OTP')?.trim();
    this.testOtp = testOtp && /^\d{6}$/.test(testOtp) ? testOtp : null;
  }

  onModuleInit(): void {
    if (masterOtp()) {
      this.logger.warn(
        'MASTER_OTP is set: it is accepted for sign-up, forgot password and mobile numbers. ' +
          'Remove it before real users use the app.',
      );
    }
    if (this.testOtp) {
      this.logger.warn(
        'CUSTOMER_PHONE_TEST_OTP is set: any customer mobile number can be confirmed with the test code, ' +
          'without an SMS. Remove it before real customers use the app.',
      );
    }
  }

  async getProfile(accountId: string): Promise<CustomerProfileDto> {
    return this.toProfile(await this.account(accountId));
  }

  async updateProfile(accountId: string, dto: UpdateCustomerProfileDto): Promise<CustomerProfileDto> {
    const $set: Partial<Pick<CustomerAccount, 'name' | 'language'>> = {};
    if (dto.name !== undefined) $set.name = dto.name === null || dto.name === '' ? null : dto.name;
    if (dto.language !== undefined) $set.language = dto.language;
    const account = await this.accountModel
      .findByIdAndUpdate(accountId, { $set }, { returnDocument: 'after', runValidators: true })
      .exec();
    if (!account) throw new UnauthorizedException('Account no longer exists');
    return this.toProfile(account);
  }

  /**
   * Adds or changes the account's phone number. The app has Firebase send an
   * SMS code to the number and passes the resulting ID token; only a number
   * proved that way is saved, and only if no other customer account has it.
   */
  async verifyPhone(accountId: string, dto: VerifyPhoneDto): Promise<CustomerProfileDto> {
    let phoneNumber: string;
    try {
      ({ phoneNumber } = await this.firebase.verifyPhoneIdToken(dto.idToken));
    } catch (error) {
      if (error instanceof FirebaseNotConfiguredError) throw phoneUnavailable();
      throw new UnauthorizedException('The phone number could not be verified');
    }
    const phone = normalizeIndianMobile(phoneNumber);
    if (!phone) throw unsupportedPhone();
    return this.savePhone(accountId, phone);
  }

  /**
   * Test mode (CUSTOMER_PHONE_TEST_OTP set): the app asks to confirm a number
   * and no SMS is sent; the fixed test code confirms it. Without the setting
   * this is 503 phone_verification_unavailable, as when Firebase is off.
   */
  async startTestPhoneCode(accountId: string, dto: TestPhoneCodeDto): Promise<TestPhoneCodeSentDto> {
    if (!this.testOtp && !masterOtp()) throw phoneUnavailable();
    const phone = normalizeIndianMobile(dto.phone);
    if (!phone) throw unsupportedPhone();
    await this.account(accountId);
    await this.redisService.set(testPhoneKeys.pending(accountId), phone, TEST_CODE_TTL);
    await this.redisService.delete(testPhoneKeys.attempts(accountId));
    return { method: 'test' };
  }

  /** Test mode: confirms the number asked for in startTestPhoneCode with the fixed test code. */
  async confirmTestPhoneCode(accountId: string, dto: TestPhoneConfirmDto): Promise<CustomerProfileDto> {
    if (!this.testOtp && !masterOtp()) throw phoneUnavailable();
    const phone = normalizeIndianMobile(dto.phone);
    if (!phone) throw unsupportedPhone();
    const pending = await this.redisService.get(testPhoneKeys.pending(accountId));
    if (pending !== phone) throw codeError('code_expired', 'This code has expired. Please ask for a new code.');

    const given = Buffer.from(dto.code);
    const expected = this.testOtp ? Buffer.from(this.testOtp) : null;
    const matchesTest = !!expected && given.length === expected.length && timingSafeEqual(given, expected);
    if (!matchesTest && !isMasterOtp(dto.code)) {
      const wrong = await this.redisService.increment(testPhoneKeys.attempts(accountId), TEST_CODE_TTL);
      if (wrong >= MAX_TEST_CODE_ATTEMPTS) {
        await this.redisService.delete(testPhoneKeys.pending(accountId));
        await this.redisService.delete(testPhoneKeys.attempts(accountId));
        throw codeError('too_many_attempts', 'Too many wrong codes. Please ask for a new code.');
      }
      throw codeError('invalid_code', 'That code is not right. Please check it and try again.');
    }
    await this.redisService.delete(testPhoneKeys.pending(accountId));
    await this.redisService.delete(testPhoneKeys.attempts(accountId));
    return this.savePhone(accountId, phone);
  }

  /**
   * One number, one customer account: a number already on another customer
   * account is refused (409 phone_in_use). Shops are separate: a shop owner's
   * own number can also be their customer number.
   */
  private async savePhone(accountId: string, phone: string): Promise<CustomerProfileDto> {
    const account = await this.account(accountId);
    if (account.phone === phone) return this.toProfile(account);

    if (await this.accountModel.exists({ _id: { $ne: account._id }, phone })) throw phoneInUse();

    try {
      const updated = await this.accountModel
        .findByIdAndUpdate(
          account._id,
          { $set: { phone, phoneVerifiedAt: new Date() } },
          { returnDocument: 'after', runValidators: true },
        )
        .orFail(() => new UnauthorizedException('Account no longer exists'))
        .exec();
      return this.toProfile(updated);
    } catch (error) {
      // Another account saved the same number a moment ago.
      if ((error as { code?: number }).code === DUPLICATE_KEY_ERROR) throw phoneInUse();
      throw error;
    }
  }

  /** Removes the phone number: the khatas disappear from the app and pushes stop. */
  async removePhone(accountId: string): Promise<CustomerProfileDto> {
    const account = await this.accountModel
      .findByIdAndUpdate(accountId, { $unset: { phone: 1, phoneVerifiedAt: 1 } }, { returnDocument: 'after' })
      .exec();
    if (!account) throw new UnauthorizedException('Account no longer exists');
    return this.toProfile(account);
  }

  /**
   * Saves the location the customer chose to share (one fix, sent from the
   * app). The area is looked up best effort: when geocoding is off or fails,
   * the coordinates are still saved. Coordinates are never logged.
   */
  async setLocation(accountId: string, dto: SetCustomerLocationDto): Promise<CustomerProfileDto> {
    await this.account(accountId);
    const saves = await this.redisService.increment(`customer-app:location:${accountId}`, LOCATION_WINDOW_SECONDS);
    if (saves > MAX_LOCATION_SAVES) {
      throw new HttpException(
        {
          code: 'too_many_requests',
          message: 'Too many location updates. Try again in a minute.',
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    let place = NO_AREA;
    try {
      const { area, city, state, pincode } = await this.geocoding.reverseGeocode(dto.latitude, dto.longitude);
      place = { area, city, pincode, state };
    } catch {
      // Not configured, no result or provider down: keep the coordinates only.
    }

    const account = await this.accountModel
      .findByIdAndUpdate(
        accountId,
        {
          $set: {
            location: {
              accuracyMeters: dto.accuracyMeters ?? null,
              latitude: dto.latitude,
              longitude: dto.longitude,
              updatedAt: new Date(),
              ...place,
            },
          },
        },
        { returnDocument: 'after', runValidators: true },
      )
      .exec();
    if (!account) throw new UnauthorizedException('Account not found');
    return this.toProfile(account);
  }

  async removeLocation(accountId: string): Promise<CustomerProfileDto> {
    const account = await this.accountModel
      .findByIdAndUpdate(accountId, { $unset: { location: 1 } }, { returnDocument: 'after' })
      .exec();
    if (!account) throw new UnauthorizedException('Account not found');
    return this.toProfile(account);
  }

  async listKhatas(accountId: string): Promise<KhataListDto> {
    const account = await this.account(accountId);
    if (!account.phone) {
      return { credit: creditOf(account, 0), items: [], needsPhone: true, totalAdvance: 0, totalDue: 0 };
    }
    const customers = await this.customerModel
      .find({ phone: account.phone, isArchived: false })
      .select('shopId name balance lastEntryAt createdAt')
      .lean()
      .exec();
    const shops = await this.shops(customers.map((customer) => customer.shopId));

    const items = customers
      .flatMap((customer) => {
        const shop = shops.get(customer.shopId.toString());
        return shop ? [this.toKhata(customer, shop)] : [];
      })
      .sort((a, b) => (b.lastEntryAt?.getTime() ?? 0) - (a.lastEntryAt?.getTime() ?? 0));

    return {
      credit: creditOf(account, await creditUsed(this.customerModel, account.phone)),
      items,
      needsPhone: false,
      totalAdvance: items.reduce((sum, item) => sum + (item.balance < 0 ? -item.balance : 0), 0),
      totalDue: items.reduce((sum, item) => sum + (item.balance > 0 ? item.balance : 0), 0),
    };
  }

  async listEntries(accountId: string, khataId: string, query: CursorQueryDto): Promise<KhataEntriesDto> {
    const account = await this.account(accountId);
    if (!account.phone || !isValidObjectId(khataId)) throw new NotFoundException('Khata not found');
    // Only a khata saved under this account's own phone number.
    const customer = await this.customerModel
      .findOne({ _id: khataId, isArchived: false, phone: account.phone })
      .select('shopId name balance lastEntryAt')
      .lean()
      .exec();
    const shop = customer ? (await this.shops([customer.shopId])).get(customer.shopId.toString()) : undefined;
    if (!customer || !shop) throw new NotFoundException('Khata not found');

    const limit = query.limit ?? DEFAULT_LIMIT;
    const filter: QueryFilter<TransactionDocument> = { customerId: customer._id, shopId: customer.shopId };
    if (query.cursor) {
      const { createdAt, id } = decodeCursor(query.cursor);
      filter.$or = [{ createdAt: { $lt: createdAt } }, { _id: { $lt: id }, createdAt }];
    }
    const docs = await this.transactionModel
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .select('type amount note balanceAfter createdAt ref')
      .lean()
      .exec();
    const page = docs.slice(0, limit);
    const last = page[page.length - 1];
    // Notes are shown only when the shop shares them with customers.
    const showNotes = settingsOf(shop).includeNote;

    return {
      items: page.map((entry) => ({
        amount: entry.amount,
        balanceAfter: entry.balanceAfter,
        createdAt: entry.createdAt,
        id: entry._id.toString(),
        note: showNotes ? (entry.note ?? null) : null,
        ref: entry.ref ?? null,
        type: entry.type,
      })),
      khata: this.toKhata(customer, shop),
      nextCursor: docs.length > limit && last ? encodeCursor(last) : null,
    };
  }

  /** Saves this phone's push token for the account; a token belongs to one account at a time. */
  async registerDevice(accountId: string, dto: RegisterDeviceDto): Promise<void> {
    await this.account(accountId);
    await this.deviceTokenModel
      .updateOne(
        { token: dto.token },
        { $set: { accountId: new Types.ObjectId(accountId), platform: dto.platform } },
        { upsert: true },
      )
      .exec();
  }

  async unregisterDevice(accountId: string, token: string): Promise<void> {
    await this.deviceTokenModel.deleteOne({ accountId: new Types.ObjectId(accountId), token }).exec();
  }

  async listNotifications(accountId: string, query: CursorQueryDto): Promise<CustomerNotificationListDto> {
    const account = new Types.ObjectId(accountId);
    const limit = query.limit ?? DEFAULT_LIMIT;
    const filter: QueryFilter<CustomerNotificationDocument> = { accountId: account };
    if (query.cursor) {
      const { createdAt, id } = decodeCursor(query.cursor);
      filter.$or = [{ createdAt: { $lt: createdAt } }, { _id: { $lt: id }, createdAt }];
    }
    const [docs, unreadCount] = await Promise.all([
      this.notificationModel
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1)
        .lean()
        .exec(),
      this.notificationModel.countDocuments({ accountId: account, readAt: null }).exec(),
    ]);
    const page = docs.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((doc) => this.toNotification(doc)),
      nextCursor: docs.length > limit && last ? encodeCursor(last) : null,
      unreadCount,
    };
  }

  async markRead(accountId: string, dto: MarkNotificationsReadDto): Promise<UnreadCountDto> {
    const account = new Types.ObjectId(accountId);
    const filter: QueryFilter<CustomerNotificationDocument> = { accountId: account, readAt: null };
    if (dto.ids) filter._id = { $in: dto.ids.map((id) => new Types.ObjectId(id)) };
    await this.notificationModel.updateMany(filter, { $set: { readAt: new Date() } }).exec();
    return { unreadCount: await this.notificationModel.countDocuments({ accountId: account, readAt: null }).exec() };
  }

  private async account(accountId: string): Promise<CustomerAccountDocument> {
    const account = await this.accountModel.findById(accountId).exec();
    if (!account) throw new UnauthorizedException('Account no longer exists');
    return account;
  }

  private async shops(ids: Types.ObjectId[]): Promise<Map<string, ShopSummary>> {
    if (ids.length === 0) return new Map();
    const shops = await this.shopModel
      .find({ _id: { $in: ids } })
      .select('shopName addressDetails.city settings')
      .lean<ShopSummary[]>()
      .exec();
    return new Map(shops.map((shop) => [shop._id.toString(), shop]));
  }

  private toKhata(
    customer: Pick<Customer, 'shopId' | 'name' | 'balance' | 'lastEntryAt'> & { _id: Types.ObjectId },
    shop: ShopSummary,
  ): KhataDto {
    return {
      balance: customer.balance,
      id: customer._id.toString(),
      lastEntryAt: customer.lastEntryAt ?? null,
      nameAtShop: customer.name,
      shopCity: shop.addressDetails?.city ?? null,
      shopId: shop._id.toString(),
      shopName: shop.shopName,
    };
  }

  private toProfile(account: CustomerAccountDocument): CustomerProfileDto {
    return {
      email: account.email,
      id: account.id as string,
      language: account.language,
      location: account.location
        ? {
            accuracyMeters: account.location.accuracyMeters ?? null,
            area: account.location.area,
            city: account.location.city,
            latitude: account.location.latitude,
            longitude: account.location.longitude,
            pincode: account.location.pincode,
            state: account.location.state,
            updatedAt: account.location.updatedAt.toISOString(),
          }
        : null,
      name: account.name ?? null,
      phone: account.phone ?? null,
    };
  }

  private toNotification(doc: CustomerNotification & { _id: Types.ObjectId }): CustomerNotificationDto {
    return {
      amount: doc.amount,
      balanceAfter: doc.balanceAfter,
      body: doc.body,
      createdAt: doc.createdAt,
      id: doc._id.toString(),
      khataId: doc.khataId.toString(),
      read: doc.readAt !== null && doc.readAt !== undefined,
      shopId: doc.shopId.toString(),
      shopName: doc.shopName,
      title: doc.title,
      type: doc.type,
    };
  }
}
