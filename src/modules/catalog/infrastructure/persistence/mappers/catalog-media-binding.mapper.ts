import type { MediaCatalogBindingBatchRequest } from '../../../../media/application/contracts/media-catalog-binding.contracts';
import type { CatalogMediaBindingPreparationLockedContext } from '../../../application/contracts/catalog-media-binding-preparation.contracts';
import type { MediaContentKind } from '../../../../media/application/contracts/media-source.contracts';
import {
  CatalogMediaBindingInvariantError,
  CatalogMediaBindingPreconditionError,
  type CatalogAttestedMediaBindingReadResult,
  type CatalogMediaBindingAbsentFact,
  type CatalogMediaBindingLockResult,
  type CatalogMediaBindingObservationSet,
  type CatalogMediaBindingReadResult,
  type CatalogMediaBindingSealContext,
  type ResolveCatalogAttestedMediaBindingInput,
  type CatalogMediaBindingSealRow,
  type InsertCatalogMediaBindingRow,
  type SealCatalogMediaBindingInput,
} from '../../../application/contracts/catalog-media-binding.contracts';
import type { CatalogMediaBindingObservationMapper } from '../../../application/interfaces/catalog-media-binding.ports';
import type { Nullable, Optional } from '#shared/types/absence.types';
import { isUuid } from '#shared/validation/uuid.validation';
import type { CatalogMediaBindingEntity } from '../entities/catalog-media-binding.entity';
import type { CatalogMediaBindingSealEntity } from '../entities/catalog-media-binding-seal.entity';
import type { CatalogMediaBindingSource } from '../repositories/typeorm-catalog-media-binding-source.repository';

export class CatalogMediaBindingMapper implements CatalogMediaBindingObservationMapper {
  public mapSealContext(
    source: CatalogMediaBindingSource,
    bindings: readonly CatalogMediaBindingEntity[],
    seal: Nullable<CatalogMediaBindingSealEntity>,
  ): CatalogMediaBindingLockResult {
    const members = source.lessons.map(({ stableLessonId, contentProvenanceId }) => ({
      stableLessonId,
      contentProvenanceId,
    }));
    const context = {
      catalogSnapshotId: source.catalogSnapshotId,
      courseId: source.courseId,
      members,
    };
    const provenance = new Map(
      members.map((member) => [member.stableLessonId, member.contentProvenanceId]),
    );

    if (provenance.size !== members.length) {
      throw new CatalogMediaBindingInvariantError('DUPLICATE_OR_CONFLICTING_BINDING');
    }
    if (seal === null) {
      if (bindings.length !== 0) {
        throw new CatalogMediaBindingInvariantError('DUPLICATE_OR_CONFLICTING_BINDING');
      }
      return { context, isSealed: false };
    }

    const remaining = new Map(
      source.lessons
        .filter((lesson) => lesson.contentProvenanceId !== null)
        .map((lesson) => [lesson.stableLessonId, lesson]),
    );
    if (
      seal.catalogSnapshotId !== source.catalogSnapshotId ||
      seal.membershipCount !== members.length ||
      seal.bindingCount !== bindings.length ||
      seal.bindingCount !== remaining.size ||
      seal.absenceCount !== members.length - remaining.size
    )
      throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');

    for (const row of bindings) {
      this.assertStoredBinding(row);
      const member = remaining.get(row.stableLessonId);
      if (
        member === undefined ||
        row.catalogSnapshotId !== source.catalogSnapshotId ||
        row.contentProvenanceId !== member.contentProvenanceId ||
        (member.mediaSourceKind !== null && row.contentKind !== member.mediaSourceKind)
      )
        throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
      remaining.delete(row.stableLessonId);
    }
    return { context, isSealed: true };
  }

  public mapPreparationContext(
    source: CatalogMediaBindingSource,
    bindings: readonly CatalogMediaBindingEntity[],
    seal: Nullable<CatalogMediaBindingSealEntity>,
  ): CatalogMediaBindingPreparationLockedContext {
    const { context } = this.mapSealContext(source, bindings, seal);
    return {
      context,
      members: source.lessons.map(({ stableLessonId, contentProvenanceId, mediaSourceKind }) => ({
        stableLessonId,
        contentProvenanceId,
        mediaSourceKind,
      })),
      existing:
        seal === null
          ? null
          : {
              seal,
              bindings: bindings.map((row) => ({
                ...row,
                lessonContentVersion: Number(row.lessonContentVersion),
              })),
            },
    };
  }

