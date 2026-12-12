import type { ActorEnrollmentTargetHint } from '../../../application/contracts/enrollment.contracts';

export interface ActorEnrollmentTargetHintRow {
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
}

export class EnrollmentTargetHintReadMapper {
  public toHint(row: ActorEnrollmentTargetHintRow): ActorEnrollmentTargetHint {
    return { courseId: row.courseId, acquiredCourseRevisionId: row.acquiredCourseRevisionId };
  }
}
