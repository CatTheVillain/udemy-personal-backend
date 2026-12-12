import { HttpStatus } from '@nestjs/common';

import { PublicProblemException } from '#shared/http/public-problem.exception';
import type {
  FrozenReserveProblem,
  FrozenTerminalProblem,
} from '../../../domain/commerce-receipt.types';

type CartProblemCode = 'cart_not_found' | 'cart_item_not_found' | 'cart_item_exists';

/** Converts only Commerce's known semantic outcomes into the shared safe HTTP error. */
export class CommerceProblemMapper {
  public static cart(code: CartProblemCode): PublicProblemException {
    return new PublicProblemException(
      code === 'cart_item_exists' ? HttpStatus.CONFLICT : HttpStatus.NOT_FOUND,
      code,
    );
  }

  public static reserve(problem: FrozenReserveProblem): PublicProblemException {
    return new PublicProblemException(problem.status, problem.code);
  }

  public static terminal(problem: FrozenTerminalProblem): PublicProblemException {
    return new PublicProblemException(problem.status, problem.code);
  }
}
