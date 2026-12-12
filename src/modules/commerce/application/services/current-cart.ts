import type {
  AddCartItemInput,
  AddCartItemResult,
  GetCurrentCartInput,
  GetCurrentCartResult,
  RemoveCartItemInput,
  RemoveCartItemResult,
} from '../contracts/current-cart.contracts';
import type { CommerceTransactionPort } from '../interfaces/commerce-transaction.port';
import type { CurrentCartReaderPort } from '../interfaces/current-cart-reader.port';

/** Reads and changes current Cart membership through the actor-owned Cart. */
export class CurrentCart {
  public constructor(
    private readonly reader: CurrentCartReaderPort,
    private readonly transactions: CommerceTransactionPort,
  ) {}

  public get(input: GetCurrentCartInput): Promise<GetCurrentCartResult> {
    return this.reader.get(input);
  }

  public add(input: AddCartItemInput): Promise<AddCartItemResult> {
    return this.transactions.run({
      execute: async ({ carts, cartItems }) => {
        const cart = await carts.findOrCreateLocked({ actorId: input.actorId });
        const result = await cartItems.add({ cartId: cart.id, courseId: input.courseId });
        if (result.kind === 'DUPLICATE') return { kind: 'CART_ITEM_EXISTS' };
        return { kind: 'ADDED', cart, items: await cartItems.listLocked({ cartId: cart.id }) };
      },
    });
  }

  public remove(input: RemoveCartItemInput): Promise<RemoveCartItemResult> {
    return this.transactions.run({
      execute: async ({ carts, cartItems }) => {
        const cart = await carts.lockCurrent({ actorId: input.actorId });
        if (cart === null) return 'CART_NOT_FOUND';
        const result = await cartItems.remove({ cartId: cart.id, courseId: input.courseId });
        return result.kind === 'REMOVED' ? 'REMOVED' : 'CART_ITEM_NOT_FOUND';
      },
    });
  }
}
