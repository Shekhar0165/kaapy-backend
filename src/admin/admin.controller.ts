import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminKeyGuard } from '../credit/admin-key.guard.js';
import {
  AdminCustomerQueryDto,
  AdminShopQueryDto,
  AdminTransactionQueryDto,
  CreditLimitDto,
  SuspendDto,
} from './admin.dto.js';
import { AdminPaymentQueryDto } from '../payments/dto/payments.dto.js';
import { AdminService } from './admin.service.js';
import { RecordDetailsService } from '../history/record-details.service.js';

/** Kaapy staff (admin panel): overview, shops, customers, transactions and account actions. */
@ApiTags('kaapy admin')
@ApiHeader({ name: 'x-admin-key', required: true })
@UseGuards(AdminKeyGuard)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly records: RecordDetailsService,
  ) {}

  @Get('records/:ref')
  @ApiOperation({
    summary: 'Any record (entry, online payment, withdrawal, cash-out) by its ref, with shopId/customerId/accountId for linking',
  })
  record(@Param('ref') ref: string) {
    return this.records.details(ref, { kind: 'admin' });
  }

  @Get('overview')
  @ApiOperation({ summary: 'Dashboard numbers: counts, money, credit, last 30 days, top shops, recent entries' })
  overview() {
    return this.admin.overview();
  }

  @Get('shops')
  @ApiOperation({ summary: 'Shops with their khatas, money owed to them, gave/got totals' })
  shops(@Query() query: AdminShopQueryDto) {
    return this.admin.shops(query);
  }

  @Get('shops/:id')
  @ApiOperation({ summary: 'One shop: numbers, khatas, latest entries, cash-outs, last 30 days' })
  shop(@Param('id') id: string) {
    return this.admin.shop(id);
  }

  @Post('shops/:id/suspend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Suspend a shop: logged out everywhere, cannot log in' })
  suspendShop(@Param('id') id: string, @Body() dto: SuspendDto) {
    return this.admin.suspendShop(id, dto.reason);
  }

  @Post('shops/:id/unsuspend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Lift a shop suspension' })
  unsuspendShop(@Param('id') id: string) {
    return this.admin.unsuspendShop(id);
  }

  @Get('customers')
  @ApiOperation({ summary: 'Customer-app accounts with Kaapy credit, khatas and Kaapy debt' })
  customers(@Query() query: AdminCustomerQueryDto) {
    return this.admin.customers(query);
  }

  @Get('customers/:id')
  @ApiOperation({ summary: 'One customer: credit, khatas at every shop, Kaapy debts, latest entries' })
  customer(@Param('id') id: string) {
    return this.admin.customer(id);
  }

  @Patch('customers/:id/credit-limit')
  @ApiOperation({ summary: "Change a customer's Kaapy credit limit (paise)" })
  setCreditLimit(@Param('id') id: string, @Body() dto: CreditLimitDto) {
    return this.admin.setCreditLimit(id, dto.limit);
  }

  @Post('customers/:id/suspend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Suspend a customer: logged out, cannot log in, Kaapy credit blocked' })
  suspendCustomer(@Param('id') id: string, @Body() dto: SuspendDto) {
    return this.admin.suspendCustomer(id, dto.reason);
  }

  @Post('customers/:id/unsuspend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Lift a customer suspension' })
  unsuspendCustomer(@Param('id') id: string) {
    return this.admin.unsuspendCustomer(id);
  }

  @Get('payments')
  @ApiOperation({ summary: 'Online (Razorpay) payments and how each was split' })
  paymentList(@Query() query: AdminPaymentQueryDto) {
    return this.admin.paymentList(query);
  }

  @Get('transactions')
  @ApiOperation({ summary: 'Every ledger entry, filtered and paged, with gave/got totals for the filter' })
  transactions(@Query() query: AdminTransactionQueryDto) {
    return this.admin.transactions(query);
  }
}
