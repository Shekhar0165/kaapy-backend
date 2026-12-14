import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CustomerAppService } from './customer-app.service.js';
import { CustomerShopsService } from './customer-shops.service.js';
import { CurrentCustomerAccountId, CustomerJwtAuthGuard } from './customer-jwt.guard.js';
import {
  CursorQueryDto,
  CustomerNotificationListDto,
  CustomerProfileDto,
  CustomerShopDetailDto,
  CustomerShopListDto,
  KhataEntriesDto,
  ListCustomerShopsQueryDto,
  SetCustomerLocationDto,
  KhataListDto,
  MarkNotificationsReadDto,
  RegisterDeviceDto,
  TestPhoneCodeDto,
  TestPhoneCodeSentDto,
  TestPhoneConfirmDto,
  UnreadCountDto,
  UnregisterDeviceDto,
  UpdateCustomerProfileDto,
  VerifyPhoneDto,
} from './dto/customer-app.dto.js';

// Every route acts on the signed-in customer's own data only.
@ApiTags('customer')
@ApiBearerAuth('access-token')
@ApiUnauthorizedResponse({ description: 'Missing, invalid or expired customer access token' })
@UseGuards(CustomerJwtAuthGuard)
@Controller('customer')
export class CustomerAppController {
  constructor(
    private readonly service: CustomerAppService,
    private readonly shops: CustomerShopsService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: "The signed-in customer's profile" })
  @ApiOkResponse({ type: CustomerProfileDto })
  getMe(@CurrentCustomerAccountId() accountId: string): Promise<CustomerProfileDto> {
    return this.service.getProfile(accountId);
  }

  @Patch('me')
  @ApiOperation({ summary: 'Change name or app language' })
  @ApiOkResponse({ type: CustomerProfileDto })
  updateMe(
    @CurrentCustomerAccountId() accountId: string,
    @Body() dto: UpdateCustomerProfileDto,
  ): Promise<CustomerProfileDto> {
    return this.service.updateProfile(accountId, dto);
  }

  @Post('me/phone')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Add or change your phone number, verified by an SMS code',
    description:
      'Send the Firebase ID token of a completed phone-number check. Khatas saved under that ' +
      'number at any shop then appear, and new entries are pushed to you.',
  })
  @ApiOkResponse({ type: CustomerProfileDto })
  @ApiBadRequestResponse({ description: 'unsupported_phone: not an Indian mobile number' })
  @ApiConflictResponse({ description: 'phone_in_use: another customer account has this number' })
  @ApiServiceUnavailableResponse({ description: 'phone_verification_unavailable: Firebase is not configured' })
  verifyPhone(@CurrentCustomerAccountId() accountId: string, @Body() dto: VerifyPhoneDto): Promise<CustomerProfileDto> {
    return this.service.verifyPhone(accountId, dto);
  }

  @Post('me/phone/test-code')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Testing only: ask to confirm a number with the fixed test code (no SMS is sent)',
    description: 'Works only while the server has CUSTOMER_PHONE_TEST_OTP set.',
  })
  @ApiOkResponse({ type: TestPhoneCodeSentDto })
  @ApiBadRequestResponse({ description: 'unsupported_phone' })
  @ApiServiceUnavailableResponse({ description: 'phone_verification_unavailable: test mode is off' })
  startTestPhoneCode(
    @CurrentCustomerAccountId() accountId: string,
    @Body() dto: TestPhoneCodeDto,
  ): Promise<TestPhoneCodeSentDto> {
    return this.service.startTestPhoneCode(accountId, dto);
  }

  @Post('me/phone/test-confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Testing only: confirm the number with the fixed test code' })
  @ApiOkResponse({ type: CustomerProfileDto })
  @ApiBadRequestResponse({ description: 'invalid_code, code_expired, too_many_attempts or unsupported_phone' })
  @ApiConflictResponse({ description: 'phone_in_use: another customer account has this number' })
  @ApiServiceUnavailableResponse({ description: 'phone_verification_unavailable: test mode is off' })
  confirmTestPhoneCode(
    @CurrentCustomerAccountId() accountId: string,
    @Body() dto: TestPhoneConfirmDto,
  ): Promise<CustomerProfileDto> {
    return this.service.confirmTestPhoneCode(accountId, dto);
  }

  @Delete('me/phone')
  @ApiOperation({ summary: 'Remove your phone number (your khatas stop showing)' })
  @ApiOkResponse({ type: CustomerProfileDto })
  removePhone(@CurrentCustomerAccountId() accountId: string): Promise<CustomerProfileDto> {
    return this.service.removePhone(accountId);
  }

  @Put('me/location')
  @ApiOperation({
    summary: 'Save the location you chose to share',
    description:
      'One GPS fix from the app (never tracked in the background). The area is looked up best effort; ' +
      'the coordinates are saved even when that fails. Optional, and removable with DELETE. No shop sees it.',
  })
  @ApiOkResponse({ type: CustomerProfileDto })
  @ApiBadRequestResponse({ description: 'Latitude, longitude or accuracy out of range' })
  @ApiTooManyRequestsResponse({ description: 'too_many_requests: more than 5 saves in a minute' })
  setLocation(
    @CurrentCustomerAccountId() accountId: string,
    @Body() dto: SetCustomerLocationDto,
  ): Promise<CustomerProfileDto> {
    return this.service.setLocation(accountId, dto);
  }

  @Delete('me/location')
  @ApiOperation({ summary: 'Remove your saved location' })
  @ApiOkResponse({ type: CustomerProfileDto })
  removeLocation(@CurrentCustomerAccountId() accountId: string): Promise<CustomerProfileDto> {
    return this.service.removeLocation(accountId);
  }

  @Get('shops')
  @ApiOperation({
    summary: 'Every Kaapy shop: nearest first from your saved location (A to Z without one), searchable by name',
    description: 'Shops without a map point come after the located ones. Rows show your khata balance there, if any.',
  })
  @ApiOkResponse({ type: CustomerShopListDto })
  @ApiBadRequestResponse({ description: 'Invalid search, page or limit' })
  listShops(
    @CurrentCustomerAccountId() accountId: string,
    @Query() query: ListCustomerShopsQueryDto,
  ): Promise<CustomerShopListDto> {
    return this.shops.list(accountId, query);
  }

  @Get('shops/:id')
  @ApiOperation({ summary: "A shop's page: name, address, distance from you, and your khata there (if any)" })
  @ApiOkResponse({ type: CustomerShopDetailDto })
  @ApiNotFoundResponse({ description: 'No such shop' })
  getShop(@CurrentCustomerAccountId() accountId: string, @Param('id') id: string): Promise<CustomerShopDetailDto> {
    return this.shops.get(accountId, id);
  }

  @Get('khatas')
  @ApiOperation({ summary: 'Every shop khata saved under your verified phone number, with totals (empty with needsPhone until you add one)' })
  @ApiOkResponse({ type: KhataListDto })
  listKhatas(@CurrentCustomerAccountId() accountId: string): Promise<KhataListDto> {
    return this.service.listKhatas(accountId);
  }

  @Get('khatas/:id/transactions')
  @ApiOperation({ summary: "One khata's entries, newest first" })
  @ApiOkResponse({ type: KhataEntriesDto })
  @ApiNotFoundResponse({ description: 'No such khata under your phone number' })
  listEntries(
    @CurrentCustomerAccountId() accountId: string,
    @Param('id') khataId: string,
    @Query() query: CursorQueryDto,
  ): Promise<KhataEntriesDto> {
    return this.service.listEntries(accountId, khataId, query);
  }

  @Post('devices')
  @HttpCode(204)
  @ApiOperation({ summary: "Register this phone's FCM token for push notifications" })
  @ApiNoContentResponse()
  registerDevice(@CurrentCustomerAccountId() accountId: string, @Body() dto: RegisterDeviceDto): Promise<void> {
    return this.service.registerDevice(accountId, dto);
  }

  @Delete('devices')
  @HttpCode(204)
  @ApiOperation({ summary: "Stop push notifications to this phone's FCM token" })
  @ApiNoContentResponse()
  unregisterDevice(
    @CurrentCustomerAccountId() accountId: string,
    @Body() dto: UnregisterDeviceDto,
  ): Promise<void> {
    return this.service.unregisterDevice(accountId, dto.token);
  }

  @Get('notifications')
  @ApiOperation({ summary: 'In-app notifications, newest first, with the unread count' })
  @ApiOkResponse({ type: CustomerNotificationListDto })
  listNotifications(
    @CurrentCustomerAccountId() accountId: string,
    @Query() query: CursorQueryDto,
  ): Promise<CustomerNotificationListDto> {
    return this.service.listNotifications(accountId, query);
  }

  @Post('notifications/read')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark notifications read (all of them when ids is left out)' })
  @ApiOkResponse({ type: UnreadCountDto })
  markRead(
    @CurrentCustomerAccountId() accountId: string,
    @Body() dto: MarkNotificationsReadDto,
  ): Promise<UnreadCountDto> {
    return this.service.markRead(accountId, dto);
  }
}
