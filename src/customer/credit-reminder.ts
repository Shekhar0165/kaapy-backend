import { Controller, HttpCode, HttpStatus, Injectable, NotFoundException, Param, Post, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { isValidObjectId, Model, Types } from 'mongoose';

import { creditStatusOf } from '../credit/credit.js';
import { CustomerAccount, type CustomerAccountDocument } from '../customer-app/schemas/customer-account.schema.js';
import { DeviceToken, type DeviceTokenDocument } from '../customer-app/schemas/device-token.schema.js';
import { FirebaseService } from '../firebase/firebase.service.js';
import { codedError } from '../payments/errors.js';
import { RedisService } from '../redis/redis.service.js';
import { CurrentShopId } from '../shop/current-shop.decorator.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { Shop, type ShopDocument } from '../shop/schemas/shop.schema.js';
import { creditReminderMessage } from './credit-reminder-message.js';
import { Customer, type CustomerDocument } from './schemas/customer.schema.js';

/** One reminder per khata a day: a customer is never spammed by a shop. */
export const REMINDER_INTERVAL_SECONDS = 24 * 60 * 60;
const MAX_DEVICES_PER_ACCOUNT = 10;

/**
 * A shop asks a customer, by push, to turn on Kaapy credit so it can give
 * them udhaar. Only for a customer of this shop who uses the Kaapy app and
 * hasn't turned credit on; at most once a day per khata.
 */
@Injectable()
export class CreditReminderService {
  constructor(
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(DeviceToken.name) private readonly deviceTokenModel: Model<DeviceTokenDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    private readonly firebase: FirebaseService,
    private readonly redis: RedisService,
  ) {}

  async remind(shopId: string, customerId: string): Promise<{ sent: true }> {
    if (!isValidObjectId(customerId)) throw new NotFoundException('Customer not found');
    const khata = await this.customerModel
      .findOne({ _id: customerId, isArchived: false, shopId: new Types.ObjectId(shopId) })
      .select('phone')
      .lean()
      .exec();
    if (!khata) throw new NotFoundException('Customer not found');

    const account = await this.accountModel
      .findOne({ phone: khata.phone })
      .select('_id language creditTermsAcceptedAt creditBlockedAt suspendedAt')
      .lean()
      .exec();
    if (!account) {
      throw codedError(HttpStatus.CONFLICT, 'customer_no_app', "This customer doesn't use the Kaapy app.");
    }
    if (creditStatusOf(account) !== 'off') {
      throw codedError(HttpStatus.CONFLICT, 'credit_already_on', 'This customer has already turned on Kaapy credit.');
    }

    const devices = this.firebase.isConfigured
      ? await this.deviceTokenModel
          .find({ accountId: account._id })
          .sort({ updatedAt: -1 })
          .limit(MAX_DEVICES_PER_ACCOUNT)
          .select('token')
          .lean()
          .exec()
      : [];
    if (devices.length === 0) throw unreachable();

    const key = `credit-reminder:${shopId}:${customerId}`;
    if (!(await this.redis.setIfAbsent(key, '1', REMINDER_INTERVAL_SECONDS))) {
      const retryAfterSeconds = Math.max(1, await this.redis.ttl(key));
      throw codedError(HttpStatus.TOO_MANY_REQUESTS, 'reminder_too_soon', 'You already reminded this customer today.', {
        retryAfterSeconds,
      });
    }

    try {
      const shop = await this.shopModel.findById(shopId).select('shopName').lean().exec();
      const message = creditReminderMessage(shop?.shopName ?? 'Your shop', account.language);
      const result = await this.firebase.sendToTokens(
        devices.map((device) => device.token),
        { ...message, data: { kind: 'credit_reminder', shopId } },
      );
      if (result.invalidTokens.length > 0) {
        await this.deviceTokenModel.deleteMany({ token: { $in: result.invalidTokens } }).exec();
      }
      if (result.successCount === 0) throw unreachable();
    } catch (error) {
      // Nothing reached them: the shop can try again later.
      await this.redis.delete(key);
      throw error;
    }
    return { sent: true };
  }
}

function unreachable() {
  return codedError(HttpStatus.CONFLICT, 'customer_unreachable', "This customer can't get notifications right now.");
}

@ApiTags('customers')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller('customers')
export class CreditReminderController {
  constructor(private readonly reminders: CreditReminderService) {}

  @Post(':id/credit-reminder')
  @HttpCode(200)
  @ApiOperation({ summary: 'Ask the customer, by push, to turn on Kaapy credit (once a day per khata)' })
  @ApiOkResponse({ description: '{ sent: true }' })
  @ApiNotFoundResponse({ description: 'No such customer in this shop' })
  @ApiConflictResponse({ description: 'customer_no_app, credit_already_on or customer_unreachable' })
  @ApiTooManyRequestsResponse({ description: 'reminder_too_soon, with retryAfterSeconds' })
  remind(@CurrentShopId() shopId: string, @Param('id') id: string): Promise<{ sent: true }> {
    return this.reminders.remind(shopId, id);
  }
}
