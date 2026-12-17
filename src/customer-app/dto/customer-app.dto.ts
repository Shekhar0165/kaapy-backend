import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBase64,
  IsEmail,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsMongoId,
  IsNumber,
  IsNumberString,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { CreditDto } from '../../credit/credit.js';
import { CustomerKhataRequestDto } from '../../khata-request/dto/khata-request.dto.js';
import { ENABLED_LANGUAGES, type LanguageCode } from '../../common/languages.js';
import { NormalizeEmail, TrimString } from '../../common/validation.js';
import { NoHtml } from '../../common/validators/no-html.validator.js';
import { TransactionType } from '../../transaction/schemas/transaction.schema.js';
import { DEVICE_PLATFORMS, type DevicePlatform } from '../schemas/device-token.schema.js';

// ---- Sign-in ---------------------------------------------------------------

export class CustomerGoogleLoginDto {
  @ApiProperty({ description: 'Google ID token from Continue with Google' })
  @IsString()
  @MinLength(20)
  @MaxLength(8192)
  idToken!: string;

  @ApiPropertyOptional({ enum: ENABLED_LANGUAGES, description: 'App language; saved for a new account only' })
  @IsOptional()
  @IsIn(ENABLED_LANGUAGES as unknown as string[])
  language?: LanguageCode;
}

export class CustomerEmailDto {
  @ApiProperty({ example: 'ramesh@gmail.com' })
  @NormalizeEmail()
  @IsEmail()
  @MaxLength(254)
  email!: string;
}

export class CustomerRegisterDto extends CustomerEmailDto {
  @ApiProperty({ example: 'StrongPassword123', minLength: 8, maxLength: 100 })
  @IsString()
  @Length(8, 100)
  password!: string;

  @ApiPropertyOptional({ type: String, maxLength: 60, example: 'Ramesh Kumar' })
  @IsOptional()
  @TrimString()
  @IsString()
  @MaxLength(60)
  @NoHtml()
  name?: string;

  @ApiPropertyOptional({ enum: ENABLED_LANGUAGES, description: 'App language for the new account' })
  @IsOptional()
  @IsIn(ENABLED_LANGUAGES as unknown as string[])
  language?: LanguageCode;
}

export class CustomerVerifyEmailDto extends CustomerEmailDto {
  @ApiProperty({ example: '123456' })
  @IsNumberString({ no_symbols: true })
  @Length(6, 6)
  code!: string;
}

export class CustomerLoginDto extends CustomerEmailDto {
  @ApiProperty()
  @IsString()
  @Length(1, 100)
  password!: string;
}

export class CustomerResetPasswordDto extends CustomerVerifyEmailDto {
  @ApiProperty({ minLength: 8, maxLength: 100 })
  @IsString()
  @Length(8, 100)
  password!: string;
}

export class CustomerCodeSentDto {
  @ApiProperty({ enum: ['code_sent'] })
  status!: 'code_sent';

  @ApiPropertyOptional({ description: 'Outside production only, for manual testing; the app never reads it' })
  code?: string;
}

export class CustomerRefreshDto {
  @ApiProperty()
  @IsString()
  @MaxLength(4096)
  refreshToken!: string;
}

export class CustomerLogoutDto extends CustomerRefreshDto {
  @ApiPropertyOptional({ description: "This phone's FCM token, so it stops getting this account's pushes" })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  deviceToken?: string;
}

export class CustomerTokensDto {
  @ApiProperty()
  accessToken!: string;

  @ApiProperty()
  refreshToken!: string;

  @ApiProperty({ description: 'True when this sign-in created the account' })
  isNewAccount!: boolean;
}

export class CustomerRefreshResponseDto {
  @ApiProperty()
  accessToken!: string;

  @ApiProperty()
  refreshToken!: string;
}

// ---- Profile ---------------------------------------------------------------

export class SetCustomerLocationDto {
  @ApiProperty({ example: 28.6139, minimum: -90, maximum: 90 })
  @IsLatitude()
  latitude!: number;

  @ApiProperty({ example: 77.209, minimum: -180, maximum: 180 })
  @IsLongitude()
  longitude!: number;

  @ApiPropertyOptional({ example: 35, minimum: 0, maximum: 100000, description: 'GPS accuracy radius in metres' })
  @IsOptional()
  @IsNumber({ allowInfinity: false, allowNaN: false })
  @Min(0)
  @Max(100000)
  accuracyMeters?: number;
}

export class CustomerLocationDto {
  @ApiProperty({ example: 28.6139 })
  latitude!: number;

  @ApiProperty({ example: 77.209 })
  longitude!: number;

  @ApiProperty({ type: Number, nullable: true, example: 35 })
  accuracyMeters!: number | null;

