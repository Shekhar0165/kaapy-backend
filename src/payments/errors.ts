import { HttpException, type HttpStatus } from '@nestjs/common';

/** An error the apps can act on: `{ statusCode, code, message }`. */
export function codedError(status: HttpStatus, code: string, message: string, extra: Record<string, unknown> = {}) {
  return new HttpException({ code, message, statusCode: status, ...extra }, status);
}
