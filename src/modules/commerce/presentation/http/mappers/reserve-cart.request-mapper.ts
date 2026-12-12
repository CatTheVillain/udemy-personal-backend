import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';

import { isBoundedPrintableAscii } from '#shared/validation/printable-ascii.validation';
import type { ReserveCurrentCartInput } from '../../../application/contracts/reserve-current-cart.contracts';
import { isParsedEmptyReserveBody } from '../reserve-json-body-parsing';

export const RESERVE_IDEMPOTENCY_KEY_MAX_LENGTH = 128;

export class ReserveCartRequestMapper {
  public static toInput(actorId: string, body: unknown, request: Request): ReserveCurrentCartInput {
    // Read distinct field lines: a legal single key may itself contain a comma.
    const keys = request.headersDistinct['idempotency-key'];
    const key = keys?.[0];
    if (
      !isParsedEmptyReserveBody(body) ||
      keys?.length !== 1 ||
      !isBoundedPrintableAscii(key, RESERVE_IDEMPOTENCY_KEY_MAX_LENGTH)
    ) {
      throw new BadRequestException();
    }
    return { actorId: actorId.toLowerCase(), idempotencyKey: key };
  }
}
