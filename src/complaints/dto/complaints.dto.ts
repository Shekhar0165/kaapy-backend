import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsMongoId, IsOptional, IsString, Length, Max, MaxLength, Min } from 'class-validator';
import { TrimString } from '../../common/validation.js';
import type { RecordDetails } from '../../history/record-details.service.js';
import {
  COMPLAINT_PARTIES,
  COMPLAINT_REASONS,
  COMPLAINT_RECIPIENTS,
  COMPLAINT_STATUSES,
  COMPLAINT_TEXT_MAX,
  HANDLER_STATUSES,
  RECORD_SOURCES,
  type ComplaintParty,
  type ComplaintReason,
  type ComplaintRecipient,
  type ComplaintStatus,
  type HandlerStatus,
  type ReplyAuthor,
} from '../schemas/complaint.schema.js';

// ---- Bodies ---------------------------------------------------------------------------

export class CreateShopComplaintDto {
  @ApiProperty({ example: 'WD-3H8K-QZ2M', description: 'The record (any case; dashes and spaces optional)' })
  @IsString()
  @Length(1, 40)
  recordRef!: string;

  @ApiProperty({ enum: COMPLAINT_REASONS })
  @IsIn(COMPLAINT_REASONS)
  reason!: ComplaintReason;

  @ApiPropertyOptional({ maxLength: COMPLAINT_TEXT_MAX })
  @IsOptional()
  @TrimString({ emptyAsUndefined: true })
  @IsString()
  @MaxLength(COMPLAINT_TEXT_MAX)
  message?: string;
}

export class CreateCustomerComplaintDto extends CreateShopComplaintDto {
  @ApiProperty({ enum: COMPLAINT_RECIPIENTS, description: "'shop' only for a khata entry" })
  @IsIn(COMPLAINT_RECIPIENTS)
  sentTo!: ComplaintRecipient;
}

export class ComplaintReplyDto {
  @ApiProperty({ maxLength: COMPLAINT_TEXT_MAX })
  @TrimString()
  @IsString()
  @Length(1, COMPLAINT_TEXT_MAX)
  text!: string;
}

/** The handler's answer (the shop, or Kaapy staff): a reply, a new status, or both. */
export class HandleComplaintDto {
  @ApiPropertyOptional({ maxLength: COMPLAINT_TEXT_MAX })
  @IsOptional()
  @TrimString({ emptyAsUndefined: true })
  @IsString()
  @MaxLength(COMPLAINT_TEXT_MAX)
  text?: string;

  @ApiPropertyOptional({ enum: HANDLER_STATUSES, description: 'resolved/rejected need a reply (now or earlier)' })
  @IsOptional()
  @IsIn(HANDLER_STATUSES)
  status?: HandlerStatus;
}

// ---- Queries --------------------------------------------------------------------------

export class ComplaintCursorQueryDto {
  @ApiPropertyOptional({ description: 'nextCursor from the previous page' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @ApiPropertyOptional({ default: 30, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ enum: COMPLAINT_STATUSES })
  @IsOptional()
  @IsIn(COMPLAINT_STATUSES)
  status?: ComplaintStatus;
}

export const SHOP_COMPLAINT_BOXES = ['mine', 'received'] as const;
export type ShopComplaintBox = (typeof SHOP_COMPLAINT_BOXES)[number];

export class ShopComplaintQueryDto extends ComplaintCursorQueryDto {
  @ApiPropertyOptional({ enum: SHOP_COMPLAINT_BOXES, default: 'received', description: 'mine: raised by the shop; received: customers complaining to the shop' })
  @IsOptional()
  @IsIn(SHOP_COMPLAINT_BOXES)
  box?: ShopComplaintBox;
}

export class AdminComplaintQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000)
  page?: number;

  @ApiPropertyOptional({ default: 25, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;

  @ApiPropertyOptional({ description: 'Complaint ref (CP-…) or record ref (KP-…/WD-…), whole or the start of one' })
  @IsOptional()
  @TrimString({ emptyAsUndefined: true })
  @IsString()
  @Length(1, 40)
  search?: string;

  @ApiPropertyOptional({ enum: COMPLAINT_STATUSES })
  @IsOptional()
  @IsIn(COMPLAINT_STATUSES)
  status?: ComplaintStatus;

  @ApiPropertyOptional({ enum: COMPLAINT_RECIPIENTS })
  @IsOptional()
  @IsIn(COMPLAINT_RECIPIENTS)
  sentTo?: ComplaintRecipient;

  @ApiPropertyOptional({ enum: COMPLAINT_REASONS })
  @IsOptional()
  @IsIn(COMPLAINT_REASONS)
  reason?: ComplaintReason;

  @ApiPropertyOptional({ enum: COMPLAINT_PARTIES })
  @IsOptional()
  @IsIn(COMPLAINT_PARTIES)
  raisedBy?: ComplaintParty;

  @ApiPropertyOptional()
  @IsOptional()
  @IsMongoId()
  shopId?: string;
}

// ---- Responses ------------------------------------------------------------------------

export type ComplaintReplyItem = { by: ReplyAuthor; text: string; at: Date };

/** One complaint, the same shape for customers, shops and Kaapy staff (staff get the extra fields). */
export type ComplaintDto = {
  ref: string;
  recordRef: string;
  recordSource: (typeof RECORD_SOURCES)[number];
  /** Paise; type for entries. */
  recordSummary: { type?: string; amount: number; at: Date };
  raisedBy: ComplaintParty;
  sentTo: ComplaintRecipient;
  reason: ComplaintReason;
  message: string | null;
  status: ComplaintStatus;
  replies: ComplaintReplyItem[];
  /** The record's shop; null for an online payment (it can span shops). */
  shop: { id: string; name: string } | null;
  /** Shop and admin: the customer (shop: the name it saved; admin: also phone). Null for the customer themselves, or a record with no customer. */
  customer: { name: string; phone?: string | null } | null;
  escalatedFrom: string | null;
  escalatedTo: string | null;
  createdAt: Date;
  updatedAt: Date;
  resolvedAt: Date | null;
  /** Admin only. */
  id?: string;
  accountId?: string | null;
  khataId?: string | null;
  shopId?: string | null;
};

export type ComplaintListDto = { items: ComplaintDto[]; nextCursor: string | null };
export type AdminComplaintPage = { items: ComplaintDto[]; page: number; pageSize: number; total: number };

export type ComplaintChainItem = {
  ref: string;
  sentTo: ComplaintRecipient;
  raisedBy: ComplaintParty;
  status: ComplaintStatus;
  createdAt: Date;
};

export type AdminComplaintDetailsDto = ComplaintDto & {
  /** The record as Kaapy staff see it (null if it no longer exists). */
  record: RecordDetails | null;
  /** Every complaint linked by escalation, oldest first (includes this one). */
  chain: ComplaintChainItem[];
};
