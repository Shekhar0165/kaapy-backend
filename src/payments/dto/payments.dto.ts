import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min } from 'class-validator';
import { Transform } from 'class-transformer';
import { TrimString } from '../../common/validation.js';
import { BANK_ACCOUNT_TYPES, type BankAccountType } from '../../shop/schemas/shop.schema.js';
import { PAYMENT_STATUSES, type PaymentStatus } from '../schemas/payment.schema.js';
import { WITHDRAWAL_STATUSES, type WithdrawalStatus } from '../schemas/withdrawal.schema.js';

/** ₹1 to ₹1,00,000 per online payment. */
export const MIN_PAYMENT_PAISE = 100;
export const MAX_PAYMENT_PAISE = 10_000_000;
export const MIN_WITHDRAWAL_PAISE = 100;

// ---- Customer: online payments -------------------------------------------------------------

export class CreatePaymentOrderDto {
  @ApiProperty({ example: 30000, description: 'Paise to pay (₹1 to ₹1,00,000)' })
  @IsInt()
  @Min(MIN_PAYMENT_PAISE)
  @Max(MAX_PAYMENT_PAISE)
  amount!: number;
}

export class VerifyPaymentDto {
  @ApiProperty({ example: 'order_Nx1...' })
  @IsString()
  @Length(5, 64)
  orderId!: string;

  @ApiProperty({ example: 'pay_Nx1...' })
  @IsString()
  @Length(5, 64)
  razorpayPaymentId!: string;

  @ApiProperty({ description: 'razorpay_signature from the checkout' })
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  signature!: string;
}

export type PaymentAllocationView = {
  kaapyDebt: number;
  shops: { khataId: string; shopName: string; amount: number }[];
  wallet: number;
};

export type PaymentView = {
  id: string;
  /** Short readable id, e.g. KP-7XK2-9M4Q (null only on old records until the startup backfill). */
  ref: string | null;
  orderId: string;
  amount: number;
  status: PaymentStatus;
  allocation: PaymentAllocationView | null;
  createdAt: Date;
  paidAt: Date | null;
};

export type PaymentOrderView = {
  paymentId: string;
  orderId: string;
  amount: number;
  currency: 'INR';
  keyId: string;
  name: string;
  description: string;
  prefill: { email: string; contact: string | null };
};

export type PaymentSummaryView = {
  enabled: boolean;
  minAmount: number;
  maxAmount: number;
  wallet: number;
  due: { total: number; kaapyDebt: number; shops: { khataId: string; shopId: string; shopName: string; balance: number }[] };
};

// ---- Shop: bank details and withdrawals -------------------------------------------------------

export class SaveBankDetailsDto {
  @ApiProperty({ example: 'Ramesh Sharma' })
  @TrimString()
  @IsString()
  @Length(2, 100)
  holderName!: string;

  @ApiProperty({ example: '123456789012', description: '9 to 18 digits' })
  @TrimString()
  @Matches(/^\d{9,18}$/, { message: 'accountNumber must be 9 to 18 digits' })
  accountNumber!: string;

  @ApiProperty({ example: 'HDFC0001234' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(/^[A-Z]{4}0[A-Z0-9]{6}$/, { message: 'ifsc is not a valid IFSC code' })
  ifsc!: string;

  @ApiProperty({ enum: BANK_ACCOUNT_TYPES })
  @IsIn(BANK_ACCOUNT_TYPES)
  accountType!: BankAccountType;
}

export type BankDetailsView = {
  holderName: string;
  accountNumberLast4: string;
  ifsc: string;
  bankName: string;
  branch: string;
  city: string;
  accountType: BankAccountType;
  updatedAt: Date;
};

export class CreateWithdrawalDto {
  @ApiProperty({ example: 50000, description: 'Paise to withdraw (at least ₹1, at most the Kaapy balance)' })
  @IsInt()
  @Min(MIN_WITHDRAWAL_PAISE)
  @Max(1_000_000_000)
  amount!: number;

  @ApiProperty({ description: 'A new UUID per withdrawal; reuse it to retry safely' })
  @IsUUID()
  clientRequestId!: string;
}

export type WithdrawalView = {
  id: string;
  /** Short readable id, e.g. WD-3H8K-QZ2M (null only on old records until the startup backfill). */
  ref: string | null;
  amount: number;
  feesDeducted: number;
  netAmount: number;
  status: WithdrawalStatus;
  bank: { bankName: string; accountNumberLast4: string; ifsc: string; holderName: string };
  payBy: Date;
  paidAt: Date | null;
  paymentReference: string | null;
  failureReason: string | null;
  createdAt: Date;
};

// ---- Admin --------------------------------------------------------------------------------

export class AdminWithdrawalQueryDto {
  @ApiPropertyOptional({ enum: WITHDRAWAL_STATUSES })
  @IsOptional()
  @IsIn(WITHDRAWAL_STATUSES)
  status?: WithdrawalStatus;
}

export class WithdrawalPaidDto {
  @ApiProperty({ example: 'IMPS 412345678901' })
  @TrimString()
  @IsString()
  @Length(3, 100)
  reference!: string;
}

export class WithdrawalFailedDto {
  @ApiProperty({ example: 'Account number rejected by the bank' })
  @TrimString()
  @IsString()
  @Length(3, 200)
  reason!: string;
}

export class AdminPaymentQueryDto {
  @ApiPropertyOptional({ enum: PAYMENT_STATUSES })
  @IsOptional()
  @IsIn(PAYMENT_STATUSES)
  status?: PaymentStatus;

  @ApiPropertyOptional({ description: 'Customer email or name' })
  @IsOptional()
  @TrimString({ emptyAsUndefined: true })
  @IsString()
  @Length(1, 100)
  search?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000)
  page?: number;

  @ApiPropertyOptional({ default: 25 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}
