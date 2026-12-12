import {
  BadRequestException,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import type { Observable } from 'rxjs';

const FIELDS_ERASED_BEFORE_DTO_VALIDATION = ['constructor', 'prototype', '__proto__'];

/** The global DTO whitelist cannot reject fields removed by the framework before validation. */
@Injectable()
export class RejectErasedCartFieldsInterceptor implements NestInterceptor {
  public intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const body: unknown = context.switchToHttp().getRequest<Request>().body;
    if (
      typeof body === 'object' &&
      body !== null &&
      FIELDS_ERASED_BEFORE_DTO_VALIDATION.some((field) => Object.hasOwn(body, field))
    ) {
      throw new BadRequestException();
    }
    return next.handle();
  }
}
