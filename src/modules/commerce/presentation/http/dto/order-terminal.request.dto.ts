import { IsUUID } from 'class-validator';

export class OrderIdParamDto {
  @IsUUID()
  public readonly orderId!: string;
}

/** Parsed JSON object with no client-supplied terminal settlement fields. */
export class EmptyCommerceCommandBodyDto {}
