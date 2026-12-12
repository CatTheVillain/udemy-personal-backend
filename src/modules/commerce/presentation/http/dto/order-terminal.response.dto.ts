import { ApiProperty } from '@nestjs/swagger';

import type { Nullable } from '#shared/types/absence.types';
import type { UtcInstant } from '../../../domain/commerce-receipt.types';

type OrderTerminalStatus = 'CAPTURED' | 'RELEASED' | 'EXPIRED';

/** Public terminal outcome with no account, balance or entitlement data. */
export class OrderTerminalResponseDto {
  @ApiProperty({ format: 'uuid' })
  public readonly orderId!: string;

  @ApiProperty({ format: 'uuid' })
  public readonly reservationId!: string;

  @ApiProperty({ enum: ['CAPTURED', 'RELEASED', 'EXPIRED'] })
  public readonly status!: OrderTerminalStatus;

  @ApiProperty({ pattern: '^[A-Z]{3}$' })
  public readonly currencyCode!: string;

  @ApiProperty({ type: 'integer', minimum: 0 })
  public readonly totalMinorUnits!: number;

  @ApiProperty({ type: 'string', format: 'date-time', nullable: true })
  public readonly capturedAt!: Nullable<UtcInstant>;

  @ApiProperty({ type: 'string', format: 'date-time', nullable: true })
  public readonly releasedAt!: Nullable<UtcInstant>;

  @ApiProperty({ type: 'string', format: 'date-time', nullable: true })
  public readonly expiredAt!: Nullable<UtcInstant>;
}

export class OrderTerminalApiResponseDto {
  @ApiProperty({ type: OrderTerminalResponseDto })
  public readonly data!: OrderTerminalResponseDto;
}
