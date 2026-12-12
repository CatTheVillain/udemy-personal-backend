import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';

import { isEmptyJsonObject } from '#shared/validation/empty-json-object.validation';

const PARSED_EMPTY_RESERVE_BODY = Symbol('ParsedEmptyReserveBody');

/** Register before the general parsers so the reserve request's JSON parser can attest to its body. */
export function configureReserveJsonBodyParsing(app: INestApplication, prefix: string): void {
  const nestExpress = app as NestExpressApplication;
  const path = `/${prefix}/carts/current/reservations`.toLowerCase();
  nestExpress.useBodyParser('json', {
    type: (request: Request): boolean => {
      const requestPath = request.path.toLowerCase();
      return (
        request.method === 'POST' &&
        (requestPath === path || requestPath === `${path}/`) &&
        request.is('application/json') === 'application/json'
      );
    },
    reviver: markParsedEmptyObject,
  });
}

export function isParsedEmptyReserveBody(body: unknown): boolean {
  return (
    typeof body === 'object' && body !== null && Object.hasOwn(body, PARSED_EMPTY_RESERVE_BODY)
  );
}

function markParsedEmptyObject(key: string, value: unknown): unknown {
  // Empty decoded input can synthesize {}, but never runs JSON.parse's reviver.
  // An empty-string property may mark a nested value; the handler checks only the root.
  if (key === '' && isEmptyJsonObject(value)) {
    Object.defineProperty(value, PARSED_EMPTY_RESERVE_BODY, { value: true });
  }
  return value;
}
