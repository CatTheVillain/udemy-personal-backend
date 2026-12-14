import type {
  CatalogSelectedMinorReadinessResult,
  ResolveCatalogSelectedMinorReadinessInput,
} from '../../../catalog/application/contracts/catalog-selected-minor-readiness.contracts';
import type { LearningContentKind } from '../../domain/learning.types';
import type { LearningAccessDenial, LearningLessonTargetInput } from './learning-access.contracts';

export type ResolveLearningMediaAccessInput = LearningLessonTargetInput;

export interface AuthorizedLearningMediaContext {
  readonly enrollmentTarget: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly authorizedContentRevisionId: string;
  readonly stableLessonId: string;
  readonly contentRef: string;
  readonly lessonContentVersion: number;
  readonly contentKind: LearningContentKind;
}

export type LearningMediaAccessDenial =
  LearningAccessDenial | 'BINDING_ABSENT' | 'BINDING_NOT_READY';

export interface LearningMediaAccessUnavailable {
  readonly kind: 'UNAVAILABLE';
}

export type ResolveLearningMediaAccessResult =
  | { readonly kind: 'AUTHORIZED'; readonly context: AuthorizedLearningMediaContext }
  | { readonly kind: 'DENIED'; readonly denial: LearningMediaAccessDenial }
  | LearningMediaAccessUnavailable;

export interface LearningCatalogMediaReadInput {
  readonly catalogSnapshotId: string;
  readonly stableLessonId: string;
  readonly expectedLessonContentVersion?: number;
}

export type LearningCatalogMediaReadResult =
  | {
      readonly kind: 'FOUND';
      readonly contentRef: string;
      readonly lessonContentVersion: number;
      readonly contentKind: LearningContentKind;
    }
  | { readonly kind: 'ABSENT' }
  | { readonly kind: 'VERSION_MISMATCH' };

export interface LearningCatalogMediaReadAdapter {
  resolveExact(input: LearningCatalogMediaReadInput): Promise<LearningCatalogMediaReadResult>;
}

export type LearningSelectedMinorReadinessBranchInput = ResolveCatalogSelectedMinorReadinessInput;

export type LearningSelectedMinorReadinessBranchResult = CatalogSelectedMinorReadinessResult;

export interface LearningSelectedMinorReadinessBranch {
  resolve(
    input: LearningSelectedMinorReadinessBranchInput,
  ): Promise<LearningSelectedMinorReadinessBranchResult>;
}

/** Escapes the transaction callback before it is converted to an internal outcome. */
export class LearningMediaAccessUnavailableError extends Error {
  public readonly code = 'learning_media_access_unavailable';

  public constructor() {
    super('Learning media access is unavailable.');
    this.name = 'LearningMediaAccessUnavailableError';
  }
}
