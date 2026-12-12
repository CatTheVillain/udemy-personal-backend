import type { Request } from 'express';

import type { OrderTerminalInput } from '../../../application/contracts/order-terminal.contracts';
import type { OrderIdParamDto } from '../dto/order-terminal.request.dto';
import { readCommerceCommandKey } from './commerce-command-request';

export class OrderTerminalRequestMapper {
  public static toInput(
    actorId: string,
    params: OrderIdParamDto,
    body: unknown,
    request: Request,
  ): OrderTerminalInput {
    return {
      actorId,
      orderId: params.orderId,
      idempotencyKey: readCommerceCommandKey(body, request),
    };
  }
}
