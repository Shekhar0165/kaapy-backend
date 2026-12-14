import { Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminKeyGuard } from '../credit/admin-key.guard.js';
import { CurrentCustomerAccountId, CustomerJwtAuthGuard } from '../customer-app/customer-jwt.guard.js';
import { scoreAndLimitRules } from './limit.rules.js';
import { ScoreService } from './score.service.js';

@ApiTags('kaapy score')
@ApiBearerAuth('access-token')
@UseGuards(CustomerJwtAuthGuard)
@Controller('customer/score')
export class CustomerScoreController {
  constructor(private readonly scores: ScoreService) {}

  @Get()
  @ApiOperation({ summary: 'Their Kaapy score (0 to 100), this month’s statement, overdue state and history' })
  view(@CurrentCustomerAccountId() accountId: string) {
    return this.scores.view(accountId);
  }
}

@ApiTags('kaapy admin')
@ApiHeader({ name: 'x-admin-key', required: true })
@UseGuards(AdminKeyGuard)
@Controller('admin/scores')
export class AdminScoreController {
  constructor(private readonly scores: ScoreService) {}

  @Get('rules')
  @ApiOperation({ summary: 'Every Kaapy score and credit limit rule, live and planned, for the admin panel' })
  rules() {
    return scoreAndLimitRules();
  }

  @Post('run')
  @HttpCode(200)
  @ApiOperation({ summary: 'Run the monthly score review now if it is due (normally automatic), and check overdue customers' })
  async run() {
    const result = await this.scores.runDue();
    const recovered = await this.scores.sweepOverdue();
    return { period: result.period, recovered: result.recovered + recovered, reviewed: result.reviewed, statements: result.statements };
  }
}
