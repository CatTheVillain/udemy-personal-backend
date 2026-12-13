import type { DirectFreeTerminalRequest } from '../../../application/contracts/direct-free-acquisition.contracts';
import { DirectFreeAcquisitionRequestEntity } from '../entities/direct-free-acquisition-request.entity';

export class DirectFreeAcquisitionRequestPersistenceMapper {
  public toTerminal(row: DirectFreeAcquisitionRequestEntity): DirectFreeTerminalRequest {
    return {
      learnerId: row.learnerId,
      idempotencyKey: row.idempotencyKey,
      courseId: row.courseId,
      acquiredCourseRevisionId: row.acquiredCourseRevisionId,
      enrollmentId: row.enrollmentId,
      outcome: row.outcome,
    };
  }

  public toRow(terminal: DirectFreeTerminalRequest): DirectFreeAcquisitionRequestEntity {
    const row = new DirectFreeAcquisitionRequestEntity();
    row.learnerId = terminal.learnerId;
    row.idempotencyKey = terminal.idempotencyKey;
    row.courseId = terminal.courseId;
    row.acquiredCourseRevisionId = terminal.acquiredCourseRevisionId;
    row.enrollmentId = terminal.enrollmentId;
    row.outcome = terminal.outcome;
    return row;
  }
}
