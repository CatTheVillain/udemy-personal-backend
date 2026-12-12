import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';

import { isBoundedPrintableAscii } from '#shared/validation/printable-ascii.validation';
import type { IdempotencyKey } from '../../../domain/commerce-receipt.types';
import { isParsedEmptyCommerceCommandBody } from '../commerce-command-json-body-parsing';

export const COMMERCE_IDEMPOTENCY_KEY_MAX_LENGTH = 128;

/** Attests to an empty JSON body and one bounded Idempotency-Key field line. */
export function readCommerceCommandKey(body: unknown, request: Request): IdempotencyKey {
  // A legal single key may itself contain a comma.
  const keys = request.headersDistinct['idempotency-key'];
  const key = keys?.[0];
  if (
    !isParsedEmptyCommerceCommandBody(body) ||
    keys?.length !== 1 ||
    !isBoundedPrintableAscii(key, COMMERCE_IDEMPOTENCY_KEY_MAX_LENGTH)
  ) {
    throw new BadRequestException();
  }
  return key;
}
