import { EntityManager } from 'typeorm';

import {
  CatalogDirectFreeNoOffer,
  CatalogDirectFreeOffer,
  CatalogDirectFreeOfferUnavailableError,
  ResolveCatalogDirectFreeOfferInput,
} from '../../../application/contracts/catalog-direct-free-offer.contracts';
import { CatalogDirectFreeOfferPort } from '../../../application/interfaces/catalog-direct-free-offer.port';
import { CourseEntity } from '../entities/course.entity';
import { CatalogDirectFreeOfferReadModelMapper } from '../mappers/catalog-direct-free-offer-read-model.mapper';
import { CatalogLearningVisibilityReader } from './catalog-learning-visibility.reader';
import type { Nullable } from '#shared/types/absence.types';

interface CurrentDirectFreeRevisionRow {
  readonly revisionId?: unknown;
  readonly priceAmount?: unknown;
  readonly priceCurrency?: unknown;
}

/** Catalog-only free-offer facts under the caller-owned transaction and Course lock. */
export class TypeOrmCatalogDirectFreeOfferRepository implements CatalogDirectFreeOfferPort {
  public constructor(private readonly entityManager: EntityManager) {}

  public async resolve(
    input: ResolveCatalogDirectFreeOfferInput,
  ): Promise<CatalogDirectFreeOffer | CatalogDirectFreeNoOffer> {
    try {
      const visibility = await new CatalogLearningVisibilityReader(this.entityManager).resolve(
        input.courseId,
      );
      if (
        visibility === null ||
        visibility.restriction === null ||
        visibility.listingState !== 'LISTED' ||
        visibility.course.currentPublishedRevisionId === null
      )
        return { kind: 'NO_OFFER' };
      const revision = await this.readCurrentPublishedRevision(visibility.course);
      if (
        revision === null ||
        typeof revision.revisionId !== 'string' ||
        typeof revision.priceAmount !== 'number' ||
        typeof revision.priceCurrency !== 'string'
      )
        return { kind: 'NO_OFFER' };
      return CatalogDirectFreeOfferReadModelMapper.toContract({
        courseId: visibility.course.id,
        learnerId: input.learnerId,
        courseOwnerId: visibility.course.ownerId,
        currentPublishedRevisionId: revision.revisionId,
        restrictionScope: visibility.restriction.scope,
        amount: revision.priceAmount,
        currency: revision.priceCurrency,
      });
    } catch {
      throw new CatalogDirectFreeOfferUnavailableError();
    }
  }

  private async readCurrentPublishedRevision(
    course: CourseEntity,
  ): Promise<Nullable<CurrentDirectFreeRevisionRow>> {
    const schema = this.postgresSchema();
    const rows = await this.entityManager.query(
      `SELECT revision.id AS "revisionId",
              revision.price_amount::double precision AS "priceAmount",
              revision.price_currency AS "priceCurrency"
         FROM "${schema}".catalog_course_revisions revision
        WHERE revision.id = $2
          AND revision.course_id = $1
          AND revision.lifecycle = 'ACCEPTED'
          AND revision.kind IN ('INITIAL', 'MINOR', 'ADDITIVE', 'SUBSTANTIAL')
          AND EXISTS (
            SELECT 1 FROM "${schema}".catalog_course_revision_membership_seals seal
             WHERE seal.course_revision_id = revision.id
          )
          AND EXISTS (
            SELECT 1 FROM "${schema}".catalog_course_publication_history selection
             WHERE selection.course_id = $1
               AND selection.published_revision_id = revision.id
               AND selection.course_version <= $3
               AND selection.course_version = (
                 SELECT max(latest.course_version)
                   FROM "${schema}".catalog_course_publication_history latest
                  WHERE latest.course_id = $1
               )
          )`,
      [course.id, course.currentPublishedRevisionId, course.courseVersion],
    );
    return rows.length === 1 ? (rows[0] as CurrentDirectFreeRevisionRow) : null;
  }

  private postgresSchema(): string {
    const options = this.entityManager.connection.options;
    const schema = options.type === 'postgres' ? options.schema : undefined;
    if (typeof schema !== 'string') throw new CatalogDirectFreeOfferUnavailableError();
    return schema;
  }
}
