import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Length } from 'class-validator';
import { TrimString } from '../../common/validation.js';
import { NoHtml } from '../../common/validators/no-html.validator.js';
import {
  KHATA_REQUEST_SOURCES,
  KHATA_REQUEST_STATUSES,
  type KhataRequestSource,
  type KhataRequestStatus,
} from '../schemas/khata-request.schema.js';

/** Characters a shop QR code is made of (base64url). */
export const QR_CODE_PATTERN = /^[A-Za-z0-9_-]{16}$/;

// ---- Customer side ----------------------------------------------------------

export class ScanShopQrDto {
  @ApiProperty({
    example: 'kaapy://shop/Ab3dEf5hIj7lMn9p',
    description: "The scanned QR text (kaapy://shop/<code>), or just the shop's code",
  })
  @IsString()
  @Length(16, 200)
  qr!: string;
}

export class CustomerKhataRequestDto {
  @ApiProperty({ example: '6710c0ffee0000000000f001' })
  id!: string;

  @ApiProperty({ example: '6710c0ffee0000000000beef' })
  shopId!: string;

  @ApiProperty({ enum: KHATA_REQUEST_STATUSES })
  status!: KhataRequestStatus;

  @ApiProperty({ enum: KHATA_REQUEST_SOURCES })
  source!: KhataRequestSource;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  decidedAt!: Date | null;
}

export class KhataRequestOutcomeDto {
  @ApiProperty({ example: '6710c0ffee0000000000beef' })
  shopId!: string;

  @ApiProperty({ example: 'Sharma General Store' })
  shopName!: string;

  @ApiProperty({
    enum: ['requested', 'already_requested', 'khata_exists'],
    description:
      'requested: a new request went to the shop; already_requested: one is still waiting; ' +
      'khata_exists: you already have a khata there (khataId)',
  })
  outcome!: 'requested' | 'already_requested' | 'khata_exists';

  @ApiProperty({ type: CustomerKhataRequestDto, nullable: true })
  request!: CustomerKhataRequestDto | null;

  @ApiProperty({ type: String, nullable: true })
  khataId!: string | null;

  @ApiProperty({ example: 2, description: 'Requests you can still send today (3 a day, India time)' })
  requestsLeftToday!: number;
}

// ---- Shop side ----------------------------------------------------------------

export class ShopQrDto {
  @ApiProperty({ example: 'Ab3dEf5hIj7lMn9p', description: "The shop's own code (stays the same)" })
  code!: string;

  @ApiProperty({ example: 'kaapy://shop/Ab3dEf5hIj7lMn9p', description: 'What the QR code encodes' })
  value!: string;
}

export class ListKhataRequestsQueryDto {
  @ApiPropertyOptional({ enum: KHATA_REQUEST_STATUSES, default: 'pending' })
  @IsOptional()
  @IsIn(KHATA_REQUEST_STATUSES)
  status?: KhataRequestStatus;
}

export class ShopKhataRequestDto {
  @ApiProperty({ example: '6710c0ffee0000000000f001' })
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Ramesh Kumar', description: "The customer's own name, if set" })
  name!: string | null;

  @ApiProperty({ example: '+919876543210', description: "The customer's verified mobile number" })
  phone!: string;

  @ApiProperty({ enum: KHATA_REQUEST_SOURCES })
  source!: KhataRequestSource;

  @ApiProperty({ enum: KHATA_REQUEST_STATUSES })
  status!: KhataRequestStatus;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, nullable: true, description: 'The khata opened, once accepted' })
  khataId!: string | null;
}

export class ShopKhataRequestListDto {
  @ApiProperty({ type: [ShopKhataRequestDto] })
  items!: ShopKhataRequestDto[];

  @ApiProperty({ example: 2, description: 'Requests waiting for an answer (whatever status was listed)' })
  pendingCount!: number;
}

export class AcceptKhataRequestDto {
  @ApiPropertyOptional({
    example: 'Ramesh Kumar',
    minLength: 2,
    maxLength: 60,
    description: "Name for the khata. Defaults to the customer's own name; required when they have none.",
  })
  @TrimString()
  @IsOptional()
  @IsString()
  @Length(2, 60)
  @NoHtml()
  name?: string;
}

export class AcceptedKhataRequestDto {
  @ApiProperty({ type: ShopKhataRequestDto })
  request!: ShopKhataRequestDto;

  @ApiProperty({ example: '6710c0ffee0000000000abcd', description: 'The khata (customer) id; open its ledger' })
  customerId!: string;
}
