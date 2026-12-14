import { Body, Controller, HttpCode, Ip, Post } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CustomerAuthService } from './customer-auth.service.js';
import {
  CustomerCodeSentDto,
  CustomerEmailDto,
  CustomerGoogleLoginDto,
  CustomerLoginDto,
  CustomerLogoutDto,
  CustomerRefreshDto,
  CustomerRefreshResponseDto,
  CustomerRegisterDto,
  CustomerResetPasswordDto,
  CustomerTokensDto,
  CustomerVerifyEmailDto,
} from './dto/customer-app.dto.js';

@ApiTags('customer-auth')
@Controller('customer-auth')
export class CustomerAuthController {
  constructor(private readonly authService: CustomerAuthService) {}

  @Post('google')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Sign in a customer with Continue with Google',
    description:
      'Creates the account on first sign-in (or signs in to the password account with that email). ' +
      'Khatas appear once the customer adds and verifies a ' +
      'phone number (POST /customer/me/phone). Customer tokens never work on shop routes.',
  })
  @ApiOkResponse({ type: CustomerTokensDto })
  @ApiUnauthorizedResponse({ description: 'The Google ID token is invalid, expired, or its email is not verified' })
  loginWithGoogle(@Body() dto: CustomerGoogleLoginDto): Promise<CustomerTokensDto> {
    return this.authService.loginWithGoogle(dto);
  }

  @Post('register')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Start an email + password sign-up: emails a 6-digit code',
    description: 'The account is created only when the code is confirmed (POST /customer-auth/verify-email).',
  })
  @ApiOkResponse({ type: CustomerCodeSentDto })
  @ApiConflictResponse({ description: 'account_exists_password or account_exists_google' })
  @ApiTooManyRequestsResponse({ description: 'too_many_requests, or resend_cooldown with retryAfterSeconds' })
  @ApiServiceUnavailableResponse({ description: 'email_send_failed' })
  register(@Body() dto: CustomerRegisterDto, @Ip() ip: string): Promise<CustomerCodeSentDto> {
    return this.authService.register(dto, ip);
  }

  @Post('resend-verification')
  @HttpCode(200)
  @ApiOperation({ summary: 'Email a new sign-up code (same answer for every email)' })
  @ApiOkResponse({ type: CustomerCodeSentDto })
  @ApiTooManyRequestsResponse({ description: 'too_many_requests, or resend_cooldown with retryAfterSeconds' })
  resendVerification(@Body() dto: CustomerEmailDto, @Ip() ip: string): Promise<CustomerCodeSentDto> {
    return this.authService.resendSignupCode(dto, ip);
  }

  @Post('verify-email')
  @HttpCode(200)
  @ApiOperation({ summary: 'Confirm the sign-up code: creates the account and signs it in' })
  @ApiOkResponse({ type: CustomerTokensDto })
  @ApiBadRequestResponse({ description: 'invalid_code, code_expired or too_many_attempts' })
  @ApiConflictResponse({ description: 'account_exists_password' })
  @ApiTooManyRequestsResponse({ description: 'too_many_requests' })
  verifyEmail(@Body() dto: CustomerVerifyEmailDto, @Ip() ip: string): Promise<CustomerTokensDto> {
    return this.authService.verifyEmail(dto, ip);
  }

  @Post('login')
  @HttpCode(200)
  @ApiOperation({ summary: 'Log in with email and password' })
  @ApiOkResponse({ type: CustomerTokensDto })
  @ApiUnauthorizedResponse({ description: 'Wrong email or password, or too many tries (30 minutes)' })
  login(@Body() dto: CustomerLoginDto): Promise<CustomerTokensDto> {
    return this.authService.login(dto);
  }

  @Post('forgot-password')
  @HttpCode(200)
  @ApiOperation({ summary: 'Email a password reset code (same answer for every email)' })
  @ApiOkResponse({ type: CustomerCodeSentDto })
  @ApiTooManyRequestsResponse({ description: 'too_many_requests, or resend_cooldown with retryAfterSeconds' })
  forgotPassword(@Body() dto: CustomerEmailDto, @Ip() ip: string): Promise<CustomerCodeSentDto> {
    return this.authService.forgotPassword(dto, ip);
  }

  @Post('reset-password')
  @HttpCode(200)
  @ApiOperation({ summary: 'Set a new password with the emailed reset code' })
  @ApiBadRequestResponse({ description: 'invalid_code, code_expired or too_many_attempts' })
  resetPassword(@Body() dto: CustomerResetPasswordDto, @Ip() ip: string): Promise<{ message: string }> {
    return this.authService.resetPassword(dto, ip);
  }

  @Post('refresh-token')
  @HttpCode(200)
  @ApiOperation({ summary: 'Trade a customer refresh token for a new pair (each refresh token works once)' })
  @ApiOkResponse({ type: CustomerRefreshResponseDto })
  @ApiUnauthorizedResponse({ description: 'Invalid, expired or already used refresh token' })
  refresh(@Body() dto: CustomerRefreshDto): Promise<CustomerRefreshResponseDto> {
    return this.authService.refresh(dto);
  }

  @Post('logout')
  @HttpCode(200)
  @ApiOperation({ summary: "Log out: revokes the refresh token and stops this phone's push notifications" })
  logout(@Body() dto: CustomerLogoutDto): Promise<{ message: string }> {
    return this.authService.logout(dto);
  }
}
