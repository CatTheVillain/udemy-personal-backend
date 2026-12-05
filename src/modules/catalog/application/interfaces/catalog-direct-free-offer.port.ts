import {
  CatalogDirectFreeNoOffer,
  CatalogDirectFreeOffer,
  ResolveCatalogDirectFreeOfferInput,
} from '../contracts/catalog-direct-free-offer.contracts';

export interface CatalogDirectFreeOfferPort {
  resolve(
    input: ResolveCatalogDirectFreeOfferInput,
  ): Promise<CatalogDirectFreeOffer | CatalogDirectFreeNoOffer>;
}
