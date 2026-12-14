import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';

/**
 * Unexpected errors (anything that becomes a 500) are attached to the
 * response, so pino-http's "request errored" line shows the real error type,
 * message and stack instead of only "failed with status code 500". The client
 * still gets the usual generic 500 body; nothing about the error is sent to it.
 */
@Catch()
export class LogUnexpectedErrorsFilter extends BaseExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost): void {
    if (!(exception instanceof HttpException) && host.getType() === 'http') {
      const response = host.switchToHttp().getResponse<{ err?: unknown }>();
      response.err = exception;
    }
    super.catch(exception, host);
  }
}
