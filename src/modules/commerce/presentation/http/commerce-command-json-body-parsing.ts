import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';

import { isEmptyJsonObject } from '#shared/validation/empty-json-object.validation';

import type { EmptyCommerceCommandBodyDto } from './dto/order-terminal.request.dto';

const PARSED_EMPTY_COMMAND_BODY = Symbol('ParsedEmptyCommerceCommandBody');

/** Registers parser attestation for Commerce commands whose entire JSON body is empty. */
export function configureCommerceCommandJsonBodyParsing(
  app: INestApplication,
  prefix: string,
): void {
  const nestExpress = app as NestExpressApplication;
  const path = new RegExp(
    `^/${prefix}/(?:carts/current/reservations|orders/[^/]+/(?:capture|release))/?$`,
    'i',
  );
  nestExpress.useBodyParser('json', {
    type: (request: Request): boolean => {
      return (
        request.method === 'POST' &&
        path.test(request.path) &&
        request.is('application/json') === 'application/json'
      );
    },
    reviver: markParsedEmptyObject,
  });
}

export function isParsedEmptyCommerceCommandBody(
  body: unknown,
): body is EmptyCommerceCommandBodyDto {
  return (
    typeof body === 'object' && body !== null && Object.hasOwn(body, PARSED_EMPTY_COMMAND_BODY)
  );
}

function markParsedEmptyObject(key: string, value: unknown): unknown {
  // Empty decoded input can synthesize {}, but never runs JSON.parse's reviver.
  // An empty-string property may mark a nested value; the handler checks only the root.
  if (key === '' && isEmptyJsonObject(value)) {
    Object.defineProperty(value, PARSED_EMPTY_COMMAND_BODY, { value: true });
  }
  return value;
}
