import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, type JwtSignOptions } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { Model } from 'mongoose';
import { EmailService } from '../auth/email.service.js';
import { hashPassword, verifyPassword } from '../auth/password.js';
import type { LanguageCode } from '../common/languages.js';
import { isMasterOtp } from '../common/master-otp.js';
import { RedisService } from '../redis/redis.service.js';
import type { CustomerAccessTokenPayload } from './customer-jwt.guard.js';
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
import { GoogleIdTokenVerifier } from './google-id-token.verifier.js';
import {
  CustomerAccount,
  CustomerAccountDocument,
  PHONE_INDEX_NAME,
} from './schemas/customer-account.schema.js';
import { DeviceToken, DeviceTokenDocument } from './schemas/device-token.schema.js';

const REFRESH_TTL = 30 * 24 * 60 * 60;
const DUPLICATE_KEY_ERROR = 11000;
/** An emailed sign-in code works for 10 minutes. */
const CODE_TTL = 600;
/** Wrong codes allowed for one emailed code before it is thrown away. */
const MAX_CODE_ATTEMPTS = 5;
/** Minimum time between two codes emailed to one address. */
const RESEND_COOLDOWN = 60;
/** Codes sent, per email and per IP, per hour. */
const SEND_WINDOW = 3600;
const MAX_SENDS_PER_WINDOW = 5;
/** Verify requests (right or wrong), per email and per IP, per hour. */
const MAX_VERIFY_REQUESTS_PER_WINDOW = 30;

/** Wrong passwords allowed per email before a 30-minute lock. */
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW = 1800;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const refreshKey = (token: string) => `customer-auth:refresh:${hash(token)}`;
/** Emails are hashed so a Redis key never holds an address. */
const emailKey = (email: string) => hash(email).slice(0, 32);

/** An emailed code is for confirming a new sign-up, or for resetting the password. */
type CodePurpose = 'signup' | 'reset';
const keys = {
  attempts: (purpose: CodePurpose, email: string) => `customer-auth:${purpose}-attempts:${emailKey(email)}`,
  code: (purpose: CodePurpose, email: string) => `customer-auth:${purpose}-code:${emailKey(email)}`,
  cooldown: (purpose: CodePurpose, email: string) => `customer-auth:${purpose}-cooldown:${emailKey(email)}`,
  loginAttempts: (email: string) => `customer-auth:login-attempts:${emailKey(email)}`,
  /** The sign-up waiting for its code: name, language and password hash (never the password). */
  pendingSignup: (email: string) => `customer-auth:signup-pending:${emailKey(email)}`,
  sendsByEmail: (email: string) => `customer-auth:code-sends:email:${emailKey(email)}`,
  sendsByIp: (ip: string) => `customer-auth:code-sends:ip:${ip}`,
  verifyByEmail: (email: string) => `customer-auth:code-verify:email:${emailKey(email)}`,
  verifyByIp: (ip: string) => `customer-auth:code-verify:ip:${ip}`,
};

type PendingSignup = { passwordHash: string; name: string | null; language: LanguageCode };

export type CustomerAuthErrorCode =
  | 'account_suspended'
  | 'account_exists_google'
  | 'account_exists_password'
  | 'code_expired'
  | 'email_send_failed'
  | 'invalid_code'
  | 'resend_cooldown'
  | 'too_many_attempts'
  | 'too_many_requests';

function codedError(
  status: HttpStatus,
  code: CustomerAuthErrorCode,
  message: string,
  extra: Record<string, unknown> = {},
) {
  return new HttpException({ code, message, statusCode: status, ...extra }, status);
}

