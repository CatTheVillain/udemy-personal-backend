import { ApiProperty } from '@nestjs/swagger';

export class CartItemResponseDto {
  @ApiProperty({ format: 'uuid' })
  public readonly courseId: string;

  @ApiProperty({ format: 'date-time' })
  public readonly addedAt: string;

  public constructor(courseId: string, addedAt: string) {
    this.courseId = courseId;
    this.addedAt = addedAt;
  }
}

export class CartResponseDto {
  @ApiProperty({ format: 'uuid' })
  public readonly cartId: string;

  @ApiProperty({ type: [CartItemResponseDto] })
  public readonly items: ReadonlyArray<CartItemResponseDto>;

  public constructor(cartId: string, items: ReadonlyArray<CartItemResponseDto>) {
    this.cartId = cartId;
    this.items = items;
  }
}

export class CartApiResponseDto {
  @ApiProperty({ type: CartResponseDto })
  public readonly data!: CartResponseDto;
}