  public mapRequest(context: CatalogMediaBindingSealContext): MediaCatalogBindingBatchRequest {
    return {
      entries: context.members.map(({ stableLessonId, contentProvenanceId }) => ({
        stableLessonId,
        contentProvenanceId,
      })),
    };
  }

  public mapObservations(
    context: CatalogMediaBindingSealContext,
    observations: unknown,
  ): CatalogMediaBindingObservationSet {
    if (!isObservationArray(observations) || observations.length !== context.members.length) {
      throw new CatalogMediaBindingPreconditionError('OBSERVATION_SET_INVALID');
    }
    const remaining = new Map(
      context.members.map(({ stableLessonId, contentProvenanceId }) => [
        stableLessonId,
        contentProvenanceId,
      ]),
    );
    const readyBindings: InsertCatalogMediaBindingRow[] = [];
    const absences: CatalogMediaBindingAbsentFact[] = [];
    let notReady = false;

    for (const observation of observations) {
      if (!isCorrelatedObservation(observation)) {
        throw new CatalogMediaBindingPreconditionError('OBSERVATION_SET_INVALID');
      }
      const { kind, stableLessonId, contentProvenanceId } = observation;
      const expectedProvenanceId = remaining.get(stableLessonId);
      if (!remaining.delete(stableLessonId)) {
        throw new CatalogMediaBindingPreconditionError('OBSERVATION_SET_INVALID');
      }
      if (kind === 'TYPE_MISMATCH' || contentProvenanceId !== expectedProvenanceId) {
        throw new CatalogMediaBindingInvariantError('TYPE_MISMATCH');
      }

      if (kind === 'ABSENT') {
        if (contentProvenanceId !== null) {
          throw new CatalogMediaBindingPreconditionError('OBSERVATION_SET_INVALID');
        }
        absences.push({ stableLessonId, reason: 'NULL_OR_ABSENT_PROVENANCE' });
      } else if (kind === 'NOT_READY' && typeof contentProvenanceId === 'string') {
        notReady = true;
      } else if (kind === 'READY' && typeof contentProvenanceId === 'string') {
        readyBindings.push(
          this.mapReady(
            context.catalogSnapshotId,
            stableLessonId,
            contentProvenanceId,
            observation,
          ),
        );
      } else {
        throw new CatalogMediaBindingPreconditionError('OBSERVATION_SET_INVALID');
      }
    }
    return notReady
      ? { kind: 'NOT_READY' }
      : { kind: 'COMPLETE', facts: { readyBindings, absences } };
  }

  public mapSealInput(input: SealCatalogMediaBindingInput): CatalogMediaBindingSealRow {
    const { context, readyBindings, absences } = input;
    const remaining = new Map(
      context.members.map(({ stableLessonId, contentProvenanceId }) => [
        stableLessonId,
        contentProvenanceId,
      ]),
    );
    for (const binding of readyBindings) {
      if (
        binding.catalogSnapshotId !== context.catalogSnapshotId ||
        remaining.get(binding.stableLessonId) !== binding.contentProvenanceId
      )
        throw new CatalogMediaBindingInvariantError('DUPLICATE_OR_CONFLICTING_BINDING');
      remaining.delete(binding.stableLessonId);
    }
    for (const absence of absences) {
      if (remaining.get(absence.stableLessonId) !== null) {
        throw new CatalogMediaBindingInvariantError('DUPLICATE_OR_CONFLICTING_BINDING');
      }
      remaining.delete(absence.stableLessonId);
    }
    if (remaining.size !== 0) {
      throw new CatalogMediaBindingInvariantError('DUPLICATE_OR_CONFLICTING_BINDING');
    }
    return {
      catalogSnapshotId: context.catalogSnapshotId,
      membershipCount: context.members.length,
      bindingCount: readyBindings.length,
      absenceCount: absences.length,
    };
  }

