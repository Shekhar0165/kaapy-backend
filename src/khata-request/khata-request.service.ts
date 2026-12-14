import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomBytes } from 'node:crypto';
import { isValidObjectId, Model, Types } from 'mongoose';
import { CustomerAccount, CustomerAccountDocument } from '../customer-app/schemas/customer-account.schema.js';
import { DeviceToken, DeviceTokenDocument } from '../customer-app/schemas/device-token.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { FirebaseService } from '../firebase/firebase.service.js';
import { istPeriodStart } from '../reports/ist-period.js';
import { Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import {
  AcceptedKhataRequestDto,
  AcceptKhataRequestDto,
  CustomerKhataRequestDto,
  KhataRequestOutcomeDto,
  QR_CODE_PATTERN,
  ShopKhataRequestDto,
  ShopKhataRequestListDto,
  ShopQrDto,
} from './dto/khata-request.dto.js';
import {
  KhataRequest,
  KhataRequestDocument,
  type KhataRequestSource,
  type KhataRequestStatus,
} from './schemas/khata-request.schema.js';

/** Khata requests one customer may send per India calendar day (all shops together). */
export const MAX_REQUESTS_PER_DAY = 3;
const DUPLICATE_KEY_ERROR = 11000;
const QR_PREFIX = 'kaapy://shop/';
const MAX_DEVICES_PER_ACCOUNT = 10;

function codedError(status: HttpStatus, code: string, message: string, extra: Record<string, unknown> = {}) {
  return new HttpException({ code, message, statusCode: status, ...extra }, status);
}

/** Next 00:00 IST, when the daily limit resets. */
function nextIstMidnight(now = new Date()): Date {
  const start = istPeriodStart('today', now) ?? now;
  return new Date(start.getTime() + 24 * 60 * 60 * 1000);
}

/** The code from a scanned QR text: "kaapy://shop/<code>" or the bare code. */
export function qrCodeFrom(text: string): string | null {
  const trimmed = text.trim();
  const code = trimmed.startsWith(QR_PREFIX) ? trimmed.slice(QR_PREFIX.length) : trimmed;
  return QR_CODE_PATTERN.test(code) ? code : null;
}

/**
 * Khatas start only on the customer's request: they scan the shop's QR code
 * (or ask from the shop's page in the app), and the khata opens when the shop
 * accepts. Three requests a day per customer; one open request per shop.
 */
@Injectable()
export class KhataRequestService {
  private readonly logger = new Logger(KhataRequestService.name);

  constructor(
    @InjectModel(KhataRequest.name) private readonly requestModel: Model<KhataRequestDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(DeviceToken.name) private readonly deviceTokenModel: Model<DeviceTokenDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    private readonly firebase: FirebaseService,
  ) {}

  // ---- Shop QR --------------------------------------------------------------

  /** The shop's QR code, made on first use. The same code every time after that. */
  async getShopQr(shopId: string): Promise<ShopQrDto> {
    const shop = await this.shopModel.findById(shopId).select('qrCode').lean().exec();
    if (!shop) throw new UnauthorizedException('Shop not found');
    let code = shop.qrCode;
    for (let attempt = 0; !code && attempt < 5; attempt++) {
      const candidate = randomBytes(12).toString('base64url');
      try {
        // Only set it if no other request set one meanwhile.
        const updated = await this.shopModel
          .findOneAndUpdate(
            { _id: shop._id, qrCode: { $exists: false } },
            { $set: { qrCode: candidate } },
            { returnDocument: 'after' },
          )
          .select('qrCode')
          .lean()
          .exec();
        code = updated?.qrCode ?? (await this.shopModel.findById(shop._id).select('qrCode').lean().exec())?.qrCode;
      } catch (error) {
        // Another shop has this code (1 in 2^96): try a new one.
        if ((error as { code?: number }).code !== DUPLICATE_KEY_ERROR) throw error;
      }
    }
    if (!code) throw new Error('Could not create a QR code');
    return { code, value: `${QR_PREFIX}${code}` };
  }

  // ---- Customer side ----------------------------------------------------------

  /** A scanned shop QR: sends the request (or reports the open request / existing khata). */
  async requestByQr(accountId: string, qr: string): Promise<KhataRequestOutcomeDto> {
    const code = qrCodeFrom(qr);
    const shop = code ? await this.shopModel.findOne({ isGmailVerify: { $eq: true }, qrCode: code }).select('_id').lean().exec() : null;
    if (!shop) throw codedError(HttpStatus.NOT_FOUND, 'unknown_qr', 'This is not a Kaapy shop QR code');
    return this.request(accountId, shop._id.toString(), 'qr');
  }

  async request(accountId: string, shopId: string, source: KhataRequestSource): Promise<KhataRequestOutcomeDto> {
    const account = await this.account(accountId);
    const shop = await this.listedShop(shopId);
    if (!account.phone) {
      throw codedError(HttpStatus.BAD_REQUEST, 'phone_required', 'Add and confirm your mobile number first');
    }
    const base = { shopId: shop._id.toString(), shopName: shop.shopName };

    const khata = await this.customerModel
      .findOne({ isArchived: false, phone: account.phone, shopId: shop._id })
      .select('_id')
      .lean()
      .exec();
    if (khata) {
      return {
        ...base,
        khataId: khata._id.toString(),
        outcome: 'khata_exists',
        request: null,
        requestsLeftToday: await this.requestsLeftToday(account._id),
      };
    }

    const open = await this.requestModel.findOne({ accountId: account._id, shopId: shop._id, status: 'pending' }).exec();
    if (open) {
      return {
        ...base,
        khataId: null,
        outcome: 'already_requested',
        request: this.toCustomerRequest(open),
        requestsLeftToday: await this.requestsLeftToday(account._id),
      };
    }

    const left = await this.requestsLeftToday(account._id);
    if (left <= 0) {
      throw codedError(
        HttpStatus.TOO_MANY_REQUESTS,
        'request_limit',
        `You can send ${MAX_REQUESTS_PER_DAY} khata requests a day. Please try again tomorrow.`,
        { limit: MAX_REQUESTS_PER_DAY, retryAt: nextIstMidnight().toISOString() },
      );
    }

    let created: KhataRequestDocument;
    try {
      created = await this.requestModel.create({
        accountId: account._id,
        name: account.name ?? null,
        phone: account.phone,
        shopId: shop._id,
        source,
      });
    } catch (error) {
      if ((error as { code?: number }).code !== DUPLICATE_KEY_ERROR) throw error;
      // A parallel tap or scan just created it.
      const raced = await this.requestModel.findOne({ accountId: account._id, shopId: shop._id, status: 'pending' }).exec();
      if (!raced) throw error;
      return {
        ...base,
        khataId: null,
        outcome: 'already_requested',
        request: this.toCustomerRequest(raced),
        requestsLeftToday: await this.requestsLeftToday(account._id),
      };
    }
    return {
      ...base,
      khataId: null,
      outcome: 'requested',
      request: this.toCustomerRequest(created),
      requestsLeftToday: left - 1,
    };
  }

  /** The customer's latest request to this shop (for the shop page), and how many they have left today. */
  async statusFor(
    accountId: Types.ObjectId,
    shopId: Types.ObjectId,
  ): Promise<{ request: CustomerKhataRequestDto | null; requestsLeftToday: number }> {
    const [latest, requestsLeftToday] = await Promise.all([
      this.requestModel.findOne({ accountId, shopId }).sort({ createdAt: -1, _id: -1 }).exec(),
      this.requestsLeftToday(accountId),
    ]);
    return { request: latest ? this.toCustomerRequest(latest) : null, requestsLeftToday };
  }

  async requestsLeftToday(accountId: Types.ObjectId): Promise<number> {
    const since = istPeriodStart('today') ?? new Date(0);
    const sent = await this.requestModel.countDocuments({ accountId, createdAt: { $gte: since } }).exec();
    return Math.max(0, MAX_REQUESTS_PER_DAY - sent);
  }

  // ---- Shop side --------------------------------------------------------------

  async listForShop(shopId: string, status: KhataRequestStatus = 'pending'): Promise<ShopKhataRequestListDto> {
    const shop = new Types.ObjectId(shopId);
    const [requests, pendingCount] = await Promise.all([
      this.requestModel.find({ shopId: shop, status }).sort({ createdAt: -1, _id: -1 }).limit(100).exec(),
      this.requestModel.countDocuments({ shopId: shop, status: 'pending' }).exec(),
    ]);
    return { items: requests.map((request) => this.toShopRequest(request)), pendingCount };
  }

  async accept(shopId: string, requestId: string, dto: AcceptKhataRequestDto): Promise<AcceptedKhataRequestDto> {
    const request = await this.ownRequest(shopId, requestId);
    if (request.status !== 'pending') {
      throw codedError(HttpStatus.CONFLICT, 'request_closed', 'This request was already answered');
    }
    const name = dto.name ?? request.name ?? undefined;
    if (!name || name.trim().length < 2) {
      throw codedError(HttpStatus.BAD_REQUEST, 'name_required', "Enter a name for this customer's khata");
    }

    const khata = await this.openKhata(request.shopId, request.phone, name.trim());
    const updated = await this.requestModel
      .findOneAndUpdate(
        { _id: request._id, status: 'pending' },
        { $set: { decidedAt: new Date(), khataId: khata._id, status: 'accepted' } },
        { returnDocument: 'after' },
      )
      .exec();
    if (!updated) throw codedError(HttpStatus.CONFLICT, 'request_closed', 'This request was already answered');

    await this.tellCustomer(updated, khata._id).catch((error: unknown) => {
      // The khata is open either way; the customer sees it next time they look.
      this.logger.warn(`Khata request push failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    });
    return { customerId: khata._id.toString(), request: this.toShopRequest(updated) };
  }

  async decline(shopId: string, requestId: string): Promise<ShopKhataRequestDto> {
    const request = await this.ownRequest(shopId, requestId);
    const updated = await this.requestModel
      .findOneAndUpdate(
        { _id: request._id, status: 'pending' },
        { $set: { decidedAt: new Date(), status: 'declined' } },
        { returnDocument: 'after' },
      )
      .exec();
    if (!updated) throw codedError(HttpStatus.CONFLICT, 'request_closed', 'This request was already answered');
    return this.toShopRequest(updated);
  }

  // ---- Helpers ------------------------------------------------------------------

  /** Opens the khata: a new customer record, or the deleted one for this number brought back. */
  private async openKhata(shopId: Types.ObjectId, phone: string, name: string): Promise<CustomerDocument> {
    const existing = await this.customerModel.findOne({ phone, shopId }).exec();
    if (existing) {
      if (existing.isArchived) {
        // Deleted customers always have a zero balance; bring them back under the new name.
        existing.isArchived = false;
        existing.name = name;
        await existing.save();
      }
      return existing;
    }
    try {
      return await this.customerModel.create({ name, phone, shopId });
    } catch (error) {
      if ((error as { code?: number }).code !== DUPLICATE_KEY_ERROR) throw error;
      const raced = await this.customerModel.findOne({ phone, shopId }).exec();
      if (!raced) throw error;
      return raced;
    }
  }

  /** Push to the customer's phones: their khata at this shop is open. */
  private async tellCustomer(request: KhataRequestDocument, khataId: Types.ObjectId): Promise<void> {
    if (!this.firebase.isConfigured) return;
    const devices = await this.deviceTokenModel
      .find({ accountId: request.accountId })
      .sort({ updatedAt: -1 })
      .limit(MAX_DEVICES_PER_ACCOUNT)
      .select('token')
      .lean()
      .exec();
    if (devices.length === 0) return;
    const shop = await this.shopModel.findById(request.shopId).select('shopName').lean().exec();
    const shopName = shop?.shopName ?? 'Your shop';
    const result = await this.firebase.sendToTokens(
      devices.map((device) => device.token),
      {
        body: `${shopName} accepted your request. Your khata there is open now.`,
        data: { khataId: khataId.toString(), kind: 'khata_opened', shopId: request.shopId.toString() },
        title: `${shopName}: khata opened`,
      },
    );
    if (result.invalidTokens.length > 0) {
      await this.deviceTokenModel.deleteMany({ token: { $in: result.invalidTokens } }).exec();
    }
  }

  private async ownRequest(shopId: string, requestId: string): Promise<KhataRequestDocument> {
    if (!isValidObjectId(requestId)) throw new NotFoundException('Request not found');
    const request = await this.requestModel
      .findOne({ _id: new Types.ObjectId(requestId), shopId: new Types.ObjectId(shopId) })
      .exec();
    if (!request) throw new NotFoundException('Request not found');
    return request;
  }

  private async listedShop(shopId: string): Promise<{ _id: Types.ObjectId; shopName: string }> {
    if (!isValidObjectId(shopId)) throw new NotFoundException('Shop not found');
    const shop = await this.shopModel
      .findOne({ _id: new Types.ObjectId(shopId), isGmailVerify: { $eq: true } })
      .select('shopName')
      .lean()
      .exec();
    if (!shop) throw new NotFoundException('Shop not found');
    return shop;
  }

  private async account(accountId: string): Promise<CustomerAccountDocument> {
    const account = await this.accountModel.findById(accountId).exec();
    if (!account) throw new UnauthorizedException('Account not found');
    return account;
  }

  private toCustomerRequest(request: KhataRequestDocument): CustomerKhataRequestDto {
    return {
      createdAt: request.createdAt,
      decidedAt: request.decidedAt ?? null,
      id: request.id as string,
      shopId: request.shopId.toString(),
      source: request.source,
      status: request.status,
    };
  }

  private toShopRequest(request: KhataRequestDocument): ShopKhataRequestDto {
    return {
      createdAt: request.createdAt,
      id: request.id as string,
      khataId: request.khataId?.toString() ?? null,
      name: request.name ?? null,
      phone: request.phone,
      source: request.source,
      status: request.status,
    };
  }
}
