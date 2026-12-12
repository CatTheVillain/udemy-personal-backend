import type {
  AddCartItemInput,
  GetCurrentCartInput,
  RemoveCartItemInput,
} from '../../../application/contracts/current-cart.contracts';
import type { AddCartItemDto, CourseIdParamDto } from '../dto/current-cart.request.dto';

export class CurrentCartRequestMapper {
  public static toGetInput(actorId: string): GetCurrentCartInput {
    return { actorId: actorId.toLowerCase() };
  }

  public static toAddInput(actorId: string, dto: AddCartItemDto): AddCartItemInput {
    return { ...this.toGetInput(actorId), courseId: dto.courseId.toLowerCase() };
  }

  public static toRemoveInput(actorId: string, params: CourseIdParamDto): RemoveCartItemInput {
    return { ...this.toGetInput(actorId), courseId: params.courseId.toLowerCase() };
  }
}
