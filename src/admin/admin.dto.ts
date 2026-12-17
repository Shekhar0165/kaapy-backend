import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsMongoId, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';
import { TrimString } from '../common/validation.js';
import { CREDIT_LIMIT_CAP_PAISE, type CreditDto } from '../credit/credit.js';
import { SCORE_BANDS, type ScoreBand } from '../score/score.rules.js';
import { TransactionType } from '../transaction/schemas/transaction.schema.js';

/** Highest credit limit staff can set: ₹1,00,000. */
/** Admins can set a limit up to the same ₹5,000 cap as everyone else. */
export const MAX_CREDIT_LIMIT_PAISE = CREDIT_LIMIT_CAP_PAISE;

// ---- Queries and bodies ---------------------------------------------------------------

class PageQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000)
  page?: number;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;

  @ApiPropertyOptional({ description: 'Free-text search' })
  @IsOptional()
  @TrimString({ emptyAsUndefined: true })
  @IsString()
  @Length(1, 100)
  search?: string;
}

export const SHOP_SORTS = ['outstanding', 'createdAt', 'totalGave'] as const;

export class AdminShopQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: ['active', 'suspended'] })
  @IsOptional()
  @IsIn(['active', 'suspended'])
  status?: 'active' | 'suspended';

  @ApiPropertyOptional({ enum: SHOP_SORTS, default: 'outstanding' })
  @IsOptional()
  @IsIn(SHOP_SORTS)
  sort?: (typeof SHOP_SORTS)[number];
}

export const CUSTOMER_FILTERS = ['off', 'on', 'blocked', 'suspended'] as const;

export const CUSTOMER_SORTS = ['newest', 'score_asc', 'score_desc'] as const;

export class AdminCustomerQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: CUSTOMER_FILTERS })
  @IsOptional()
  @IsIn(CUSTOMER_FILTERS)
  status?: (typeof CUSTOMER_FILTERS)[number];

  @ApiPropertyOptional({ enum: SCORE_BANDS, description: 'Kaapy score band' })
  @IsOptional()
  @IsIn(SCORE_BANDS)
  band?: ScoreBand;

  @ApiPropertyOptional({ enum: CUSTOMER_SORTS, default: 'newest' })
  @IsOptional()
  @IsIn(CUSTOMER_SORTS)
  sort?: (typeof CUSTOMER_SORTS)[number];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class AdminTransactionQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: Object.values(TransactionType) })
  @IsOptional()
  @IsIn(Object.values(TransactionType))
  type?: TransactionType;

  @ApiPropertyOptional()
  @IsOptional()
  @IsMongoId()
  shopId?: string;

  @ApiPropertyOptional({ example: '2026-12-01', description: 'IST day, inclusive' })
  @IsOptional()
  @Matches(DAY)
  from?: string;

  @ApiPropertyOptional({ example: '2026-12-31', description: 'IST day, inclusive' })
  @IsOptional()
  @Matches(DAY)
  to?: string;
}

export class SuspendDto {
  @ApiProperty({ example: 'Fraud reported by shops' })
  @TrimString()
  @IsString()
  @Length(1, 200)
  reason!: string;
}

export class CreditLimitDto {
  @ApiProperty({ example: 50000, description: 'New Kaapy credit limit in paise (₹500 = 50000)' })
  @IsInt()
  @Min(0)
  @Max(MAX_CREDIT_LIMIT_PAISE)
  limit!: number;
}

// ---- Responses (plain shapes; money in paise) --------------------------------------------

export type Page<T> = { items: T[]; total: number; page: number; pageSize: number };

export type DayPoint = { date: string; gave: number; got: number; entries: number };

export type AdminShop = {
  id: string;
  shopName: string;
  ownerName: string;
  gmail: string;
  phone: string | null;
  city: string | null;
  createdAt: Date;
  suspendedAt: Date | null;
  suspendReason: string | null;
  payoutUpiId: string | null;
  /** Money Kaapy holds for the shop (online and wallet payments), withdrawable. */
  payoutBalance: number;
  khatas: number;
  outstanding: number;
  advances: number;
  totalGave: number;
  totalGot: number;
  lastEntryAt: Date | null;
};

export type AdminCustomer = {
  id: string;
  email: string;
  name: string | null;
  phone: string | null;
  createdAt: Date;
  suspendedAt: Date | null;
  suspendReason: string | null;
  credit: CreditDto;
  creditTermsAcceptedAt: Date | null;
  khatas: number;
  kaapyDebt: number;
  /** Kaapy wallet: paid online beyond what they owed. */
  wallet: number;
  /** Kaapy score, 0 to 100. */
  score: number;
  scoreBand: ScoreBand;
  /** Late paying a monthly statement. */
  overdue: boolean;
};

export type AdminTransaction = {
  id: string;
  ref: string | null;
  type: TransactionType;
  amount: number;
  note: string | null;
  createdAt: Date;
  balanceAfter: number;
  shopId: string;
  shopName: string;
  customerId: string;
  customerName: string;
  customerPhone: string;
};
