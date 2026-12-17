import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import { TrimString } from '../../common/validation.js';
import { KYC_ROLES, KYC_STATUSES, type KycRole, type KycStatus } from '../schemas/kyc-record.schema.js';

export class AdminKycQueryDto {
  @ApiPropertyOptional({ enum: KYC_STATUSES })
  @IsOptional()
  @IsIn(KYC_STATUSES)
  status?: KycStatus;

  @ApiPropertyOptional({ enum: KYC_ROLES })
  @IsOptional()
  @IsIn(KYC_ROLES)
  role?: KycRole;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}

export class RejectKycDto {
  @ApiProperty({ example: 'The photo on the card does not match the selfie' })
  @TrimString()
  @IsString()
  @Length(1, 300)
  reason!: string;
}

/** Multipart body for sending KYC (shown in Swagger only). */
export class KycUploadDto {
  @ApiProperty({ format: 'binary', type: 'string' })
  front!: unknown;

  @ApiProperty({ format: 'binary', type: 'string' })
  back!: unknown;

  @ApiPropertyOptional({ description: 'Customers only', format: 'binary', type: 'string' })
  selfie?: unknown;
}
