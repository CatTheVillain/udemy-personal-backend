import type { Request } from 'express';

import type { ReserveCurrentCartInput } from '../../../application/contracts/reserve-current-cart.contracts';
import { readCommerceCommandKey } from './commerce-command-request';

export class ReserveCartRequestMapper {
  public static toInput(actorId: string, body: unknown, request: Request): ReserveCurrentCartInput {
    return {
      actorId: actorId.toLowerCase(),
      idempotencyKey: readCommerceCommandKey(body, request),
    };
  }
}
