import { ApiProperty } from '@nestjs/swagger';

export class ReservedOrderItemResponseDto {
  @ApiProperty({ format: 'uuid' })
  public readonly courseId: string;
  @ApiProperty({ format: 'uuid' })
  public readonly courseRevisionId: string;
  @ApiProperty({ type: 'integer', minimum: 0 })
  public readonly unitPriceMinorUnits: number;
  @ApiProperty({ pattern: '^[A-Z]{3}$' })
  public readonly currencyCode: string;
  @ApiProperty({ enum: [1] })
  public readonly quantity: 1;
  @ApiProperty({ type: 'integer', minimum: 0 })
  public readonly lineTotalMinorUnits: number;

  public constructor(
    courseId: string,
    courseRevisionId: string,
    unitPriceMinorUnits: number,
    currencyCode: string,
    quantity: 1,
    lineTotalMinorUnits: number,
  ) {
    this.courseId = courseId;
    this.courseRevisionId = courseRevisionId;
    this.unitPriceMinorUnits = unitPriceMinorUnits;
    this.currencyCode = currencyCode;
    this.quantity = quantity;
    this.lineTotalMinorUnits = lineTotalMinorUnits;
  }
}

export class ReserveCartResponseDto {
  @ApiProperty({ format: 'uuid' })
  public readonly orderId: string;
  @ApiProperty({ format: 'uuid' })
  public readonly reservationId: string;
  @ApiProperty({ enum: ['RESERVED'] })
  public readonly status = 'RESERVED';
  @ApiProperty({ pattern: '^[A-Z]{3}$' })
  public readonly currencyCode: string;
  @ApiProperty({ type: 'integer', minimum: 0 })
  public readonly totalMinorUnits: number;
  @ApiProperty({ format: 'date-time' })
  public readonly expiresAt: string;
  @ApiProperty({ type: [ReservedOrderItemResponseDto] })
  public readonly items: ReadonlyArray<ReservedOrderItemResponseDto>;

  public constructor(
    orderId: string,
    reservationId: string,
    currencyCode: string,
    totalMinorUnits: number,
    expiresAt: string,
    items: ReadonlyArray<ReservedOrderItemResponseDto>,
  ) {
    this.orderId = orderId;
    this.reservationId = reservationId;
    this.currencyCode = currencyCode;
    this.totalMinorUnits = totalMinorUnits;
    this.expiresAt = expiresAt;
    this.items = items;
  }
}

export class ReserveCartApiResponseDto {
  @ApiProperty({ type: ReserveCartResponseDto })
  public readonly data!: ReserveCartResponseDto;
}
