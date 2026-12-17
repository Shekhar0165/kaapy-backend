import { BadRequestException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, QueryFilter, Types } from 'mongoose';
import { normalizeRef } from '../common/ref.js';
import { CustomerAccount, CustomerAccountDocument } from '../customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { RecordDetailsService, type RecordDetails, type RecordViewer } from '../history/record-details.service.js';
import { codedError } from '../payments/errors.js';
import { istPeriodStart } from '../reports/ist-period.js';
import { Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import { ComplaintNotifier } from './complaint-notifier.js';
import { complaintTargets, openKeyOf } from './complaint-rules.js';
import type {
  AdminComplaintDetailsDto,
  AdminComplaintPage,
  AdminComplaintQueryDto,
  ComplaintChainItem,
  ComplaintCursorQueryDto,
  ComplaintDto,
  ComplaintListDto,
  CreateCustomerComplaintDto,
  CreateShopComplaintDto,
  HandleComplaintDto,
  ShopComplaintBox,
} from './dto/complaints.dto.js';
import {
  Complaint,
  ComplaintDocument,
  OPEN_STATUSES,
  type ComplaintParty,
  type ComplaintRecipient,
  type ReplyAuthor,
} from './schemas/complaint.schema.js';

/** New complaints per raiser per IST day (escalations don't count). */
export const DAILY_COMPLAINT_LIMIT = 5;
const DEFAULT_LIMIT = 30;
const DUPLICATE_KEY_ERROR = 11000;

type Lean = Complaint & { _id: Types.ObjectId };
type ViewerKind = 'customer' | 'shop' | 'admin';

function encodeCursor(doc: Lean): string {
  return Buffer.from(`${doc.createdAt.toISOString()}|${doc._id.toString()}`).toString('base64url');
}

function decodeCursor(raw: string): { at: Date; id: Types.ObjectId } {
  const [iso, id] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  const at = new Date(iso ?? '');
  if (Number.isNaN(at.getTime()) || !id || !isValidObjectId(id)) throw new BadRequestException('Invalid cursor');
  return { at, id: new Types.ObjectId(id) };
}

const notFound = () => new NotFoundException('Complaint not found');
const closed = () => codedError(HttpStatus.CONFLICT, 'complaint_closed', 'This complaint is already closed.');
const readOnly = () => codedError(HttpStatus.FORBIDDEN, 'complaint_read_only', 'You can only read this complaint.');

/** A complaint ref as typed, or null when it can't be one. */
function complaintRef(raw: string): string | null {
  const ref = normalizeRef(raw);
  return ref?.startsWith('CP-') ? ref : null;
}

/**
 * Complaints about records: customers to the shop or Kaapy, shops to Kaapy.
 * The shop handles what customers send it; Kaapy staff what is sent to Kaapy.
 */
@Injectable()
export class ComplaintsService {
  constructor(
    @InjectModel(Complaint.name) private readonly complaintModel: Model<ComplaintDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    private readonly records: RecordDetailsService,
    private readonly notifier: ComplaintNotifier,
  ) {}

  // ---- Customer -------------------------------------------------------------------------

  async createForCustomer(accountId: string, dto: CreateCustomerComplaintDto): Promise<ComplaintDto> {
    return this.create({ accountId, kind: 'customer' }, dto.sentTo, dto);
  }

  async listForCustomer(accountId: string, query: ComplaintCursorQueryDto): Promise<ComplaintListDto> {
    return this.page({ accountId: new Types.ObjectId(accountId), raisedBy: 'customer' }, query, 'customer');
  }

  async getForCustomer(accountId: string, ref: string): Promise<ComplaintDto> {
    return this.toDto(await this.customerOwn(accountId, ref), 'customer');
  }

  async replyAsCustomer(accountId: string, ref: string, text: string): Promise<ComplaintDto> {
    const own = await this.customerOwn(accountId, ref);
    const updated = await this.complaintModel
      .findOneAndUpdate(
        { _id: own._id, status: { $in: OPEN_STATUSES } },
        { $push: { replies: { at: new Date(), by: 'customer', text } } },
        { returnDocument: 'after' },
      )
      .lean()
      .exec();
    if (!updated) throw closed();
    return this.toDto(updated, 'customer');
  }

  /** Sends the customer's complaint to the shop on to Kaapy, with the conversation so far. */
  async escalate(accountId: string, ref: string): Promise<ComplaintDto> {
    const original = await this.customerOwn(accountId, ref);
    if (original.sentTo !== 'shop') {
      throw codedError(HttpStatus.BAD_REQUEST, 'complaint_not_allowed', 'Only a complaint sent to the shop can be sent on to Kaapy.');
    }
    const already = await this.complaintModel.findOne({ escalatedFrom: original._id }).select('ref').lean().exec();
    if (already) {
      throw codedError(HttpStatus.CONFLICT, 'complaint_escalated', 'This complaint was already sent to Kaapy.', {
        complaintRef: already.ref,
      });
    }
    const created = await this.insert({
      accountId: original.accountId,
      escalatedFrom: original._id,
      khataId: original.khataId,
      message: original.message,
      openKey: openKeyOf(original.recordRef, 'customer', accountId, 'kaapy'),
      raisedBy: 'customer',
      reason: original.reason,
      recordRef: original.recordRef,
      recordSource: original.recordSource,
      recordSummary: original.recordSummary,
      replies: original.replies,
      sentTo: 'kaapy',
      shopId: original.shopId,
    });
    return this.toDto(created.toObject(), 'customer');
  }

  // ---- Shop -----------------------------------------------------------------------------

  async createForShop(shopId: string, dto: CreateShopComplaintDto): Promise<ComplaintDto> {
    return this.create({ kind: 'shop', shopId }, 'kaapy', dto);
  }

  async listForShop(shopId: string, box: ShopComplaintBox, query: ComplaintCursorQueryDto): Promise<ComplaintListDto> {
    const shop = new Types.ObjectId(shopId);
    const filter: QueryFilter<ComplaintDocument> =
      box === 'mine' ? { raisedBy: 'shop', shopId: shop } : { raisedBy: 'customer', sentTo: 'shop', shopId: shop };
    return this.page(filter, query, 'shop');
  }

  async getForShop(shopId: string, ref: string): Promise<ComplaintDto> {
    return this.toDto(await this.shopVisible(shopId, ref), 'shop');
  }

  async handleAsShop(shopId: string, ref: string, dto: HandleComplaintDto): Promise<ComplaintDto> {
    const complaint = await this.shopVisible(shopId, ref);
    if (complaint.sentTo !== 'shop') throw readOnly();
    const shop = await this.shopModel.findById(shopId).select('shopName').lean().exec();
    return this.toDto(await this.handle(complaint, 'shop', shop?.shopName ?? 'The shop', dto), 'shop');
  }

  async shopCounts(shopId: string): Promise<{ receivedOpen: number }> {
    const receivedOpen = await this.complaintModel
      .countDocuments({ raisedBy: 'customer', sentTo: 'shop', shopId: new Types.ObjectId(shopId), status: { $in: OPEN_STATUSES } })
      .exec();
    return { receivedOpen };
  }

  // ---- Admin ----------------------------------------------------------------------------

  async adminList(query: AdminComplaintQueryDto): Promise<AdminComplaintPage> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;
    const filter: QueryFilter<ComplaintDocument> = {};
    if (query.status) filter.status = query.status;
    if (query.sentTo) filter.sentTo = query.sentTo;
    if (query.reason) filter.reason = query.reason;
    if (query.raisedBy) filter.raisedBy = query.raisedBy;
    if (query.shopId) filter.shopId = new Types.ObjectId(query.shopId);
    if (query.search) {
      const exact = normalizeRef(query.search);
      if (exact) {
        filter.$or = [{ ref: exact }, { recordRef: exact }];
      } else {
        // The start of a ref, as typed: "cp-7x", "KP7XK2".
        const compact = query.search.toUpperCase().replace(/[^0-9A-Z]/g, '');
        const pattern = compact
          .split('')
          .map((char, index) => (index === 2 || index === 6 ? `-${char}` : char))
          .join('');
        const prefix = new RegExp(`^${pattern}`);
        filter.$or = compact ? [{ ref: prefix }, { recordRef: prefix }] : [{ _id: null }];
      }
    }
    const [total, docs] = await Promise.all([
      this.complaintModel.countDocuments(filter).exec(),
      this.complaintModel
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .lean()
        .exec(),
    ]);
    return { items: await this.toDtos(docs, 'admin'), page, pageSize, total };
  }

  async adminCounts(): Promise<{ kaapyOpen: number; shopOpen: number }> {
    const [kaapyOpen, shopOpen] = await Promise.all(
      (['kaapy', 'shop'] as const).map((sentTo) => this.complaintModel.countDocuments({ sentTo, status: { $in: OPEN_STATUSES } }).exec()),
    );
    return { kaapyOpen, shopOpen };
  }

  async adminGet(ref: string): Promise<AdminComplaintDetailsDto> {
    const complaint = await this.byRef(ref, {});
    const [dto, record, chain] = await Promise.all([
      this.toDto(complaint, 'admin'),
      this.records.lookup(complaint.recordRef, { kind: 'admin' }).catch((error: unknown) => {
        if (error instanceof NotFoundException) return null;
        throw error;
      }),
      this.chainOf(complaint),
    ]);
    return { ...dto, chain, record };
  }

  async handleAsAdmin(ref: string, dto: HandleComplaintDto): Promise<ComplaintDto> {
    const complaint = await this.byRef(ref, {});
    if (complaint.sentTo !== 'kaapy') throw readOnly();
    return this.toDto(await this.handle(complaint, 'kaapy', 'Kaapy', dto), 'admin');
  }

  // ---- Helpers --------------------------------------------------------------------------

  private async create(
    viewer: Extract<RecordViewer, { kind: 'customer' | 'shop' }>,
    sentTo: ComplaintRecipient,
    dto: CreateShopComplaintDto,
  ): Promise<ComplaintDto> {
    const party: ComplaintParty = viewer.kind;
    const raiserId = viewer.kind === 'customer' ? viewer.accountId : viewer.shopId;
    const record = await this.records.lookup(dto.recordRef, viewer);
    if (!complaintTargets(party, record)[sentTo]) {
      throw codedError(
        HttpStatus.BAD_REQUEST,
        'complaint_not_allowed',
        sentTo === 'shop' ? 'This record can only be reported to Kaapy.' : "You can't report this record.",
      );
    }
    const openKey = openKeyOf(record.ref, party, raiserId, sentTo);
    await this.assertNoOpen(openKey);

    const raiser: QueryFilter<ComplaintDocument> =
      viewer.kind === 'customer'
        ? { accountId: new Types.ObjectId(viewer.accountId), raisedBy: 'customer' }
        : { raisedBy: 'shop', shopId: new Types.ObjectId(viewer.shopId) };
    const today = await this.complaintModel
      .countDocuments({ ...raiser, createdAt: { $gte: istPeriodStart('today') }, escalatedFrom: null })
      .exec();
    if (today >= DAILY_COMPLAINT_LIMIT) {
      throw codedError(HttpStatus.TOO_MANY_REQUESTS, 'complaint_limit', `You can raise at most ${DAILY_COMPLAINT_LIMIT} complaints a day.`);
    }

    const created = await this.insert({
      accountId: viewer.kind === 'customer' ? new Types.ObjectId(viewer.accountId) : null,
      khataId: khataIdOf(record),
      message: dto.message ?? null,
      openKey,
      raisedBy: party,
      reason: dto.reason,
      recordRef: record.ref,
      recordSource: record.source,
      recordSummary: { amount: record.amount, at: record.at, ...(record.type ? { type: record.type } : {}) },
      sentTo,
      shopId: viewer.kind === 'shop' ? new Types.ObjectId(viewer.shopId) : record.source === 'entry' && record.shop ? new Types.ObjectId(record.shop.id) : null,
    });
    if (sentTo === 'shop') await this.notifier.newForShop(created).catch(() => undefined);
    return this.toDto(created.toObject(), party);
  }

  /** Saves a new complaint; a race on the same open complaint is a 409 too. */
  private async insert(fields: Partial<Complaint>): Promise<ComplaintDocument> {
    if (fields.openKey) await this.assertNoOpen(fields.openKey);
    try {
      return await this.complaintModel.create(fields);
    } catch (error) {
      if ((error as { code?: number }).code === DUPLICATE_KEY_ERROR && fields.openKey) await this.assertNoOpen(fields.openKey);
      throw error;
    }
  }

  private async assertNoOpen(openKey: string): Promise<void> {
    const existing = await this.complaintModel.findOne({ openKey }).select('ref').lean().exec();
    if (existing) {
      throw codedError(HttpStatus.CONFLICT, 'complaint_exists', 'You already have an open complaint about this record.', {
        complaintRef: existing.ref,
      });
    }
  }

  /** A reply and/or a new status from the handler (shop or Kaapy), then a push to whoever raised it. */
  private async handle(complaint: Lean, by: Exclude<ReplyAuthor, 'customer'>, handlerName: string, dto: HandleComplaintDto): Promise<Lean> {
    if (!dto.text && !dto.status) throw codedError(HttpStatus.BAD_REQUEST, 'reply_required', 'Send a reply, a status, or both.');
    if (!OPEN_STATUSES.includes(complaint.status)) throw closed();
    const closing = dto.status === 'resolved' || dto.status === 'rejected';
    if (closing && !dto.text && !complaint.replies.some((reply) => reply.by === by)) {
      throw codedError(HttpStatus.BAD_REQUEST, 'reply_required', 'Add a reply before resolving or rejecting.');
    }
    const now = new Date();
    const update: Record<string, unknown> = {};
    if (dto.text) update.$push = { replies: { at: now, by, text: dto.text } };
    if (dto.status) update.$set = { status: dto.status, ...(closing ? { resolvedAt: now } : {}) };
    if (closing) update.$unset = { openKey: 1 };
    const updated = await this.complaintModel
      .findOneAndUpdate({ _id: complaint._id, status: { $in: OPEN_STATUSES } }, update, { returnDocument: 'after' })
      .exec();
    if (!updated) throw closed();
    const statusChanged = dto.status !== undefined && dto.status !== complaint.status;
    await this.notifier.handled(updated, handlerName, dto.text, statusChanged).catch(() => undefined);
    return updated.toObject();
  }

  private async page(filter: QueryFilter<ComplaintDocument>, query: ComplaintCursorQueryDto, viewer: ViewerKind): Promise<ComplaintListDto> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const scoped: QueryFilter<ComplaintDocument> = { ...filter, ...(query.status ? { status: query.status } : {}) };
    if (query.cursor) {
      const { at, id } = decodeCursor(query.cursor);
      scoped.$and = [{ $or: [{ createdAt: { $lt: at } }, { _id: { $lt: id }, createdAt: at }] }];
    }
    const docs = await this.complaintModel
      .find(scoped)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean()
      .exec();
    const items = docs.slice(0, limit);
    return {
      items: await this.toDtos(items, viewer),
      nextCursor: docs.length > limit ? encodeCursor(items[items.length - 1]) : null,
    };
  }

  private async byRef(raw: string, filter: QueryFilter<ComplaintDocument>): Promise<Lean> {
    const ref = complaintRef(raw);
    if (!ref) throw notFound();
    const found = await this.complaintModel.findOne({ ...filter, ref }).lean().exec();
    if (!found) throw notFound();
    return found;
  }

  private customerOwn(accountId: string, ref: string): Promise<Lean> {
    return this.byRef(ref, { accountId: new Types.ObjectId(accountId), raisedBy: 'customer' });
  }

  /** The shop's own complaints, and those customers sent to it. */
  private shopVisible(shopId: string, ref: string): Promise<Lean> {
    return this.byRef(ref, {
      $or: [{ raisedBy: 'shop' }, { raisedBy: 'customer', sentTo: 'shop' }],
      shopId: new Types.ObjectId(shopId),
    });
  }

  /** Every complaint linked to this one by escalation, oldest first. */
  private async chainOf(complaint: Lean): Promise<ComplaintChainItem[]> {
    const fields = 'ref sentTo raisedBy status createdAt escalatedFrom';
    let root = complaint;
    for (let hops = 0; root.escalatedFrom && hops < 10; hops++) {
      const parent = await this.complaintModel.findById(root.escalatedFrom).select(fields).lean().exec();
      if (!parent) break;
      root = parent as Lean;
    }
    const chain: Lean[] = [root];
    for (let hops = 0; hops < 10; hops++) {
      const child = await this.complaintModel.findOne({ escalatedFrom: chain[chain.length - 1]._id }).select(fields).lean().exec();
      if (!child) break;
      chain.push(child as Lean);
    }
    return chain.map((item) => ({ createdAt: item.createdAt, raisedBy: item.raisedBy, ref: item.ref ?? '', sentTo: item.sentTo, status: item.status }));
  }

  private async toDto(doc: Lean, viewer: ViewerKind): Promise<ComplaintDto> {
    return (await this.toDtos([doc], viewer))[0];
  }

  private async toDtos(docs: Lean[], viewer: ViewerKind): Promise<ComplaintDto[]> {
    if (docs.length === 0) return [];
    const ids = (values: (Types.ObjectId | null | undefined)[]) => [...new Set(values.filter((value) => value).map(String))];
    const shopIds = ids(docs.map((doc) => doc.shopId));
    const khataIds = viewer === 'customer' ? [] : ids(docs.map((doc) => doc.khataId));
    const accountIds = viewer === 'admin' ? ids(docs.map((doc) => doc.accountId)) : [];
    const fromIds = ids(docs.map((doc) => doc.escalatedFrom));
    const [shops, khatas, accounts, parents, children] = await Promise.all([
      shopIds.length ? this.shopModel.find({ _id: { $in: shopIds } }).select('shopName').lean().exec() : [],
      khataIds.length ? this.customerModel.find({ _id: { $in: khataIds } }).select('name phone').lean().exec() : [],
      accountIds.length ? this.accountModel.find({ _id: { $in: accountIds } }).select('name phone').lean().exec() : [],
      fromIds.length ? this.complaintModel.find({ _id: { $in: fromIds } }).select('ref').lean().exec() : [],
      this.complaintModel
        .find({ escalatedFrom: { $in: docs.map((doc) => doc._id) } })
        .select('ref escalatedFrom')
        .lean()
        .exec(),
    ]);
    const shopName = new Map(shops.map((shop) => [shop._id.toString(), shop.shopName]));
    const khata = new Map(khatas.map((item) => [item._id.toString(), item]));
    const account = new Map(accounts.map((item) => [item._id.toString(), item]));
    const parentRef = new Map(parents.map((item) => [item._id.toString(), item.ref ?? '']));
    const childRef = new Map(children.map((item) => [item.escalatedFrom!.toString(), item.ref ?? '']));

    return docs.map((doc) => {
      const shopId = doc.shopId?.toString() ?? null;
      const khataDoc = doc.khataId ? khata.get(doc.khataId.toString()) : undefined;
      const accountDoc = doc.accountId ? account.get(doc.accountId.toString()) : undefined;
      let customer: ComplaintDto['customer'] = null;
      if (viewer === 'shop' && khataDoc) customer = { name: khataDoc.name };
      if (viewer === 'admin' && (accountDoc || khataDoc)) {
        customer = { name: accountDoc?.name || khataDoc?.name || '', phone: accountDoc?.phone ?? khataDoc?.phone ?? null };
      }
      const dto: ComplaintDto = {
        createdAt: doc.createdAt,
        customer,
        escalatedFrom: doc.escalatedFrom ? (parentRef.get(doc.escalatedFrom.toString()) ?? null) : null,
        escalatedTo: childRef.get(doc._id.toString()) ?? null,
        message: doc.message ?? null,
        raisedBy: doc.raisedBy,
        reason: doc.reason,
        recordRef: doc.recordRef,
        recordSource: doc.recordSource,
        recordSummary: {
          amount: doc.recordSummary.amount,
          at: doc.recordSummary.at,
          ...(doc.recordSummary.type ? { type: doc.recordSummary.type } : {}),
        },
        ref: doc.ref ?? '',
        replies: doc.replies.map((reply) => ({ at: reply.at, by: reply.by, text: reply.text })),
        resolvedAt: doc.resolvedAt ?? null,
        sentTo: doc.sentTo,
        shop: shopId ? { id: shopId, name: shopName.get(shopId) ?? '' } : null,
        status: doc.status,
        updatedAt: doc.updatedAt,
      };
      if (viewer === 'admin') {
        dto.id = doc._id.toString();
        dto.accountId = doc.accountId?.toString() ?? null;
        dto.khataId = doc.khataId?.toString() ?? null;
        dto.shopId = shopId;
      }
      return dto;
    });
  }
}

/** The khata a record belongs to: entries (any viewer) and cash-outs (shop). */
function khataIdOf(record: RecordDetails): Types.ObjectId | null {
  if ((record.source === 'entry' || record.source === 'cash_out') && record.customer && isValidObjectId(record.customer.id)) {
    return new Types.ObjectId(record.customer.id);
  }
  return null;
}
