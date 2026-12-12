import type { CurrentCartContents } from '../../../application/contracts/current-cart.contracts';
import { CartItemResponseDto, CartResponseDto } from '../dto/current-cart.response.dto';

export class CurrentCartResponseMapper {
  public static toDto(input: CurrentCartContents): CartResponseDto {
    return new CartResponseDto(
      input.cart.id,
      input.items.map((item) => new CartItemResponseDto(item.courseId, item.createdAt)),
    );
  }
}
