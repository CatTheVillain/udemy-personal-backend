import type {
  GetCurrentCartInput,
  GetCurrentCartResult,
} from '../contracts/current-cart.contracts';

export interface CurrentCartReaderPort {
  /** Reads one committed owner Cart snapshot without acquiring write-side locks. */
  get(input: GetCurrentCartInput): Promise<GetCurrentCartResult>;
}
