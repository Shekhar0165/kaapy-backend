import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, Types, type QueryFilter } from 'mongoose';
import { escapeRegex } from '../customer/customer.service.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { KhataRequestService } from '../khata-request/khata-request.service.js';
import { Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import {
  CustomerShopDetailDto,
  CustomerShopDto,
  CustomerShopListDto,
  ListCustomerShopsQueryDto,
} from './dto/customer-app.dto.js';
import { CustomerAccount, CustomerAccountDocument } from './schemas/customer-account.schema.js';

const DEFAULT_LIMIT = 30;
const EARTH_RADIUS_M = 6_371_008.8;
/** Case-insensitive, accent-sensitive name order, the same for every page. */
const NAME_COLLATION = { locale: 'en', strength: 2 } as const;

type Point = { latitude: number; longitude: number };
type ListedShop = {
  _id: Types.ObjectId;
  shopName: string;
  addressDetails?: {
    line1?: string;
    line2?: string;
    city?: string;
    state?: string;
    pincode?: string;
    location?: { coordinates: [number, number] };
  };
  distanceMeters?: number;
};

const SHOP_FIELDS = { addressDetails: 1, shopName: 1 } as const;

/** Great-circle distance in metres. */
export function distanceMeters(a: Point, b: Point): number {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Every Kaapy shop for a signed-in customer: nearest first when the customer
 * has shared a location, by name otherwise; searchable by shop name. Only a
 * shop's public face is returned (name and address), never its owner, email or
 * phone. Shops without a map point come after the located ones.
 */
@Injectable()
export class CustomerShopsService {
  constructor(
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    private readonly requests: KhataRequestService,
  ) {}

  async list(accountId: string, query: ListCustomerShopsQueryDto): Promise<CustomerShopListDto> {
    const account = await this.account(accountId);
    const limit = query.limit ?? DEFAULT_LIMIT;
    const page = query.page ?? 1;
    const skip = (page - 1) * limit;
    const filter = this.listedFilter(query.search);
    const here = account.location
      ? { latitude: account.location.latitude, longitude: account.location.longitude }
      : null;

    let shops: ListedShop[];
    let total: number;
    if (here) {
      ({ shops, total } = await this.nearestFirst(filter, here, skip, limit));
    } else {
      [shops, total] = await Promise.all([
        this.byName(filter, skip, limit),
        this.shopModel.countDocuments(filter).exec(),
      ]);
    }

    const khatas = await this.khatasAt(account.phone, shops.map((shop) => shop._id));
    return {
      hasMore: skip + shops.length < total,
      items: shops.map((shop) => this.toItem(shop, here, khatas.get(shop._id.toString()) ?? null)),
      page,
      sortedBy: here ? 'distance' : 'name',
      total,
    };
  }

  async get(accountId: string, shopId: string): Promise<CustomerShopDetailDto> {
    const account = await this.account(accountId);
    if (!isValidObjectId(shopId)) throw new NotFoundException('Shop not found');
    const shop = await this.shopModel
      .findOne({ _id: new Types.ObjectId(shopId), ...this.listedFilter() })
      .select(SHOP_FIELDS)
      .lean<ListedShop>()
      .exec();
    if (!shop) throw new NotFoundException('Shop not found');

    const here = account.location
      ? { latitude: account.location.latitude, longitude: account.location.longitude }
      : null;
    const khata = account.phone
      ? await this.customerModel
          .findOne({ isArchived: false, phone: account.phone, shopId: shop._id })
          .select('balance lastEntryAt')
          .lean()
          .exec()
      : null;
    const item = this.toItem(shop, here, khata ? { balance: khata.balance, id: khata._id.toString() } : null);
    const address = shop.addressDetails;
    const { request, requestsLeftToday } = await this.requests.statusFor(account._id, shop._id);
    return {
      ...item,
      address: address?.line1
        ? {
            city: address.city ?? '',
            line1: address.line1,
            line2: address.line2 || null,
            pincode: address.pincode ?? '',
            state: address.state ?? '',
          }
        : null,
      khata: khata ? { balance: khata.balance, id: khata._id.toString(), lastEntryAt: khata.lastEntryAt ?? null } : null,
      request,
      requestsLeftToday,
    };
  }

  /** Shops a customer can see: confirmed accounts (Google or verified email). */
  private listedFilter(search?: string): QueryFilter<ShopDocument> {
    // A read filter ($eq), not a write: only verify-gmail and Google sign-in confirm shops.
    const filter: QueryFilter<ShopDocument> = { isGmailVerify: { $eq: true } };
    const term = search?.normalize('NFC').trim();
    if (term) filter.shopName = { $options: 'i', $regex: escapeRegex(term) };
    return filter;
  }

  /** Located shops by distance, then the rest by name, as one paged list. */
  private async nearestFirst(
    filter: QueryFilter<ShopDocument>,
    here: Point,
    skip: number,
    limit: number,
  ): Promise<{ shops: ListedShop[]; total: number }> {
    const located = { ...filter, 'addressDetails.location': { $exists: true } };
    const unlocated = { ...filter, 'addressDetails.location': { $exists: false } };
    const [locatedCount, unlocatedCount] = await Promise.all([
      this.shopModel.countDocuments(located).exec(),
      this.shopModel.countDocuments(unlocated).exec(),
    ]);

    const shops: ListedShop[] = [];
    if (skip < locatedCount) {
      shops.push(
        ...(await this.shopModel
          .aggregate<ListedShop>([
            {
              $geoNear: {
                distanceField: 'distanceMeters',
                key: 'addressDetails.location',
                near: { coordinates: [here.longitude, here.latitude], type: 'Point' },
                query: filter,
                spherical: true,
              },
            },
            { $sort: { distanceMeters: 1, _id: 1 } },
            { $skip: skip },
            { $limit: limit },
            { $project: { ...SHOP_FIELDS, distanceMeters: 1 } },
          ])
          .exec()),
      );
    }
    const remaining = limit - shops.length;
    if (remaining > 0) {
      shops.push(...(await this.byName(unlocated, Math.max(0, skip - locatedCount), remaining)));
    }
    return { shops, total: locatedCount + unlocatedCount };
  }

  private byName(filter: QueryFilter<ShopDocument>, skip: number, limit: number): Promise<ListedShop[]> {
    return this.shopModel
      .find(filter)
      .select(SHOP_FIELDS)
      .collation(NAME_COLLATION)
      .sort({ shopName: 1, _id: 1 })
      .skip(skip)
      .limit(limit)
      .lean<ListedShop[]>()
      .exec();
  }

  /** This customer's khata at each of these shops (only with a verified phone). */
  private async khatasAt(
    phone: string | undefined,
    shopIds: Types.ObjectId[],
  ): Promise<Map<string, { id: string; balance: number }>> {
    if (!phone || shopIds.length === 0) return new Map();
    const customers = await this.customerModel
      .find({ isArchived: false, phone, shopId: { $in: shopIds } })
      .select('shopId balance')
      .lean()
      .exec();
    return new Map(customers.map((c) => [c.shopId.toString(), { balance: c.balance, id: c._id.toString() }]));
  }

  private toItem(
    shop: ListedShop,
    here: Point | null,
    khata: { id: string; balance: number } | null,
  ): CustomerShopDto {
    const point = shop.addressDetails?.location?.coordinates;
    let distance: number | null = shop.distanceMeters ?? null;
    if (distance === null && here && point) distance = distanceMeters(here, { latitude: point[1], longitude: point[0] });
    return {
      area: shop.addressDetails?.line2?.trim() || '',
      city: shop.addressDetails?.city?.trim() || '',
      distanceMeters: distance === null ? null : Math.round(distance),
      id: shop._id.toString(),
      khata,
      name: shop.shopName,
    };
  }

  private async account(accountId: string): Promise<CustomerAccountDocument> {
    const account = await this.accountModel.findById(accountId).exec();
    if (!account) throw new UnauthorizedException('Account not found');
    return account;
  }
}
