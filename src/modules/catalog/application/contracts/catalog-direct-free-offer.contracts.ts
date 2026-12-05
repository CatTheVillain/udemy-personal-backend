export interface ResolveCatalogDirectFreeOfferInput {
  readonly learnerId: string;
  readonly courseId: string;
}

export interface CatalogDirectFreeOffer {
  readonly kind: 'OFFER';
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
}

export interface CatalogDirectFreeNoOffer {
  readonly kind: 'NO_OFFER';
}

export class CatalogDirectFreeOfferUnavailableError extends Error {
  public readonly code = 'catalog_direct_free_offer_unavailable';

  public constructor() {
    super('Catalog direct free offer is unavailable.');
    this.name = 'CatalogDirectFreeOfferUnavailableError';
  }
}
