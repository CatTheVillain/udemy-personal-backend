import type { FrozenTerminalSuccess } from '../../../domain/commerce-receipt.types';
import type { OrderTerminalResponseDto } from '../dto/order-terminal.response.dto';

export class OrderTerminalResponseMapper {
  public static toDto(payload: FrozenTerminalSuccess): OrderTerminalResponseDto {
    const { orderId, reservation, currencyCode, totalMinorUnits } = payload;
    return {
      orderId,
      reservationId: reservation.reservationId,
      status: payload.kind === 'CAPTURE_SUCCESS' ? 'CAPTURED' : 'RELEASED',
      currencyCode,
      totalMinorUnits,
      capturedAt: reservation.capturedAt,
      releasedAt: reservation.releasedAt,
      expiredAt: reservation.expiredAt,
    };
  }
}
