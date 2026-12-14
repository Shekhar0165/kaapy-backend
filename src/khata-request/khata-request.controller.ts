import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentCustomerAccountId, CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { CurrentShopId } from '../shop/current-shop.decorator.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import {
  AcceptedKhataRequestDto,
  AcceptKhataRequestDto,
  KhataRequestOutcomeDto,
  ListKhataRequestsQueryDto,
  ScanShopQrDto,
  ShopKhataRequestDto,
  ShopKhataRequestListDto,
  ShopQrDto,
} from './dto/khata-request.dto.js';
import { KhataRequestService } from './khata-request.service.js';

/** Customers asking shops for a khata: by scanning the shop's QR code or from its page. */
@ApiTags('customer app')
@ApiBearerAuth('customer-token')
@ApiUnauthorizedResponse({ description: 'Missing, invalid or expired customer token' })
@UseGuards(CustomerJwtAuthGuard)
@Controller('customer')
export class CustomerKhataRequestController {
  constructor(private readonly requests: KhataRequestService) {}

  @Post('khata-requests/qr')
  @HttpCode(200)
  @ApiOperation({ summary: "Scanned a shop's QR code: ask that shop to open a khata for you" })
  @ApiOkResponse({ type: KhataRequestOutcomeDto })
  @ApiBadRequestResponse({ description: 'phone_required: add and confirm your mobile number first' })
  @ApiNotFoundResponse({ description: 'unknown_qr: not a Kaapy shop QR code' })
  @ApiTooManyRequestsResponse({ description: 'request_limit: 3 requests a day (India time)' })
  scan(@CurrentCustomerAccountId() accountId: string, @Body() dto: ScanShopQrDto): Promise<KhataRequestOutcomeDto> {
    return this.requests.requestByQr(accountId, dto.qr);
  }

  @Post('shops/:id/khata-request')
  @HttpCode(200)
  @ApiOperation({ summary: 'Ask this shop to open a khata for you' })
  @ApiOkResponse({ type: KhataRequestOutcomeDto })
  @ApiBadRequestResponse({ description: 'phone_required: add and confirm your mobile number first' })
  @ApiNotFoundResponse({ description: 'No such shop' })
  @ApiTooManyRequestsResponse({ description: 'request_limit: 3 requests a day (India time)' })
  request(@CurrentCustomerAccountId() accountId: string, @Param('id') shopId: string): Promise<KhataRequestOutcomeDto> {
    return this.requests.request(accountId, shopId, 'app');
  }
}

/** The shop's QR code and its inbox of khata requests. */
@ApiTags('khata requests')
@ApiBearerAuth('access-token')
@ApiUnauthorizedResponse({ description: 'Missing, invalid, expired or revoked access token' })
@UseGuards(JwtAuthGuard)
@Controller()
export class ShopKhataRequestController {
  constructor(private readonly requests: KhataRequestService) {}

  @Get('shops/me/qr')
  @ApiOperation({ summary: "The shop's QR code; customers scan it to ask for a khata" })
  @ApiOkResponse({ type: ShopQrDto })
  qr(@CurrentShopId() shopId: string): Promise<ShopQrDto> {
    return this.requests.getShopQr(shopId);
  }

  @Get('khata-requests')
  @ApiOperation({ summary: 'Khata requests from customers, newest first (pending by default)' })
  @ApiOkResponse({ type: ShopKhataRequestListDto })
  list(@CurrentShopId() shopId: string, @Query() query: ListKhataRequestsQueryDto): Promise<ShopKhataRequestListDto> {
    return this.requests.listForShop(shopId, query.status);
  }

  @Post('khata-requests/:id/accept')
  @HttpCode(200)
  @ApiOperation({ summary: 'Accept: opens the khata and tells the customer' })
  @ApiOkResponse({ type: AcceptedKhataRequestDto })
  @ApiBadRequestResponse({ description: 'name_required: the customer has no name; send one' })
  @ApiNotFoundResponse({ description: 'No such request at this shop' })
  @ApiConflictResponse({ description: 'request_closed: already accepted or declined' })
  accept(
    @CurrentShopId() shopId: string,
    @Param('id') id: string,
    @Body() dto: AcceptKhataRequestDto,
  ): Promise<AcceptedKhataRequestDto> {
    return this.requests.accept(shopId, id, dto);
  }

  @Post('khata-requests/:id/decline')
  @HttpCode(200)
  @ApiOperation({ summary: 'Decline the request (the customer may ask again)' })
  @ApiOkResponse({ type: ShopKhataRequestDto })
  @ApiNotFoundResponse({ description: 'No such request at this shop' })
  @ApiConflictResponse({ description: 'request_closed: already accepted or declined' })
  decline(@CurrentShopId() shopId: string, @Param('id') id: string): Promise<ShopKhataRequestDto> {
    return this.requests.decline(shopId, id);
  }
}
