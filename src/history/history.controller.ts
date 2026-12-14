import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CurrentCustomerAccountId, CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { CurrentShopId } from '../shop/current-shop.decorator.js';
import { JwtAuthGuard } from '../shop/jwt-auth.guard.js';
import {
  CUSTOMER_HISTORY_FILTERS,
  type CustomerHistoryFilter,
  HistoryService,
  SHOP_HISTORY_FILTERS,
  type ShopHistoryFilter,
} from './history.service.js';

class HistoryPageQuery {
  @ApiPropertyOptional({ description: 'nextCursor from the previous page' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @ApiPropertyOptional({ default: 30, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

class ShopHistoryQuery extends HistoryPageQuery {
  @ApiPropertyOptional({ enum: SHOP_HISTORY_FILTERS, default: 'all' })
  @IsOptional()
  @IsIn(SHOP_HISTORY_FILTERS)
  filter?: ShopHistoryFilter;
}

class CustomerHistoryQuery extends HistoryPageQuery {
  @ApiPropertyOptional({ enum: CUSTOMER_HISTORY_FILTERS, default: 'all' })
  @IsOptional()
  @IsIn(CUSTOMER_HISTORY_FILTERS)
  filter?: CustomerHistoryFilter;
}

@ApiTags('history')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller('shops/me/history')
export class ShopHistoryController {
  constructor(private readonly history: HistoryService) {}

  @Get()
  @ApiOperation({ summary: "The shop's History tab: its entries (every customer), withdrawals and cash-outs, newest first" })
  list(@CurrentShopId() shopId: string, @Query() query: ShopHistoryQuery) {
    return this.history.shop(shopId, query.filter, query.cursor, query.limit);
  }
}

@ApiTags('history')
@ApiBearerAuth('access-token')
@UseGuards(CustomerJwtAuthGuard)
@Controller('customer/history')
export class CustomerHistoryController {
  constructor(private readonly history: HistoryService) {}

  @Get()
  @ApiOperation({ summary: "The customer's History tab: their entries at every shop and online payments, newest first" })
  list(@CurrentCustomerAccountId() accountId: string, @Query() query: CustomerHistoryQuery) {
    return this.history.customer(accountId, query.filter, query.cursor, query.limit);
  }
}