  public toBindingEntity(row: InsertCatalogMediaBindingRow): CatalogMediaBindingEntity {
    return { ...row, lessonContentVersion: String(row.lessonContentVersion) };
  }

  public mapRead(
    row: Nullable<CatalogMediaBindingEntity>,
    expectedVersion: Optional<number>,
  ): CatalogMediaBindingReadResult {
    if (row === null) return { kind: 'ABSENT' };
    const lessonContentVersion = this.assertStoredBinding(row);
    if (expectedVersion !== undefined && expectedVersion !== lessonContentVersion) {
      return { kind: 'VERSION_MISMATCH' };
    }
    return {
      kind: 'FOUND',
      contentRef: row.contentRef,
      lessonContentVersion,
      contentKind: row.contentKind,
    };
  }

  public mapAttestedRead(
    context: CatalogMediaBindingSealContext,
    input: ResolveCatalogAttestedMediaBindingInput,
    row: Nullable<CatalogMediaBindingEntity>,
  ): CatalogAttestedMediaBindingReadResult {
    if (row === null) return { kind: 'ABSENT' };
    const lessonContentVersion = this.assertStoredBinding(row);
    const member = context.members.find(
      (candidate) => candidate.stableLessonId === row.stableLessonId,
    );
    if (
      context.catalogSnapshotId !== input.authorizedContentRevisionId ||
      row.catalogSnapshotId !== input.authorizedContentRevisionId ||
      row.stableLessonId !== input.stableLessonId ||
      member === undefined ||
      member.contentProvenanceId !== row.contentProvenanceId
    )
      throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
    return {
      kind: 'FOUND',
      courseId: context.courseId,
      authorizedContentRevisionId: row.catalogSnapshotId,
      stableLessonId: row.stableLessonId,
      contentProvenanceId: row.contentProvenanceId,
      contentRef: row.contentRef,
      contentKind: row.contentKind,
      lessonContentVersion,
    };
  }

  private mapReady(
    catalogSnapshotId: string,
    stableLessonId: string,
    contentProvenanceId: string,
    observation: CorrelatedMediaObservation,
  ): InsertCatalogMediaBindingRow {
    const { contentRef, lessonContentVersion, contentKind } = observation;
    if (
      !isContentRef(contentRef) ||
      !isCatalogMediaBindingVersion(lessonContentVersion) ||
      !isContentKind(contentKind)
    )
      throw new CatalogMediaBindingInvariantError('TYPE_MISMATCH');

    return {
      catalogSnapshotId,
      stableLessonId,
      contentProvenanceId,
      contentRef,
      lessonContentVersion,
      contentKind,
    };
  }

  private assertStoredBinding(row: CatalogMediaBindingEntity): number {
    const version = Number(row.lessonContentVersion);
    if (
      !isUuid(row.catalogSnapshotId) ||
      !isUuid(row.stableLessonId) ||
      typeof row.contentProvenanceId !== 'string' ||
      !isContentRef(row.contentRef) ||
      !isContentKind(row.contentKind) ||
      typeof row.lessonContentVersion !== 'string' ||
      !/^(0|[1-9]\d*)$/u.test(row.lessonContentVersion) ||
      !isCatalogMediaBindingVersion(version)
    )
      throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
    return version;
  }
}

interface CorrelatedMediaObservation {
  readonly kind: unknown;
  readonly stableLessonId: string;
  readonly contentProvenanceId: unknown;
  readonly contentRef?: unknown;
  readonly lessonContentVersion?: unknown;
  readonly contentKind?: unknown;
}

function isObservationArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isCorrelatedObservation(value: unknown): value is CorrelatedMediaObservation {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    'stableLessonId' in value &&
    typeof value.stableLessonId === 'string' &&
    'contentProvenanceId' in value
  );
}

function isContentRef(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function isContentKind(value: unknown): value is MediaContentKind {
  return value === 'VIDEO' || value === 'PDF' || value === 'TEXT';
}

export function isCatalogMediaBindingVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
