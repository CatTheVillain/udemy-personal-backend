import type { FrozenReserveSuccess } from '../../../domain/commerce-receipt.types';
import {
  ReserveCartResponseDto,
  ReservedOrderItemResponseDto,
} from '../dto/reserve-cart.response.dto';

/** Projects the same public fields from fresh and replayed reserve results. */
export class ReserveCartResponseMapper {
  public static toDto(outcome: FrozenReserveSuccess): ReserveCartResponseDto {
    const items = outcome.items.map(
      (item) =>
        new ReservedOrderItemResponseDto(
          item.courseId,
          item.courseRevisionId,
          item.unitPriceMinorUnits,
          item.currencyCode,
          item.quantity,
          item.lineTotalMinorUnits,
        ),
    );
    return new ReserveCartResponseDto(
      outcome.orderId,
      outcome.reservation.reservationId,
      outcome.currencyCode,
      outcome.totalMinorUnits,
      outcome.reservation.expiresAt,
      items,
    );
  }
}
