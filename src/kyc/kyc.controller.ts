import { Body, Controller, Get, HttpCode, Param, ParseEnumPipe, Post, Query, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminKeyGuard } from '../credit/admin-key.guard.js';
import { CurrentCustomerAccountId, CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { CurrentShopId } from '../shop/current-shop.decorator.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { AdminKycQueryDto, KycUploadDto, RejectKycDto } from './dto/kyc.dto.js';
import { KycService, MAX_IMAGE_BYTES } from './kyc.service.js';
import type { KycImageKind, UploadedImage } from './schemas/kyc-record.schema.js';

type Uploaded = Partial<Record<KycImageKind, UploadedImage[]>>;

const uploadInterceptor = (kinds: KycImageKind[]) =>
  FileFieldsInterceptor(
    kinds.map((name) => ({ maxCount: 1, name })),
    // A little over the limit so the service can answer with a clear kyc_image_too_large.
    { limits: { fileSize: MAX_IMAGE_BYTES + 1, files: kinds.length, fields: 0 } },
  );

const firstOf = (files: Uploaded | undefined) =>
  Object.fromEntries(Object.entries(files ?? {}).map(([kind, list]) => [kind, list?.[0]])) as Partial<
    Record<KycImageKind, UploadedImage>
  >;

/** The shop owner's Aadhaar KYC. */
@ApiTags('kyc')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller('shops/me/kyc')
export class ShopKycController {
  constructor(private readonly kyc: KycService) {}

  @Get()
  @ApiOperation({ summary: 'KYC status: none, pending_review, verified or rejected (with the reason)' })
  status(@CurrentShopId() shopId: string) {
    return this.kyc.status('shop', shopId);
  }

  @Post()
  @HttpCode(200)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: KycUploadDto })
  @ApiOperation({ summary: 'Send Aadhaar front, back and a selfie (JPEG/PNG/WebP, max 4 MB each)' })
  @UseInterceptors(uploadInterceptor(['front', 'back', 'selfie']))
  submit(@CurrentShopId() shopId: string, @UploadedFiles() files: Uploaded) {
    return this.kyc.submit('shop', shopId, firstOf(files));
  }
}

/** The customer's Aadhaar KYC. */
@ApiTags('kyc')
@ApiBearerAuth('customer-token')
@UseGuards(CustomerJwtAuthGuard)
@Controller('customer/kyc')
export class CustomerKycController {
  constructor(private readonly kyc: KycService) {}

  @Get()
  @ApiOperation({ summary: 'KYC status: none, pending_review, verified or rejected (with the reason)' })
  status(@CurrentCustomerAccountId() accountId: string) {
    return this.kyc.status('customer', accountId);
  }

  @Post()
  @HttpCode(200)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: KycUploadDto })
  @ApiOperation({ summary: 'Send Aadhaar front, back and a selfie (JPEG/PNG/WebP, max 4 MB each)' })
  @UseInterceptors(uploadInterceptor(['front', 'back', 'selfie']))
  submit(@CurrentCustomerAccountId() accountId: string, @UploadedFiles() files: Uploaded) {
    return this.kyc.submit('customer', accountId, firstOf(files));
  }
}

/** Kaapy staff: the KYC review queue. */
@ApiTags('kaapy admin')
@ApiHeader({ name: 'x-admin-key', required: true })
@UseGuards(AdminKeyGuard)
@Controller('admin/kyc')
export class AdminKycController {
  constructor(private readonly kyc: KycService) {}

  @Get()
  @ApiOperation({ summary: 'KYC records (pending_review: oldest first)' })
  list(@Query() query: AdminKycQueryDto) {
    return this.kyc.adminList(query);
  }

  @Get('owner/:role/:ownerId')
  @ApiOperation({ summary: "A shop's or customer's KYC, or null" })
  forOwner(
    @Param('role', new ParseEnumPipe({ customer: 'customer', shop: 'shop' })) role: 'shop' | 'customer',
    @Param('ownerId') ownerId: string,
  ) {
    return this.kyc.adminForOwner(role, ownerId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One KYC with what was read, the checks, and image links that expire in 5 minutes' })
  detail(@Param('id') id: string) {
    return this.kyc.adminDetail(id);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve a KYC waiting for review' })
  approve(@Param('id') id: string) {
    return this.kyc.approve(id);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject a pending KYC or revoke a verified one (frees the Aadhaar, deletes the images)' })
  reject(@Param('id') id: string, @Body() dto: RejectKycDto) {
    return this.kyc.reject(id, dto.reason);
  }
}
