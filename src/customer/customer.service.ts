import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  CustomerAccount,
  CustomerAccountDocument,
} from '../customer-app/schemas/customer-account.schema.js';
import { isValidObjectId, Model, Types, type QueryFilter } from 'mongoose';
import {
  CustomerListResponseDto,
  CustomerResponseDto,
  CustomerSummaryDto,
  ListCustomersQueryDto,
  UpdateCustomerDto,
} from './dto/customer.dto.js';
import { ensureDueWithinBalance, receivedFromKaapyOf, SHOP_DUE, shopDueOf, summarizeCustomerBalances } from './customer-summary.js';
import { creditOf, creditUsed } from '../credit/credit.js';
import { Customer, CustomerDocument } from './schemas/customer.schema.js';

const DEFAULT_LIMIT = 30;

/** Escapes user input for use inside a RegExp. */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** ₹4,650 from 465000 paise (Indian grouping), for error messages. */
function formatRupees(paise: number): string {
  return `₹${(Math.abs(paise) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

@Injectable()
export class CustomerService {
  constructor(
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
  ) {}

  async list(shopId: string, query: ListCustomersQueryDto): Promise<CustomerListResponseDto> {
    await ensureDueWithinBalance(this.customerModel, new Types.ObjectId(shopId));
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_LIMIT;
    const base = this.activeFilter(shopId);
    const filter: QueryFilter<CustomerDocument> = { ...base };

    // Due as the shop sees it: Kaapy-paid udhaar it already withdrew counts as received.
    if (query.filter === 'due') filter.$expr = { $gt: [SHOP_DUE, 0] };
    if (query.filter === 'settled') filter.$expr = { $lte: [SHOP_DUE, 0] };

    if (query.search) {
      const or: QueryFilter<CustomerDocument>[] = [
        { name: { $regex: escapeRegex(query.search), $options: 'i' } },
      ];
      const digits = query.search.replace(/\D/g, '');
      if (digits.length > 0) {
        // Digits only, so no escaping is needed.
        or.push({ phone: { $regex: digits } });
      }
      filter.$or = or;
    }

    const [docs, total, summary] = await Promise.all([
      this.customerModel
        .find(filter)
        // Customers with no entries (lastEntryAt null) sort after active ones.
        .sort({ lastEntryAt: -1, createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .exec(),
      this.customerModel.countDocuments(filter).exec(),
      this.summary(shopId),
    ]);

    const withApp = await this.phonesWithApp(docs.map((doc) => doc.phone));
    return { items: docs.map((doc) => this.toResponse(doc, withApp)), total, page, limit, summary };
  }

  async get(shopId: string, id: string): Promise<CustomerResponseDto> {
    if (isValidObjectId(shopId)) await ensureDueWithinBalance(this.customerModel, new Types.ObjectId(shopId));
    return this.respond(await this.findOwn(shopId, id));
  }

  async update(shopId: string, id: string, dto: UpdateCustomerDto): Promise<CustomerResponseDto> {
    if (dto.name === undefined && dto.email === undefined) {
      throw new BadRequestException('Send a name and/or an email to update');
    }
    const customer = await this.findOwn(shopId, id);
    if (dto.name !== undefined) customer.name = dto.name;
    if (dto.email !== undefined) customer.email = dto.email;
    await customer.save();
    return this.respond(customer);
  }

  async archive(shopId: string, id: string): Promise<void> {
    const customer = await this.findOwn(shopId, id);
    if (customer.balance !== 0) {
      throw new ConflictException({
        statusCode: 409,
        code: 'BALANCE_NOT_ZERO',
        message: `Settle the balance of ${formatRupees(customer.balance)} before deleting this customer`,
        balance: customer.balance,
      });
    }
    customer.isArchived = true;
    await customer.save();
  }

  /** Totals over every active customer of the shop, ignoring search, filter and paging. */
  private async summary(shopId: string): Promise<CustomerSummaryDto> {
    const { totalDue, customersWithDue, totalCustomers } = await summarizeCustomerBalances(
      this.customerModel,
      this.shopObjectId(shopId),
    );
    return { totalDue, customersWithDue, totalCustomers };
  }

  /**
   * Loads one active customer that belongs to this shop. Another shop's
   * customer, an archived one and a malformed id all look the same: 404.
   */
  private async findOwn(shopId: string, id: string): Promise<CustomerDocument> {
    if (!isValidObjectId(id)) throw new NotFoundException('Customer not found');
    const customer = await this.customerModel
      .findOne({ _id: new Types.ObjectId(id), ...this.activeFilter(shopId) })
      .exec();
    if (!customer) throw new NotFoundException('Customer not found');
    return customer;
  }

  /** Every customer query starts here, so it is always scoped to the caller's shop. */
  private activeFilter(shopId: string): QueryFilter<CustomerDocument> {
    return { shopId: this.shopObjectId(shopId), isArchived: false };
  }

  private shopObjectId(shopId: string): Types.ObjectId {
    return new Types.ObjectId(shopId);
  }

  /** Which of these phone numbers belong to customers signed in to the Kaapy app. */
  private async phonesWithApp(phones: string[]): Promise<Set<string>> {
    if (phones.length === 0) return new Set();
    const accounts = await this.accountModel.find({ phone: { $in: phones } }).select('phone').lean().exec();
    return new Set(accounts.flatMap((account) => (account.phone ? [account.phone] : [])));
  }

  /** One customer, with their Kaapy credit (null without a customer account). */
  private async respond(doc: CustomerDocument): Promise<CustomerResponseDto> {
    const account = await this.accountModel
      .findOne({ phone: doc.phone })
      .select('phone creditLimit creditTermsAcceptedAt creditBlockedAt suspendedAt walletBalance')
      .lean()
      .exec();
    const response = this.toResponse(doc, new Set(account ? [doc.phone] : []));
    if (!account) return { ...response, credit: null };
    const { available, status } = creditOf(account, await creditUsed(this.customerModel, doc.phone));
    // A shop sees only what the customer can spend: not their limit, wallet, or what they owe elsewhere
    // (a block after a cash-out says they owe Kaapy, so it reads as "on" with what is left).
    return { ...response, credit: { available, status: status === 'off' ? 'off' : 'on' } };
  }

  private toResponse(doc: CustomerDocument, withApp: Set<string>): CustomerResponseDto {
    return {
      hasApp: withApp.has(doc.phone),
      id: doc.id,
      name: doc.name,
      phone: doc.phone,
      email: doc.email ?? null,
      balance: doc.balance,
      shopDue: shopDueOf(doc),
      receivedFromKaapy: receivedFromKaapyOf(doc),
      lastEntryAt: doc.lastEntryAt ?? null,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }
}
