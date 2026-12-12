import type { ActorEnrollmentHintReader } from '../contracts/enrollment.contracts';
import type {
  GetLearningCurriculumResult,
  LearningTargetInput,
} from '../contracts/learning-access.contracts';
import type { LearningTransactionPort } from '../interfaces/learning-transaction.port';
import { LearningAccessPolicy } from './learning-access.policy';

export class LearningCurriculumService {
  public constructor(
    private readonly hints: ActorEnrollmentHintReader,
    private readonly transaction: LearningTransactionPort,
  ) {}

  public async get(input: LearningTargetInput): Promise<GetLearningCurriculumResult> {
    const { hint } = await this.hints.findActorOwnedHint(input);
    if (hint === null) return { kind: 'DENIED', denial: 'TARGET_HIDDEN' };
    return this.transaction.run(async (scope) => {
      const access = await LearningAccessPolicy.resolveTarget(
        input,
        hint,
        scope.catalogScopedPorts.snapshot,
        scope.enrollmentRepository,
      );
      if (access.kind === 'DENIED') return access;
      const { enrollment, snapshot } = access;
      const lessons = snapshot.lessons.filter(
        ({ stableLessonId }) => !LearningAccessPolicy.isLessonRestricted(snapshot, stableLessonId),
      );
      const records = await scope.lessonProgressRepository.findForCurriculum({
        learnerId: enrollment.actorId,
        acquiredCourseRevisionId: enrollment.acquiredCourseRevisionId,
        stableLessonIds: lessons.map(({ stableLessonId }) => stableLessonId),
      });
      const completedAt = new Map(
        records.map((record) => [record.stableLessonId, record.completedAt]),
      );
      return {
        kind: 'FOUND',
        curriculum: {
          enrollmentTarget: enrollment.enrollmentTarget,
          courseId: enrollment.courseId,
          acquiredCourseRevisionId: enrollment.acquiredCourseRevisionId,
          authorizedContentRevisionId: snapshot.authorizedContentRevisionId,
          lessons: lessons.map((lesson) => ({
            ...lesson,
            completedAt: completedAt.get(lesson.stableLessonId) ?? null,
          })),
        },
      };
    });
  }
}