/** Constant-time code comparison. */
function sameCode(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

/**
 * Customer accounts: Continue with Google, or email and password (the email
 * confirmed by a 6-digit code before the account is created), with forgot
 * password by emailed code. The email is the account's identity; shop
 * accounts are separate, even with the same email. The phone number (which
 * links khatas) is added afterwards with an SMS code (CustomerAppService).
 */

/** 403 for a suspended account (the apps show the message and stay logged out). */
function accountSuspended() {
  return codedError(
    HttpStatus.FORBIDDEN,
    'account_suspended',
    'This account has been suspended by Kaapy. Please contact Kaapy support.',
  );
}

@Injectable()
export class CustomerAuthService implements OnModuleInit {
  private readonly logger = new Logger(CustomerAuthService.name);

  constructor(
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(DeviceToken.name) private readonly deviceTokenModel: Model<DeviceTokenDocument>,
    private readonly google: GoogleIdTokenVerifier,
    private readonly emailService: EmailService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly redisService: RedisService,
  ) {}

  /**
   * Accounts used to be keyed by phone (a plain unique `phone_1` index, and a
   * required Firebase uid). Phone is optional now, so that index would reject a
   * second account without one: replace it with the partial index.
   */
  async onModuleInit(): Promise<void> {
    try {
      const indexes = await this.accountModel.collection.indexes();
      for (const name of ['phone_1', 'firebaseUid_1']) {
        if (indexes.some((index) => index.name === name)) {
          await this.accountModel.collection.dropIndex(name);
          this.logger.log(`Dropped old customer_accounts index ${name}`);
        }
      }
      if (!indexes.some((index) => index.name === PHONE_INDEX_NAME)) await this.accountModel.createIndexes();
    } catch (error) {
      // A new database has no collection yet; autoIndex creates the indexes.
      if ((error as { codeName?: string }).codeName !== 'NamespaceNotFound') {
        this.logger.warn(`Could not update customer_accounts indexes: ${(error as Error).message}`);
      }
    }
  }

  async loginWithGoogle(dto: CustomerGoogleLoginDto): Promise<CustomerTokensDto> {
    let identity: Awaited<ReturnType<GoogleIdTokenVerifier['verify']>>;
    try {
      identity = await this.google.verify(dto.idToken);
    } catch {
      throw new UnauthorizedException('Google sign-in could not be verified');
    }
    const { account, isNewAccount } = await this.findOrCreate(identity.email, dto.language, {
      googleSub: identity.sub,
      name: identity.name,
    });
    this.logger.log(`Customer account ${account.id as string} signed in with Google (new=${isNewAccount})`);
    return { ...(await this.issueTokens(account)), isNewAccount };
  }

  /**
   * Starts an email + password sign-up: emails a 6-digit code. The account is
   * only created when the code comes back (verifyEmail), so an email nobody
   * confirmed never holds an account. Safe to retry: a new call replaces the
   * waiting name and password.
   */
  async register(dto: CustomerRegisterDto, ip: string): Promise<CustomerCodeSentDto> {
    const { email } = dto;
    await this.limitSends(email, ip);
    const existing = await this.accountModel.findOne({ email }).select('+passwordHash').exec();
    if (existing) throw accountExists(existing);

    const pending: PendingSignup = {
      language: dto.language ?? 'en',
      name: dto.name ? dto.name.slice(0, 60) : null,
      passwordHash: hashPassword(dto.password),
    };
    await this.redisService.set(keys.pendingSignup(email), JSON.stringify(pending), CODE_TTL);
    return this.sendCode('signup', email);
  }

  /**
   * "Resend code" for a sign-up. Emails with no waiting sign-up get the same
   * answer (and the same 60 s limit), so it can't tell who has an account.
   */
  async resendSignupCode(dto: CustomerEmailDto, ip: string): Promise<CustomerCodeSentDto> {
    const { email } = dto;
    await this.limitSends(email, ip);
    if (!(await this.redisService.get(keys.pendingSignup(email)))) {
      await this.takeSendSlot('signup', email);
      return { status: 'code_sent' };
    }
    return this.sendCode('signup', email);
  }

  /** Checks the sign-up code; creates the account and signs it in. Five wrong codes throw it away. */
  async verifyEmail(dto: CustomerVerifyEmailDto, ip: string): Promise<CustomerTokensDto> {
    const { email } = dto;
    await this.checkCode('signup', email, dto.code, ip);
    const raw = await this.redisService.get(keys.pendingSignup(email));
    await this.redisService.delete(keys.pendingSignup(email));
    if (!raw) throw codeExpired();
    const pending = JSON.parse(raw) as PendingSignup;

    const existing = await this.accountModel.findOne({ email }).select('+passwordHash').exec();
    if (existing) {
      // Created with Google meanwhile: the code proved the email again, so it gets the password too.
      if (existing.passwordHash) throw accountExists(existing);
      existing.passwordHash = pending.passwordHash;
      await existing.save();
      return { ...(await this.issueTokens(existing)), isNewAccount: false };
    }
    try {
      const account = await this.accountModel.create({
        email,
        language: pending.language,
        name: pending.name,
        passwordHash: pending.passwordHash,
      });
      this.logger.log(`Customer account ${account.id as string} created with email and password`);
      return { ...(await this.issueTokens(account)), isNewAccount: true };
    } catch (error) {
      if ((error as { code?: number }).code !== DUPLICATE_KEY_ERROR) throw error;
      throw codedError(HttpStatus.CONFLICT, 'account_exists_password', 'This email is already registered. Please log in.');
    }
  }

  /** Email + password. Five wrong passwords lock the email for 30 minutes. */
  async login(dto: CustomerLoginDto): Promise<CustomerTokensDto> {
    const { email } = dto;
    const attemptKey = keys.loginAttempts(email);
    if (Number((await this.redisService.get(attemptKey)) ?? 0) >= MAX_LOGIN_ATTEMPTS) throw tooManyLogins();

    const account = await this.accountModel.findOne({ email }).select('+passwordHash').exec();
    if (!account?.passwordHash || !verifyPassword(dto.password, account.passwordHash)) {
      const count = await this.redisService.increment(attemptKey, LOGIN_WINDOW);
      if (count >= MAX_LOGIN_ATTEMPTS) throw tooManyLogins();
      throw new UnauthorizedException('Wrong email or password');
    }
    await this.redisService.delete(attemptKey);
    return { ...(await this.issueTokens(account)), isNewAccount: false };
  }

  /** Emails a reset code when the account exists. Every email gets the same answer. */
  async forgotPassword(dto: CustomerEmailDto, ip: string): Promise<CustomerCodeSentDto> {
    const { email } = dto;
    await this.limitSends(email, ip);
    if (!(await this.accountModel.exists({ email }))) {
      await this.takeSendSlot('reset', email);
      return { status: 'code_sent' };
    }
    return this.sendCode('reset', email);
  }

  /** Sets a new password with the emailed reset code (also gives a Google-only account a password). */
  async resetPassword(dto: CustomerResetPasswordDto, ip: string): Promise<{ message: string }> {
    const { email } = dto;
    await this.checkCode('reset', email, dto.code, ip);
    const account = await this.accountModel.findOne({ email }).exec();
    if (!account) throw codeExpired();
    account.passwordHash = hashPassword(dto.password);
    await account.save();
    await this.redisService.delete(keys.loginAttempts(email));
    return { message: 'Password reset successfully' };
  }

  async refresh(dto: CustomerRefreshDto): Promise<CustomerRefreshResponseDto> {
    let payload: { sub?: string; type?: string; role?: string };
    try {
      payload = await this.jwtService.verifyAsync(dto.refreshToken);
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
    if (payload.type !== 'refresh' || payload.role !== 'customer' || !payload.sub) {
      throw new UnauthorizedException('Refresh token required');
    }

    const key = refreshKey(dto.refreshToken);
    if ((await this.redisService.get(key)) !== payload.sub) {
      throw new UnauthorizedException('Refresh token is no longer valid');
    }
    const account = await this.accountModel.findById(payload.sub).exec();
    if (!account) throw new UnauthorizedException('Account no longer exists');

    // Rotation: each refresh token works once.
    await this.redisService.delete(key);
    return this.issueTokens(account);
  }

  /** Revokes the refresh token and forgets this phone's push token. Always succeeds. */
  async logout(dto: CustomerLogoutDto): Promise<{ message: string }> {
    let accountId: string | null = null;
    try {
      const payload = await this.jwtService.verifyAsync<{ sub?: string; role?: string }>(dto.refreshToken);
      if (payload.role === 'customer' && payload.sub) accountId = payload.sub;
    } catch {
      // An expired token still logs out.
    }
    await this.redisService.delete(refreshKey(dto.refreshToken)).catch(() => 0);
    if (dto.deviceToken && accountId) {
      await this.deviceTokenModel.deleteOne({ accountId, token: dto.deviceToken }).exec();
    }
    return { message: 'Logged out' };
  }

  /** At most 5 codes per email and per IP each hour. */
  private async limitSends(email: string, ip: string): Promise<void> {
    const [byEmail, byIp] = await Promise.all([
      this.redisService.increment(keys.sendsByEmail(email), SEND_WINDOW),
      this.redisService.increment(keys.sendsByIp(ip), SEND_WINDOW),
    ]);
    if (byEmail > MAX_SENDS_PER_WINDOW || byIp > MAX_SENDS_PER_WINDOW) throw tooManyRequests();
  }

  /** Takes the 60 s send slot for this email and purpose, or throws resend_cooldown. Atomic. */
  private async takeSendSlot(purpose: CodePurpose, email: string): Promise<void> {
    if (await this.redisService.setIfAbsent(keys.cooldown(purpose, email), '1', RESEND_COOLDOWN)) return;
    const wait = Math.max(1, await this.redisService.ttl(keys.cooldown(purpose, email)));
    throw codedError(
      HttpStatus.TOO_MANY_REQUESTS,
      'resend_cooldown',
      `Please wait ${wait} seconds before asking for a new code.`,
      { retryAfterSeconds: wait },
    );
  }

  /** Emails a new code (replacing any older one). A failed email gives the slot back. */
  private async sendCode(purpose: CodePurpose, email: string): Promise<CustomerCodeSentDto> {
    await this.takeSendSlot(purpose, email);
    const code = randomInt(100000, 1000000).toString();
    await this.redisService.set(keys.code(purpose, email), code, CODE_TTL);
    await this.redisService.delete(keys.attempts(purpose, email));
    try {
      if (purpose === 'signup') await this.emailService.sendCustomerSignupCode(email, code);
      else await this.emailService.sendPasswordResetCode(email, code);
    } catch {
      await this.redisService.delete(keys.cooldown(purpose, email));
      await this.redisService.delete(keys.code(purpose, email));
      this.logger.error(`customer ${purpose} email could not be sent`);
      throw codedError(HttpStatus.SERVICE_UNAVAILABLE, 'email_send_failed', 'We could not send the code. Please try again.');
    }
    // Outside production the code is returned for manual testing only; the app never reads it.
    if (process.env.NODE_ENV === 'production') return { status: 'code_sent' };
    return { code, status: 'code_sent' };
  }

  /**
   * Checks an emailed code and uses it up. Throws invalid_code, code_expired or
   * too_many_attempts (five wrong codes throw the code away).
   */
  private async checkCode(purpose: CodePurpose, email: string, given: string, ip: string): Promise<void> {
    const [byEmail, byIp] = await Promise.all([
      this.redisService.increment(keys.verifyByEmail(email), SEND_WINDOW),
      this.redisService.increment(keys.verifyByIp(ip), SEND_WINDOW),
    ]);
    if (byEmail > MAX_VERIFY_REQUESTS_PER_WINDOW || byIp > MAX_VERIFY_REQUESTS_PER_WINDOW) {
      throw tooManyRequests();
    }
    if (isMasterOtp(given)) {
      // MASTER_OTP (testing): accepted even after the emailed code expired.
      await this.redisService.delete(keys.code(purpose, email));
      await this.redisService.delete(keys.attempts(purpose, email));
      return;
    }
    const expected = await this.redisService.get(keys.code(purpose, email));
    if (!expected) throw codeExpired();
    if (!sameCode(expected, given)) {
      const wrong = await this.redisService.increment(keys.attempts(purpose, email), CODE_TTL);
      if (wrong >= MAX_CODE_ATTEMPTS) {
        await this.redisService.delete(keys.code(purpose, email));
        await this.redisService.delete(keys.attempts(purpose, email));
        throw codedError(HttpStatus.BAD_REQUEST, 'too_many_attempts', 'Too many wrong codes. Please ask for a new code.');
      }
      throw codedError(HttpStatus.BAD_REQUEST, 'invalid_code', 'That code is not right. Please check it and try again.');
    }
    // Delete first, so the same code can't be used twice in parallel.
    if ((await this.redisService.delete(keys.code(purpose, email))) === 0) throw codeExpired();
    await this.redisService.delete(keys.attempts(purpose, email));
  }

  private async findOrCreate(
    email: string,
    language: LanguageCode | undefined,
    google: { googleSub?: string; name?: string | null },
  ): Promise<{ account: CustomerAccountDocument; isNewAccount: boolean }> {
    const update = google.googleSub ? { $set: { googleSub: google.googleSub } } : {};
    const existing = await this.accountModel
      .findOneAndUpdate({ email }, update, { returnDocument: 'after' })
      .exec();
    if (existing) return { account: existing, isNewAccount: false };
    try {
      const account = await this.accountModel.create({
        email,
        googleSub: google.googleSub,
        language: language ?? 'en',
        name: google.name ? google.name.slice(0, 60) : null,
      });
      return { account, isNewAccount: true };
    } catch (error) {
      // Two sign-ins raced; the other one created it.
      if ((error as { code?: number }).code !== DUPLICATE_KEY_ERROR) throw error;
      const account = await this.accountModel.findOne({ email }).orFail().exec();
      return { account, isNewAccount: false };
    }
  }

  private async issueTokens(account: CustomerAccountDocument): Promise<CustomerRefreshResponseDto> {
    if (account.suspendedAt) throw accountSuspended();
    const access: CustomerAccessTokenPayload = {
      email: account.email,
      role: 'customer',
      sub: account.id as string,
      type: 'access',
    };
    const accessToken = await this.jwtService.signAsync(access, {
      expiresIn: this.config.getOrThrow<string>('JWT_EXPIRES_IN') as JwtSignOptions['expiresIn'],
    });
    const refreshToken = await this.jwtService.signAsync(
      { role: 'customer', sub: account.id as string, type: 'refresh' },
      { expiresIn: REFRESH_TTL },
    );
    await this.redisService.set(refreshKey(refreshToken), account.id as string, REFRESH_TTL);
    return { accessToken, refreshToken };
  }
}

function codeExpired() {
  return codedError(HttpStatus.BAD_REQUEST, 'code_expired', 'This code has expired. Please ask for a new code.');
}

function tooManyLogins() {
  return new UnauthorizedException('Too many login attempts. Try again in 30 minutes.');
}

/** The email already has a customer account: log in with its password, or with Google. */
function accountExists(account: { passwordHash?: string }) {
  return account.passwordHash
    ? codedError(HttpStatus.CONFLICT, 'account_exists_password', 'This email is already registered. Please log in.')
    : codedError(
        HttpStatus.CONFLICT,
        'account_exists_google',
        'This email is registered with Google. Please use Continue with Google.',
      );
}

function tooManyRequests() {
  return codedError(HttpStatus.TOO_MANY_REQUESTS, 'too_many_requests', 'Too many tries. Please wait an hour and try again.');
}
