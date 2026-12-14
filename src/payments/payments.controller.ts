import { Body, Controller, Get, Headers, HttpCode, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AdminKeyGuard } from '../credit/admin-key.guard.js';
import { CurrentCustomerAccountId, CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { CurrentShopId } from '../shop/current-shop.decorator.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import {
  AdminWithdrawalQueryDto,
  CreatePaymentOrderDto,
  CreateWithdrawalDto,
  SaveBankDetailsDto,
  VerifyPaymentDto,
  WithdrawalFailedDto,
  WithdrawalPaidDto,
} from './dto/payments.dto.js';
import { PaymentsService } from './payments.service.js';
import { WithdrawalsService } from './withdrawals.service.js';

/** Customers paying Kaapy online (Razorpay). */
@ApiTags('customer payments')
@ApiBearerAuth('access-token')
@UseGuards(CustomerJwtAuthGuard)
@Controller('customer/payments')
export class CustomerPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get('summary')
  @ApiOperation({ summary: 'What they owe (Kaapy, then shops oldest first), their Kaapy wallet, whether online payment is on' })
  summary(@CurrentCustomerAccountId() accountId: string) {
    return this.payments.summary(accountId);
  }

  @Post('order')
  @ApiOperation({ summary: 'Start a payment: a Razorpay order for the checkout' })
  order(@CurrentCustomerAccountId() accountId: string, @Body() dto: CreatePaymentOrderDto) {
    return this.payments.createOrder(accountId, dto.amount);
  }

  @Post('verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Finish a payment: check the checkout signature, then split it (Kaapy debt, shops, wallet)' })
  verify(@CurrentCustomerAccountId() accountId: string, @Body() dto: VerifyPaymentDto) {
    return this.payments.verify(accountId, dto.orderId, dto.razorpayPaymentId, dto.signature);
  }

  @Get()
  @ApiOperation({ summary: 'Their online payments, newest first' })
  history(@CurrentCustomerAccountId() accountId: string) {
    return this.payments.history(accountId);
  }
}

/** Razorpay calls this; the signature (RAZORPAY_WEBHOOK_SECRET) is the only auth. */
@Controller('razorpay')
export class RazorpayWebhookController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('webhook')
  @HttpCode(200)
  @ApiExcludeEndpoint()
  webhook(@Req() request: RawBodyRequest<Request>, @Headers('x-razorpay-signature') signature?: string) {
    return this.payments.handleWebhook(request.rawBody, signature);
  }
}

/** The shop's bank account, Kaapy balance and withdrawals. */
@ApiTags('shop withdrawals')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller()
export class ShopWithdrawalsController {
  constructor(private readonly withdrawals: WithdrawalsService) {}

  @Get('banks/ifsc/:ifsc')
  @ApiOperation({ summary: 'Bank, branch and city for an IFSC code' })
  ifsc(@Param('ifsc') ifsc: string) {
    return this.withdrawals.lookupIfsc(ifsc);
  }

  @Get('shops/me/bank')
  @ApiOperation({ summary: 'The bank account for withdrawals (account number: last 4 digits only), or null' })
  bank(@CurrentShopId() shopId: string) {
    return this.withdrawals.bank(shopId);
  }

  @Put('shops/me/bank')
  @ApiOperation({ summary: 'Save the bank account (bank and branch are filled in from the IFSC)' })
  saveBank(@CurrentShopId() shopId: string, @Body() dto: SaveBankDetailsDto) {
    return this.withdrawals.saveBank(shopId, dto);
  }

  @Get('shops/me/withdrawals')
  @ApiOperation({ summary: 'Kaapy balance, fees owed, what a withdrawal sends now, and past withdrawals' })
  summary(@CurrentShopId() shopId: string) {
    return this.withdrawals.summary(shopId);
  }

  @Post('shops/me/withdrawals')
  @ApiOperation({ summary: 'Withdraw to the bank account: Kaapy sends it within 24 hours' })
  async withdraw(@CurrentShopId() shopId: string, @Body() dto: CreateWithdrawalDto, @Res({ passthrough: true }) response: Response) {
    const { withdrawal, created } = await this.withdrawals.withdraw(shopId, dto.amount, dto.clientRequestId);
    response.status(created ? 201 : 200);
    return withdrawal;
  }
}

/** Kaapy staff: send withdrawals and see online payments. */
@ApiTags('kaapy admin')
@ApiHeader({ name: 'x-admin-key', required: true })
@UseGuards(AdminKeyGuard)
@Controller('admin')
export class AdminPaymentsController {
  constructor(private readonly withdrawals: WithdrawalsService) {}

  @Get('withdrawals')
  @ApiOperation({ summary: 'Withdrawals with the full bank details (pending: soonest due first)' })
  list(@Query() query: AdminWithdrawalQueryDto) {
    return this.withdrawals.adminList(query.status);
  }

  @Post('withdrawals/:id/paid')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark a withdrawal paid, with the bank transfer reference' })
  paid(@Param('id') id: string, @Body() dto: WithdrawalPaidDto) {
    return this.withdrawals.markPaid(id, dto.reference);
  }

  @Post('withdrawals/:id/failed')
  @HttpCode(200)
  @ApiOperation({ summary: "Mark a withdrawal failed: the amount goes back to the shop's Kaapy balance" })
  failed(@Param('id') id: string, @Body() dto: WithdrawalFailedDto) {
    return this.withdrawals.markFailed(id, dto.reason);
  }
}
