import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { NoHtml } from '../../common/validators/no-html.validator.js';
import { TrimString } from '../../common/validation.js';

export const CUSTOMER_FILTERS = ['all', 'due', 'settled'] as const;
export type CustomerFilter = (typeof CUSTOMER_FILTERS)[number];

export class UpdateCustomerDto {
  @ApiPropertyOptional({ example: 'Ramesh Kumar', minLength: 2, maxLength: 60 })
  @TrimString()
  @IsOptional()
  @IsString()
  @Length(2, 60)
  @NoHtml()
  name?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: 'ramesh@example.com',
    description: 'New email. null or an empty string removes it; omit to leave it unchanged.',
  })
  // "" and null both mean "remove"; undefined means "leave unchanged".
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() || null : value,
  )
  @ValidateIf((_dto: UpdateCustomerDto, value: unknown) => value !== null && value !== undefined)
  @IsEmail({}, { message: 'email must be a valid email address' })
  @MaxLength(100)
  @NoHtml()
  email?: string | null;

  // Phone is deliberately absent: it can never change. Sending it is a 400.
}

export class ListCustomersQueryDto {
  @ApiPropertyOptional({ description: 'Matches the name (case-insensitive) or phone digits' })
  @TrimString({ emptyAsUndefined: true })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  search?: string;

  @ApiPropertyOptional({ enum: CUSTOMER_FILTERS, default: 'all' })
  @IsOptional()
  @IsIn(CUSTOMER_FILTERS)
  filter?: CustomerFilter;

  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 30 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** What a shop sees of a customer's Kaapy credit: never what they owe at other shops. */
/**
 * What a shop may know about a customer's Kaapy credit: only what they can
 * spend now. Never their limit, wallet, or what they owe other shops or Kaapy.
 */
export class ShopCustomerCreditDto {
  @ApiProperty({ example: 4000, description: 'What they can spend on udhaar now, in paise' })
  available!: number;

  @ApiProperty({ enum: ['off', 'on'], description: "off: the customer hasn't turned on Kaapy credit yet" })
  status!: 'off' | 'on';
}

export class CustomerResponseDto {
  @ApiProperty({ example: '6710c0ffee0000000000abcd' })
  id!: string;

  @ApiProperty({ example: 'Ramesh Kumar' })
  name!: string;

  @ApiProperty({ example: '+919876543210' })
  phone!: string;

  @ApiProperty({ type: String, nullable: true, example: 'ramesh@example.com' })
  email!: string | null;

  @ApiProperty({
    example: 465000,
    description: 'Integer paise. Positive: the customer owes the shop. Negative: advance.',
  })
  balance!: number;

  @ApiProperty({ example: 1000, description: "What the customer still owes the shop itself (paise): Kaapy-paid udhaar the shop already withdrew is left out" })
  shopDue!: number;

  @ApiProperty({ example: 2000, description: "Kaapy-paid udhaar on this khata the shop has already withdrawn (paise): received; the customer owes Kaapy" })
  receivedFromKaapy!: number;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastEntryAt!: Date | null;

  @ApiProperty({
    example: false,
    description: 'The customer signed in to the Kaapy app with this phone number, so entries reach them there',
  })
  hasApp!: boolean;

  @ApiPropertyOptional({
    type: ShopCustomerCreditDto,
    nullable: true,
    description:
      "Only on GET/PATCH /customers/:id. The customer's Kaapy credit (one limit across all shops): " +
      'null when they have no customer account (no limit)',
  })
  credit?: ShopCustomerCreditDto | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;
}

export class CustomerSummaryDto {
  @ApiProperty({ example: 1203000, description: 'Sum of positive balances, in paise' })
  totalDue!: number;

  @ApiProperty({ example: 5 })
  customersWithDue!: number;

  @ApiProperty({ example: 6 })
  totalCustomers!: number;
}

export class CustomerListResponseDto {
  @ApiProperty({ type: [CustomerResponseDto] })
  items!: CustomerResponseDto[];

  @ApiProperty({ example: 42, description: 'Customers matching the search and filter' })
  total!: number;

  @ApiProperty({ example: 1 })
  page!: number;

  @ApiProperty({ example: 30 })
  limit!: number;

  @ApiProperty({
    type: CustomerSummaryDto,
    description: "Covers all of the shop's customers, regardless of search, filter and page",
  })
  summary!: CustomerSummaryDto;
}

export class BalanceNotZeroErrorDto {
  @ApiProperty({ example: 409 })
  statusCode!: number;

  @ApiProperty({ example: 'BALANCE_NOT_ZERO' })
  code!: string;

  @ApiProperty({ example: 'Settle the balance of ₹4,650 before deleting this customer' })
  message!: string;

  @ApiProperty({ example: 465000, description: 'Current balance in paise' })
  balance!: number;
}