  @ApiProperty({ example: 'Chandni Chowk', description: 'Empty when the area could not be looked up' })
  area!: string;

  @ApiProperty({ example: 'New Delhi' })
  city!: string;

  @ApiProperty({ example: 'Delhi' })
  state!: string;

  @ApiProperty({ example: '110006' })
  pincode!: string;

  @ApiProperty({ example: '2026-12-08T10:00:00.000Z' })
  updatedAt!: string;
}

export class CustomerProfileDto {
  @ApiProperty({ example: '6710c0ffee0000000000c001' })
  id!: string;

  @ApiProperty({ example: 'ramesh@gmail.com' })
  email!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '+919876543210',
    description: 'Verified by SMS code; null until the customer adds it',
  })
  phone!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Ramesh' })
  name!: string | null;

  @ApiProperty({ enum: ENABLED_LANGUAGES })
  language!: LanguageCode;

  @ApiProperty({ type: CustomerLocationDto, nullable: true, description: 'null until the customer shares one' })
  location!: CustomerLocationDto | null;
}

export class UpdateCustomerProfileDto {
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 60, description: 'null clears it' })
  @TrimString({ emptyAsUndefined: false })
  @ValidateIf((_object, value) => value !== null && value !== undefined)
  @IsString()
  @MaxLength(60)
  @NoHtml()
  name?: string | null;

  @ApiPropertyOptional({ enum: ENABLED_LANGUAGES })
  @IsOptional()
  @IsIn(ENABLED_LANGUAGES as unknown as string[])
  language?: LanguageCode;
}

export class VerifyPhoneDto {
  @ApiProperty({ description: 'Firebase ID token from a completed phone-number (SMS code) check' })
  @IsString()
  @MinLength(20)
  @MaxLength(8192)
  idToken!: string;
}

export class TestPhoneCodeDto {
  @ApiProperty({ example: '+919876543210', description: 'Indian mobile number (+91 or 10 digits)' })
  @IsString()
  @MaxLength(20)
  phone!: string;
}

export class TestPhoneConfirmDto extends TestPhoneCodeDto {
  @ApiProperty({ example: '123456' })
  @IsNumberString({ no_symbols: true })
  @Length(6, 6)
  code!: string;
}

export class TestPhoneCodeSentDto {
  @ApiProperty({ enum: ['test'], description: 'No SMS is sent: the fixed test code confirms the number' })
  method!: 'test';
}

// ---- Khatas ----------------------------------------------------------------

export class KhataDto {
  @ApiProperty({ example: '6710c0ffee0000000000abcd', description: "The shop's customer record id" })
  id!: string;

  @ApiProperty({ example: '6710c0ffee0000000000beef' })
  shopId!: string;

  @ApiProperty({ example: 'Sharma General Store' })
  shopName!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Pune' })
  shopCity!: string | null;

  @ApiProperty({ example: 'Ramesh Kumar', description: 'The name this shop saved for the customer' })
  nameAtShop!: string;

  @ApiProperty({ example: 465000, description: 'Paise. Positive: you owe the shop. Negative: paid in advance.' })
  balance!: number;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastEntryAt!: Date | null;
}

export class KhataListDto {
  @ApiProperty({ type: [KhataDto] })
  items!: KhataDto[];

  @ApiProperty({ example: 465000, description: 'Sum of what you owe across shops (paise)' })
  totalDue!: number;

  @ApiProperty({ example: 0, description: 'Sum of advances across shops (paise)' })
  totalAdvance!: number;

  @ApiProperty({ description: 'True until the customer adds and verifies a phone number (the list is empty then)' })
  needsPhone!: boolean;

  @ApiProperty({
    type: CreditDto,
    description: 'Your Kaapy credit: one limit across all shops, refilled as you pay back',
  })
  credit!: CreditDto;
}

export class CursorQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 30 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ description: 'nextCursor from the previous page' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  @IsBase64({ urlSafe: true }, { message: 'cursor is invalid' })
  cursor?: string;
}

export class KhataEntryDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'KP-7XK2-9M4Q', description: 'Short readable id; details at GET /customer/history/items/:ref' })
  ref!: string | null;

  @ApiProperty({ enum: TransactionType, description: "'gave': the shop gave you credit. 'got': you paid." })
  type!: TransactionType;

  @ApiProperty({ example: 50000, description: 'Paise' })
  amount!: number;

  @ApiProperty({ type: String, nullable: true, description: "null when the shop doesn't share notes" })
  note!: string | null;

  @ApiProperty({ example: 515000, description: 'Balance right after this entry (paise)' })
  balanceAfter!: number;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

