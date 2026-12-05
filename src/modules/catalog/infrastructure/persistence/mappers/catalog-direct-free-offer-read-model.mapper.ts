import {
  CatalogDirectFreeNoOffer,
  CatalogDirectFreeOffer,
} from '../../../application/contracts/catalog-direct-free-offer.contracts';
import type { CatalogRestrictionScope } from '../../../domain/catalog.types';

export interface CatalogDirectFreeOfferReadModel {
  readonly courseId: string;
  /** PostgreSQL canonical UUID text produced by the repository before mapping. */
  readonly learnerId: string;
  /** PostgreSQL canonical UUID text from the locked Course entity. */
  readonly courseOwnerId: string;
  readonly currentPublishedRevisionId: string;
  readonly restrictionScope: CatalogRestrictionScope;
  readonly amount: number;
  readonly currency: string;
}

/** Maps only already-locked persistence facts; it never exposes denial reasons. */
export class CatalogDirectFreeOfferReadModelMapper {
  public static toContract(
    model: CatalogDirectFreeOfferReadModel,
  ): CatalogDirectFreeOffer | CatalogDirectFreeNoOffer {
    if (
      model.restrictionScope === 'WHOLE_COURSE' ||
      model.learnerId === model.courseOwnerId ||
      !Number.isSafeInteger(model.amount) ||
      model.amount !== 0 ||
      !/^[A-Z]{3}$/.test(model.currency)
    )
      return { kind: 'NO_OFFER' };
    return {
      kind: 'OFFER',
      courseId: model.courseId,
      acquiredCourseRevisionId: model.currentPublishedRevisionId,
    };
  }
}
