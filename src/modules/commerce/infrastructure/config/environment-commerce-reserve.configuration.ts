import type { RequiredServerFundingConfiguration } from '../../application/contracts/provision-funding-account.contracts';
import type { CommerceReserveConfiguration } from '../../application/contracts/reserve-current-cart.contracts';
import { isCommerceCurrency } from '../../application/helpers/provision-funding-account.validation';

/** Reads the required server currency only when processing a fresh reserve. */
export class EnvironmentCommerceReserveConfiguration implements CommerceReserveConfiguration {
  public getRequired(): RequiredServerFundingConfiguration {
    const currencyCode = process.env.COMMERCE_CURRENCY_CODE;
    if (!isCommerceCurrency(currencyCode)) {
      throw new Error('Invalid Commerce reserve configuration.');
    }
    return { currencyCode };
  }
}
