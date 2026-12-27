import type { DataSource } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import { TypeOrmCatalogMediaBindingFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import { TypeOrmCatalogSelectedMinorReadinessFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-selected-minor-readiness.factory';
import type { MediaContentKind } from '../../../media/application/contracts/media-source.contracts';
import { TypeOrmMediaServingReadFactory } from '../../../media/infrastructure/persistence/typeorm-media-serving-read.factory';
import type {
  LearningProtectedLessonDeliveryPort,
  LearningProtectedLessonDeliveryResult,
  ProtectedLessonDeliveryInput,
} from '../../application/interfaces/learning-protected-lesson-delivery.port';
import type { ActorEnrollmentTargetHintReadAdapter } from './actor-enrollment-target-hint.read-adapter';
import { LearningAccessPolicy } from '../../application/services/learning-access.policy';
import type { TypeOrmLearningMediaAccessFactory } from './typeorm-learning-media-access.factory';

export interface LearningProtectedLessonDeliveryTransactionAdapterInput {
  readonly dataSource: DataSource;
  readonly hintReadAdapter: ActorEnrollmentTargetHintReadAdapter;
  readonly mediaAccessFactory: TypeOrmLearningMediaAccessFactory;
}

/** The selected-MINOR private attestation narrowed to its single FOUND member. */
interface PreparedSelectedMinorBinding {
  readonly contentProvenanceId: string;
  readonly contentRef: string;
  readonly contentKind: MediaContentKind;
  readonly lessonContentVersion: number;
}

/**
 * Makes the final admission decision inside one Learning-owned transaction. The
 * returned descriptor is complete before commit; storage is intentionally not opened here.
 */
export class LearningProtectedLessonDeliveryTransactionAdapter implements LearningProtectedLessonDeliveryPort {
  public constructor(
    private readonly dependencies: LearningProtectedLessonDeliveryTransactionAdapterInput,
  ) {}

  public async admit(
    input: ProtectedLessonDeliveryInput,
  ): Promise<LearningProtectedLessonDeliveryResult> {
    try {
      const { hint } = await this.dependencies.hintReadAdapter.findActorOwnedHint(input);
      if (hint === null) return { kind: 'DENIED', denial: 'TARGET_HIDDEN' };

      return await this.dependencies.dataSource.transaction(async (manager) => {
        const scope = await this.dependencies.mediaAccessFactory.withManager({ manager });
        const access = await scope.resolveTarget(input, hint);
        if (access.kind === 'DENIED') return access;
        const lessonDenial = LearningAccessPolicy.checkLesson(input, access);
        if (lessonDenial !== null) return lessonDenial;

        const { enrollment, snapshot } = access;
        const stableLessonId = input.stableLessonId.toLowerCase();
        let preparedBinding: Nullable<PreparedSelectedMinorBinding> = null;
        if (snapshot.authorizedContentRevisionId !== enrollment.acquiredCourseRevisionId) {
          if (snapshot.authorizedContentKind !== 'MINOR') return { kind: 'UNAVAILABLE' };
          const selected = TypeOrmCatalogSelectedMinorReadinessFactory.createAttestedReadExport({
            manager,
          });
          const readiness = await selected.readiness.resolveAttestedExact({
            acquiredCourseRevisionId: enrollment.acquiredCourseRevisionId,
            effectiveCourseRevisionId: snapshot.authorizedContentRevisionId,
            stableLessonId,
          });
          if (readiness.kind === 'NOT_READY')
            return { kind: 'DENIED', denial: 'BINDING_NOT_READY' };
          if (readiness.kind !== 'READY') return { kind: 'UNAVAILABLE' };
          if (readiness.expectedBinding.kind === 'ABSENT') {
            return { kind: 'DENIED', denial: 'BINDING_ABSENT' };
          }
          preparedBinding = readiness.expectedBinding;
        }
        const attestedExport = await TypeOrmCatalogMediaBindingFactory.createAttestedReadExport({
          manager,
        });
        const attested = await attestedExport.readPort.resolveAttestedExact({
          authorizedContentRevisionId: snapshot.authorizedContentRevisionId,
          stableLessonId,
        });
        if (attested.kind === 'ABSENT' || attested.kind === 'NOT_READY') {
          return { kind: 'CONTENT_NOT_AVAILABLE' };
        }
        if (attested.kind !== 'FOUND') return { kind: 'UNAVAILABLE' };

        // The existing P7-compatible policy projection and the private exact projection
        // must agree before Media is permitted to consume any identity.
        if (
          attested.courseId !== enrollment.courseId ||
          attested.authorizedContentRevisionId !== snapshot.authorizedContentRevisionId ||
          attested.stableLessonId !== stableLessonId ||
          (preparedBinding !== null &&
            (preparedBinding.contentProvenanceId !== attested.contentProvenanceId ||
              preparedBinding.contentRef !== attested.contentRef ||
              preparedBinding.contentKind !== attested.contentKind ||
              preparedBinding.lessonContentVersion !== attested.lessonContentVersion))
        ) {
          return { kind: 'UNAVAILABLE' };
        }
        const media =
          await TypeOrmMediaServingReadFactory.withManager(manager).readExactForServing(attested);
        if (media.kind === 'ABSENT' || media.kind === 'NOT_READY') {
          return { kind: 'CONTENT_NOT_AVAILABLE' };
        }
        if (media.kind === 'UNAVAILABLE') return { kind: 'UNAVAILABLE' };
        const base = {
          enrollmentTarget: enrollment.enrollmentTarget,
          courseId: enrollment.courseId,
          acquiredCourseRevisionId: enrollment.acquiredCourseRevisionId,
          authorizedContentRevisionId: snapshot.authorizedContentRevisionId,
          stableLessonId,
          contentProvenanceId: attested.contentProvenanceId,
          contentRef: attested.contentRef,
          contentKind: attested.contentKind,
          lessonContentVersion: attested.lessonContentVersion,
        } as const;
        if (media.kind === 'READY_TEXT') {
          return { kind: 'ADMITTED', descriptor: { ...base, media } };
        }
        if (media.kind === 'READY_FILE') {
          return {
            kind: 'ADMITTED',
            descriptor: { ...base, media: { kind: 'READY_FILE', ...media.file } },
          };
        }
        return { kind: 'UNAVAILABLE' };
      });
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }
}
