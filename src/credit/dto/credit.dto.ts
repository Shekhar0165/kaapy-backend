import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';
import { TrimString } from '../../common/validation.js';
import { MAX_AMOUNT_PAISE } from '../../transaction/schemas/transaction.schema.js';
import { CreditDto } from '../credit.js';
import { CASH_OUT_STATUSES, type CashOutStatus } from '../schemas/cash-out.schema.js';

/** name@bank style UPI ID (VPA). */
export const UPI_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9.\-_]{1,255}@[a-zA-Z][a-zA-Z0-9]{1,63}$/;

// ---- Shop ---------------------------------------------------------------------

export class PayoutDetailsDto {
  @ApiProperty({ type: String, nullable: true, example: 'sharmastore@okaxis', description: 'Where Kaapy sends cash-outs' })
  upiId!: string | null;
}

export class SetPayoutDto {
  @ApiProperty({ example: 'sharmastore@okaxis' })
  @TrimString()
  @IsString()
  @Matches(UPI_ID_PATTERN, { message: 'upiId must be a UPI ID like name@bank' })
  upiId!: string;
}

export class CashOutPreviewDto {
  @ApiProperty({ example: 10200, description: 'What the customer owes you, paid by Kaapy (paise)' })
  amount!: number;

  @ApiProperty({ example: 102, description: "Kaapy's 1% interest fees you still owe, kept back (paise)" })
  feesDeducted!: number;

  @ApiProperty({ example: 10098, description: 'What reaches your UPI ID (paise)' })
  netAmount!: number;

  @ApiProperty({ type: String, nullable: true, description: 'Your payout UPI ID (needed to cash out)' })
  upiId!: string | null;
}

export class CashOutDto {
  @ApiProperty() id!: string;
  @ApiProperty({ type: String, nullable: true, example: 'KP-7XK2-9M4Q', description: 'Short readable id' }) ref!: string | null;
  @ApiProperty() customerId!: string;
  @ApiProperty({ example: 'Ramesh Kumar' }) customerName!: string;
  @ApiProperty({ description: 'Paise' }) amount!: number;
  @ApiProperty({ description: 'Paise' }) feesDeducted!: number;
  @ApiProperty({ description: 'Paise sent to the shop' }) netAmount!: number;
  @ApiProperty() upiId!: string;
  @ApiProperty({ enum: CASH_OUT_STATUSES }) status!: CashOutStatus;
  @ApiProperty({ type: String, format: 'date-time', description: 'Kaapy pays by this time (24 hours)' }) payBy!: Date;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) paidAt!: Date | null;
  @ApiProperty({ type: String, nullable: true }) paymentReference!: string | null;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: Date;
}

/** A cash-out as Kaapy staff see it: with the shop to pay. */
export class AdminCashOutDto extends CashOutDto {
  @ApiProperty() shopId!: string;
  @ApiProperty({ example: 'Sharma General Store' }) shopName!: string;
}

export class CashOutListDto {
  @ApiProperty({ type: [CashOutDto] }) items!: CashOutDto[];
  @ApiProperty({ description: 'Sum of cash-outs not paid yet (paise)' }) pendingTotal!: number;
  @ApiProperty({ description: "Kaapy's 1% interest fees you hold, kept back from your next cash-out (paise)" })
  feesOwed!: number;
}

// ---- Customer --------------------------------------------------------------------

export class KaapyDebtDto {
  @ApiProperty() id!: string;
  @ApiProperty({ example: 'Sharma General Store', description: 'The shop Kaapy paid for you' }) shopName!: string;
  @ApiProperty({ description: 'What Kaapy paid the shop (paise)' }) principal!: number;
  @ApiProperty({ description: 'What you owe Kaapy now, with interest (paise)' }) outstanding!: number;
  @ApiProperty({ enum: ['open', 'closed'] }) status!: 'open' | 'closed';
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: Date;
}

/** A Kaapy debt as staff see it: with the customer who owes it. */
export class AdminKaapyDebtDto extends KaapyDebtDto {
  @ApiProperty() accountId!: string;
  @ApiProperty({ type: String, nullable: true }) customerEmail!: string | null;
  @ApiProperty({ type: String, nullable: true }) customerName!: string | null;
}

export class CustomerCreditDto {
  @ApiProperty({ type: CreditDto }) credit!: CreditDto;
  @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'When you turned Kaapy credit on' })
  termsAcceptedAt!: Date | null;
  @ApiProperty({ type: [KaapyDebtDto], description: 'What you owe Kaapy after shops cashed out (open debts)' })
  debts!: KaapyDebtDto[];
  @ApiProperty({ description: 'Sum of open Kaapy debts (paise)' }) debtTotal!: number;
}

// ---- Kaapy admin -------------------------------------------------------------------

export class AdminCashOutQueryDto {
  @ApiPropertyOptional({ enum: CASH_OUT_STATUSES })
  @IsOptional()
  @IsIn(CASH_OUT_STATUSES)
  status?: CashOutStatus;
}

export class AdminDebtQueryDto {
  @ApiPropertyOptional({ enum: ['open', 'closed'] })
  @IsOptional()
  @IsIn(['open', 'closed'])
  status?: 'open' | 'closed';
}

export class MarkPaidDto {
  @ApiProperty({ example: 'UPI ref 412345678901', description: 'The payment reference of the money sent' })
  @TrimString()
  @IsString()
  @Length(3, 100)
  reference!: string;
}

export class RecordRepaymentDto {
  @ApiProperty({ example: 10200, description: 'Paise the customer paid Kaapy' })
  @IsInt()
  @Min(1)
  @Max(MAX_AMOUNT_PAISE)
  amount!: number;

  @ApiProperty({ example: 'UPI ref 412345678901' })
  @TrimString()
  @IsString()
  @Length(3, 100)
  reference!: string;
}