export class ListCustomerShopsQueryDto {
  @ApiPropertyOptional({ example: 'sharma', maxLength: 60, description: 'Part of the shop name (any case)' })
  @TrimString()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  search?: string;

  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  page?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 30 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class CustomerShopKhataDto {
  @ApiProperty({ example: '6710c0ffee0000000000abcd', description: 'Khata id (opens its entries)' })
  id!: string;

  @ApiProperty({ example: 465000, description: 'Paise. Positive: you owe the shop. Negative: paid in advance.' })
  balance!: number;
}

export class CustomerShopDto {
  @ApiProperty({ example: '6710c0ffee0000000000beef' })
  id!: string;

  @ApiProperty({ example: 'Sharma General Store' })
  name!: string;

  @ApiProperty({ example: 'Near Hanuman Mandir', description: 'Area or landmark; empty when unknown' })
  area!: string;

  @ApiProperty({ example: 'Pune', description: 'Empty when unknown' })
  city!: string;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 850,
    description: 'From your saved location; null when you have none or the shop has no map point',
  })
  distanceMeters!: number | null;

  @ApiProperty({ type: CustomerShopKhataDto, nullable: true, description: 'Your khata at this shop, if any' })
  khata!: CustomerShopKhataDto | null;
}

export class CustomerShopListDto {
  @ApiProperty({ type: [CustomerShopDto] })
  items!: CustomerShopDto[];

  @ApiProperty({ example: 1 })
  page!: number;

  @ApiProperty({ example: 42 })
  total!: number;

  @ApiProperty()
  hasMore!: boolean;

  @ApiProperty({
    enum: ['distance', 'name'],
    description: 'distance: nearest first (you shared a location); name: A to Z (you have not)',
  })
  sortedBy!: 'distance' | 'name';
}

export class CustomerShopAddressDto {
  @ApiProperty({ example: '12 Main Bazaar Road' })
  line1!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Near Hanuman Mandir' })
  line2!: string | null;

  @ApiProperty({ example: 'Pune' })
  city!: string;

  @ApiProperty({ example: 'Maharashtra' })
  state!: string;

  @ApiProperty({ example: '411038' })
  pincode!: string;
}

export class CustomerShopDetailKhataDto extends CustomerShopKhataDto {
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastEntryAt!: Date | null;
}

export class CustomerShopDetailDto extends CustomerShopDto {
  @ApiProperty({ type: CustomerShopAddressDto, nullable: true })
  address!: CustomerShopAddressDto | null;

  @ApiProperty({ type: CustomerShopDetailKhataDto, nullable: true })
  declare khata: CustomerShopDetailKhataDto | null;

  @ApiProperty({
    type: CustomerKhataRequestDto,
    nullable: true,
    description: 'Your latest khata request to this shop (pending, accepted or declined)',
  })
  request!: CustomerKhataRequestDto | null;

  @ApiProperty({ example: 3, description: 'Khata requests you can still send today (3 a day, India time)' })
  requestsLeftToday!: number;
}

export class KhataEntriesDto {
  @ApiProperty({ type: KhataDto })
  khata!: KhataDto;

  @ApiProperty({ type: [KhataEntryDto] })
  items!: KhataEntryDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}

// ---- Devices ---------------------------------------------------------------

export class RegisterDeviceDto {
  @ApiProperty({ description: 'FCM registration token' })
  @IsString()
  @Length(20, 4096)
  token!: string;

  @ApiProperty({ enum: DEVICE_PLATFORMS })
  @IsIn(DEVICE_PLATFORMS as unknown as string[])
  platform!: DevicePlatform;
}

export class UnregisterDeviceDto {
  @ApiProperty()
  @IsString()
  @Length(20, 4096)
  token!: string;
}

// ---- Notifications ---------------------------------------------------------

export class CustomerNotificationDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  khataId!: string;

  @ApiProperty()
  shopId!: string;

  @ApiProperty()
  shopName!: string;

  @ApiProperty({ enum: TransactionType })
  type!: TransactionType;

  @ApiProperty({ description: 'Paise' })
  amount!: number;

  @ApiProperty({ description: 'Paise' })
  balanceAfter!: number;

  @ApiProperty()
  title!: string;

  @ApiProperty()
  body!: string;

  @ApiProperty()
  read!: boolean;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

export class CustomerNotificationListDto {
  @ApiProperty({ type: [CustomerNotificationDto] })
  items!: CustomerNotificationDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;

  @ApiProperty({ example: 2 })
  unreadCount!: number;
}

export class MarkNotificationsReadDto {
  @ApiPropertyOptional({ type: [String], description: 'Leave out to mark every notification read' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsMongoId({ each: true })
  ids?: string[];
}

export class UnreadCountDto {
  @ApiProperty({ example: 0 })
  unreadCount!: number;
}
