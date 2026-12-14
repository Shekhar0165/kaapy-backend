import { CanActivate, ExecutionContext, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';

const MIN_KEY_LENGTH = 32;
const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Kaapy's own staff routes (/admin/*): the `x-admin-key` header must match
 * ADMIN_API_KEY (at least 32 characters). Without that variable the routes
 * don't exist (404).
 */
@Injectable()
export class AdminKeyGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const key = this.config.get<string>('ADMIN_API_KEY')?.trim();
    if (!key || key.length < MIN_KEY_LENGTH) throw new NotFoundException();
    const request = context.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>();
    const sent = request.headers['x-admin-key'];
    if (typeof sent !== 'string' || !timingSafeEqual(digest(sent), digest(key))) {
      throw new UnauthorizedException('Admin key required');
    }
    return true;
  }
}
