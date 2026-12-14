import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { SessionService } from '../auth/session.service.js';

export interface CustomerAccessTokenPayload {
  sub: string;
  email: string;
  type: 'access';
  role: 'customer';
  iat?: number;
}

export type CustomerRequest = Request & { customer: CustomerAccessTokenPayload };

/** Lets in customer-app access tokens only (never shop tokens, refresh tokens or revoked sessions). */
@Injectable()
export class CustomerJwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly sessionService: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<CustomerRequest>();
    const [scheme, token] = request.headers.authorization?.split(' ') ?? [];
    if (scheme !== 'Bearer' || !token) throw new UnauthorizedException('Bearer token is required');

    let payload: Partial<CustomerAccessTokenPayload> & { type?: string; role?: string };
    try {
      payload = await this.jwtService.verifyAsync(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }
    if (payload.type !== 'access' || payload.role !== 'customer' || !payload.sub) {
      throw new UnauthorizedException('Invalid or expired token');
    }
    // Logged out everywhere (e.g. suspended by Kaapy staff).
    if (await this.sessionService.isRevoked(payload.sub, payload.iat)) {
      throw new UnauthorizedException('This session has been logged out');
    }
    request.customer = payload as CustomerAccessTokenPayload;
    return true;
  }
}

/** The signed-in customer account's id, from the verified access token (never from the client). */
export const CurrentCustomerAccountId = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string =>
    context.switchToHttp().getRequest<CustomerRequest>().customer.sub,
);
