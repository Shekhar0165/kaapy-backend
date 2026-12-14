import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentCustomerAccountId, CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { AdminKeyGuard } from './admin-key.guard.js';
import { CashOutService } from './cash-out.service.js';
import {
  AdminCashOutDto,
  AdminCashOutQueryDto,
  AdminDebtQueryDto,
  AdminKaapyDebtDto,
  CustomerCreditDto,
  KaapyDebtDto,
  MarkPaidDto,
  RecordRepaymentDto,
} from './dto/credit.dto.js';
import { InterestService, type InterestRunResult } from './interest.service.js';

/** Customers: their Kaapy credit and what they owe Kaapy. */
@ApiTags('customer app')
@ApiBearerAuth('customer-token')
@ApiUnauthorizedResponse({ description: 'Missing, invalid or expired customer token' })
@UseGuards(CustomerJwtAuthGuard)
@Controller('customer/credit')
export class CustomerCreditController {
  constructor(private readonly cashOuts: CashOutService) {}

  @Get()
  @ApiOperation({ summary: 'Your Kaapy credit (off, on or blocked) and what you owe Kaapy' })
  @ApiOkResponse({ type: CustomerCreditDto })
  get(@CurrentCustomerAccountId() accountId: string): Promise<CustomerCreditDto> {
    return this.cashOuts.customerCredit(accountId);
  }

  @Post('turn-on')
  @HttpCode(200)
  @ApiOperation({ summary: 'Turn on Kaapy credit, agreeing to its terms (2% a month from the 1st)' })
  @ApiOkResponse({ type: CustomerCreditDto })
  turnOn(@CurrentCustomerAccountId() accountId: string): Promise<CustomerCreditDto> {
    return this.cashOuts.turnOnCredit(accountId);
  }
}

/** Kaapy staff: pay cash-outs, record customers' repayments, run interest. */
@ApiTags('kaapy admin')
@ApiHeader({ name: 'x-admin-key', required: true })
@UseGuards(AdminKeyGuard)
@Controller('admin')
export class AdminCreditController {
  constructor(
    private readonly cashOuts: CashOutService,
    private readonly interest: InterestService,
  ) {}

  @Get('cash-outs')
  @ApiOperation({ summary: 'Cash-outs to pay, soonest due first' })
  @ApiOkResponse({ type: [AdminCashOutDto] })
  cashOutList(@Query() query: AdminCashOutQueryDto): Promise<AdminCashOutDto[]> {
    return this.cashOuts.adminCashOuts(query.status);
  }

  @Post('cash-outs/:id/paid')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark a cash-out paid, with the payment reference' })
  @ApiOkResponse({ type: AdminCashOutDto })
  markPaid(@Param('id') id: string, @Body() dto: MarkPaidDto): Promise<AdminCashOutDto> {
    return this.cashOuts.markPaid(id, dto.reference);
  }

  @Get('kaapy-debts')
  @ApiOperation({ summary: 'What customers owe Kaapy after cash-outs' })
  @ApiOkResponse({ type: [AdminKaapyDebtDto] })
  debts(@Query() query: AdminDebtQueryDto): Promise<AdminKaapyDebtDto[]> {
    return this.cashOuts.adminDebts(query.status);
  }

  @Post('kaapy-debts/:id/repayments')
  @HttpCode(200)
  @ApiOperation({ summary: "Record a customer's payment to Kaapy (unblocks them when all is paid)" })
  @ApiOkResponse({ type: KaapyDebtDto })
  repay(@Param('id') id: string, @Body() dto: RecordRepaymentDto): Promise<KaapyDebtDto> {
    return this.cashOuts.recordRepayment(id, dto.amount, dto.reference);
  }

  @Post('interest/run')
  @HttpCode(200)
  @ApiOperation({ summary: "Charge this month's interest now if it hasn't run yet (it also runs on its own)" })
  runInterest(): Promise<InterestRunResult> {
    return this.interest.runDue();
  }
}
