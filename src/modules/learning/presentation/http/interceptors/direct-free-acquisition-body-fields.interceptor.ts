import {
  BadRequestException,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import type { Observable } from 'rxjs';

@Injectable()
export class DirectFreeAcquisitionBodyFieldsInterceptor implements NestInterceptor {
  public intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const body: unknown = context.switchToHttp().getRequest<Request>().body;
    // Inspect parsed own fields before class-transformer can drop prototype-related keys.
    if (
      typeof body === 'object' &&
      body !== null &&
      Object.keys(body).some((field) => field !== 'courseId')
    ) {
      throw new BadRequestException();
    }
    return next.handle();
  }
}
