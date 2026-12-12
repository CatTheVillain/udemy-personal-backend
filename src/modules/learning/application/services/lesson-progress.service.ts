import type { LessonProgressKey } from '../../domain/lesson-progress';
import type { ActorEnrollmentHintReader } from '../contracts/enrollment.contracts';
import type { LearningLessonTargetInput } from '../contracts/learning-access.contracts';
import type {
  ResolveLessonProgressResult,
  SetLessonProgressInput,
} from '../contracts/lesson-progress.contracts';
import type { LearningTransactionPort } from '../interfaces/learning-transaction.port';
import { LearningAccessPolicy } from './learning-access.policy';

export class LessonProgressService {
  public constructor(
    private readonly hints: ActorEnrollmentHintReader,
    private readonly transaction: LearningTransactionPort,
  ) {}

  public get(input: LearningLessonTargetInput): Promise<ResolveLessonProgressResult> {
    return this.resolve(input);
  }

  public set(input: SetLessonProgressInput): Promise<ResolveLessonProgressResult> {
    return this.resolve(input, input.completed);
  }

  private async resolve(
    input: LearningLessonTargetInput,
    completed?: boolean,
  ): Promise<ResolveLessonProgressResult> {
    const { hint } = await this.hints.findActorOwnedHint({
      actorId: input.actorId,
      enrollmentTarget: input.enrollmentTarget,
    });
    if (hint === null) return { kind: 'DENIED', denial: 'TARGET_HIDDEN' };
    return this.transaction.run(async (scope) => {
      const access = await LearningAccessPolicy.resolveTarget(
        input,
        hint,
        scope.catalogScopedPorts.snapshot,
        scope.enrollmentRepository,
      );
      if (access.kind === 'DENIED') return access;
      const denial = LearningAccessPolicy.checkLesson(input, access);
      if (denial !== null) return denial;

      const { enrollment } = access;
      const key: LessonProgressKey = {
        learnerId: enrollment.actorId,
        acquiredCourseRevisionId: enrollment.acquiredCourseRevisionId,
        stableLessonId: input.stableLessonId.toLowerCase(),
      };
      const progress =
        completed === undefined
          ? await scope.lessonProgressRepository.find(key)
          : await scope.lessonProgressRepository.setCompletion({ ...key, completed });
      return {
        kind: 'FOUND',
        progress: {
          enrollmentTarget: enrollment.enrollmentTarget,
          stableLessonId: key.stableLessonId,
          completedAt: progress?.completedAt ?? null,
        },
      };
    });
  }
}
