import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { AdminKeyGuard } from '../credit/admin-key.guard.js';
import { CurrentCustomerAccountId, CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { CurrentShopId } from '../shop/current-shop.decorator.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import { ComplaintsService } from './complaints.service.js';
import {
  AdminComplaintQueryDto,
  ComplaintCursorQueryDto,
  ComplaintReplyDto,
  CreateCustomerComplaintDto,
  CreateShopComplaintDto,
  HandleComplaintDto,
  ShopComplaintQueryDto,
} from './dto/complaints.dto.js';

const REF_PARAM = { description: 'CP-XXXX-XXXX (any case; dashes and spaces optional)', example: 'CP-7XK2-9M4Q', name: 'ref' };

@ApiTags('complaints')
@ApiBearerAuth('access-token')
@UseGuards(CustomerJwtAuthGuard)
@Controller('customer/complaints')
export class CustomerComplaintsController {
  constructor(private readonly complaints: ComplaintsService) {}

  @Post()
  @ApiOperation({ summary: 'Complain about one of your records, to the shop (khata entries only) or to Kaapy' })
  @ApiNotFoundResponse({ description: "No such record, or not this customer's" })
  @ApiBadRequestResponse({ description: 'complaint_not_allowed' })
  @ApiConflictResponse({ description: 'complaint_exists, with complaintRef' })
  @ApiTooManyRequestsResponse({ description: 'complaint_limit (5 a day)' })
  create(@CurrentCustomerAccountId() accountId: string, @Body() dto: CreateCustomerComplaintDto) {
    return this.complaints.createForCustomer(accountId, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Your complaints, newest first' })
  list(@CurrentCustomerAccountId() accountId: string, @Query() query: ComplaintCursorQueryDto) {
    return this.complaints.listForCustomer(accountId, query);
  }

  @Get(':ref')
  @ApiParam(REF_PARAM)
  @ApiNotFoundResponse()
  get(@CurrentCustomerAccountId() accountId: string, @Param('ref') ref: string) {
    return this.complaints.getForCustomer(accountId, ref);
  }

  @Post(':ref/replies')
  @HttpCode(200)
  @ApiParam(REF_PARAM)
  @ApiOperation({ summary: 'Add a follow-up to your open complaint' })
  @ApiConflictResponse({ description: 'complaint_closed' })
  reply(@CurrentCustomerAccountId() accountId: string, @Param('ref') ref: string, @Body() dto: ComplaintReplyDto) {
    return this.complaints.replyAsCustomer(accountId, ref, dto.text);
  }

  @Post(':ref/escalate')
  @ApiParam(REF_PARAM)
  @ApiOperation({ summary: 'Send your complaint to the shop on to Kaapy (a new complaint, linked)' })
  @ApiBadRequestResponse({ description: 'complaint_not_allowed (not sent to a shop)' })
  @ApiConflictResponse({ description: 'complaint_escalated or complaint_exists, with complaintRef' })
  escalate(@CurrentCustomerAccountId() accountId: string, @Param('ref') ref: string) {
    return this.complaints.escalate(accountId, ref);
  }
}

@ApiTags('complaints')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller('shops/me/complaints')
export class ShopComplaintsController {
  constructor(private readonly complaints: ComplaintsService) {}

  @Post()
  @ApiOperation({ summary: 'Complain to Kaapy about one of your records (not your own gave/got entries)' })
  @ApiNotFoundResponse({ description: "No such record, or not this shop's" })
  @ApiBadRequestResponse({ description: 'complaint_not_allowed' })
  @ApiConflictResponse({ description: 'complaint_exists, with complaintRef' })
  @ApiTooManyRequestsResponse({ description: 'complaint_limit (5 a day)' })
  create(@CurrentShopId() shopId: string, @Body() dto: CreateShopComplaintDto) {
    return this.complaints.createForShop(shopId, dto);
  }

  @Get()
  @ApiOperation({ summary: 'mine: complaints the shop raised; received: customers complaining to the shop' })
  list(@CurrentShopId() shopId: string, @Query() query: ShopComplaintQueryDto) {
    return this.complaints.listForShop(shopId, query.box ?? 'received', query);
  }

  @Get('counts')
  @ApiOperation({ summary: 'Badge: open or in-review complaints customers sent to the shop' })
  counts(@CurrentShopId() shopId: string) {
    return this.complaints.shopCounts(shopId);
  }

  @Get(':ref')
  @ApiParam(REF_PARAM)
  @ApiNotFoundResponse()
  get(@CurrentShopId() shopId: string, @Param('ref') ref: string) {
    return this.complaints.getForShop(shopId, ref);
  }

  @Post(':ref/replies')
  @HttpCode(200)
  @ApiParam(REF_PARAM)
  @ApiOperation({ summary: "Answer a customer's complaint: reply and/or set in_review, resolved, rejected" })
  @ApiBadRequestResponse({ description: 'reply_required' })
  @ApiForbiddenResponse({ description: 'complaint_read_only (sent to Kaapy)' })
  @ApiConflictResponse({ description: 'complaint_closed' })
  reply(@CurrentShopId() shopId: string, @Param('ref') ref: string, @Body() dto: HandleComplaintDto) {
    return this.complaints.handleAsShop(shopId, ref, dto);
  }
}

@ApiTags('kaapy admin')
@ApiHeader({ name: 'x-admin-key', required: true })
@UseGuards(AdminKeyGuard)
@Controller('admin/complaints')
export class AdminComplaintsController {
  constructor(private readonly complaints: ComplaintsService) {}

  @Get()
  @ApiOperation({ summary: 'Every complaint, filtered and paged, newest first' })
  list(@Query() query: AdminComplaintQueryDto) {
    return this.complaints.adminList(query);
  }

  @Get('counts')
  @ApiOperation({ summary: 'Badges: open or in-review complaints sent to Kaapy and to shops' })
  counts() {
    return this.complaints.adminCounts();
  }

  @Get(':ref')
  @ApiParam(REF_PARAM)
  @ApiOperation({ summary: 'One complaint, with the record, names and the escalation chain' })
  get(@Param('ref') ref: string) {
    return this.complaints.adminGet(ref);
  }

  @Post(':ref/replies')
  @HttpCode(200)
  @ApiParam(REF_PARAM)
  @ApiOperation({ summary: 'Answer a complaint sent to Kaapy: reply and/or set in_review, resolved, rejected' })
  @ApiBadRequestResponse({ description: 'reply_required' })
  @ApiForbiddenResponse({ description: 'complaint_read_only (sent to a shop)' })
  @ApiConflictResponse({ description: 'complaint_closed' })
  reply(@Param('ref') ref: string, @Body() dto: HandleComplaintDto) {
    return this.complaints.handleAsAdmin(ref, dto);
  }
}
