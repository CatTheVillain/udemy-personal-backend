import {
  BadRequestException,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import type { Observable } from 'rxjs';

/** Rejects unexpected raw keys, including keys erased before the global DTO whitelist runs. */
@Injectable()
export class LearnerReviewBodyFieldsInterceptor implements NestInterceptor {
  public intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const body: unknown = context.switchToHttp().getRequest<Request>().body;
    if (
      typeof body === 'object' &&
      body !== null &&
      Object.keys(body).some((field) => field !== 'rating' && field !== 'body')
    ) {
      throw new BadRequestException();
    }
    return next.handle();
  }
}
