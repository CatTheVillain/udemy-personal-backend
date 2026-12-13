import { randomUUID } from 'node:crypto';

import type { EntityManager } from 'typeorm';

const CAPTURED_AT = '2026-12-12T00:00:00.123Z';
const REVOKED_AT = '2026-12-12T00:01:00.456Z';

export const DIRECT_FREE_REQUEST_TABLE = 'learning_direct_free_acquisition_requests';
export const DIRECT_FREE_MIGRATION_TIMESTAMP = 1762214400000;

export interface EnrollmentScope {
  readonly learnerId: string;
  readonly courseId: string;
  readonly revisionId: string;
}

export interface EnrollmentRecord extends EnrollmentScope {
  readonly enrollmentId: string;
  readonly acquisitionId: string;
  readonly originKey: string | null;
  readonly orderId: string | null;
  readonly attemptId: string | null;
  readonly capturedAt: string | null;
  readonly status: string;
  readonly revocationOrderId: string | null;
  readonly revocationEventId: string | null;
  readonly revokedAt: string | null;
}

export interface RequestRecord {
  readonly learnerId: string | null;
  readonly courseId: string | null;
  readonly revisionId: string | null;
  readonly enrollmentId: string | null;
  readonly key: string | null;
  readonly outcome: string | null;
}

export function paidEnrollment(scope: EnrollmentScope, revoked = false): EnrollmentRecord {
  return {
    ...freeEnrollment(scope, revoked),
    originKey: null,
    orderId: randomUUID(),
    attemptId: randomUUID(),
    capturedAt: CAPTURED_AT,
    revocationOrderId: revoked ? randomUUID() : null,
    revocationEventId: revoked ? randomUUID() : null,
  };
}

export function freeEnrollment(scope: EnrollmentScope, revoked = false): EnrollmentRecord {
  return {
    ...scope,
    enrollmentId: randomUUID(),
    acquisitionId: randomUUID(),
    originKey: randomUUID(),
    orderId: null,
    attemptId: null,
    capturedAt: null,
    status: revoked ? 'REVOKED' : 'ACTIVE',
    revocationOrderId: null,
    revocationEventId: null,
    revokedAt: revoked ? REVOKED_AT : null,
  };
}

export async function insertEnrollment(
  manager: EntityManager,
  schema: string,
  row: EnrollmentRecord,
): Promise<void> {
  // Paid fixtures use the same INSERT before and after the additive migration.
  const originColumn = row.originKey === null ? '' : ', direct_free_origin_key';
  const originParameter = row.originKey === null ? '' : ', $13';
  const values = [
    row.enrollmentId,
    row.acquisitionId,
    row.learnerId,
    row.courseId,
    row.revisionId,
    row.orderId,
    row.attemptId,
    row.capturedAt,
    row.status,
    row.revocationOrderId,
    row.revocationEventId,
    row.revokedAt,
  ];
  if (row.originKey !== null) values.push(row.originKey);
  await manager.query(
    `INSERT INTO ${schema}.learning_enrollments
      (enrollment_id, acquisition_id, learner_id, course_id, acquired_course_revision_id,
       captured_order_id, captured_attempt_reservation_id, captured_at, status,
       revocation_source_order_id, revocation_source_event_id, revoked_at${originColumn})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12${originParameter})`,
    values,
  );
}

export function requestFor(
  target: EnrollmentRecord,
  key: string | null,
  outcome: string,
): RequestRecord {
  return {
    learnerId: target.learnerId,
    courseId: target.courseId,
    revisionId: target.revisionId,
    enrollmentId: target.enrollmentId,
    key,
    outcome,
  };
}

export async function insertRequest(
  manager: EntityManager,
  schema: string,
  row: RequestRecord,
): Promise<void> {
  await manager.query(
    `INSERT INTO ${schema}.${DIRECT_FREE_REQUEST_TABLE}
      (learner_id, idempotency_key, course_id, acquired_course_revision_id, enrollment_id, outcome)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [row.learnerId, row.key, row.courseId, row.revisionId, row.enrollmentId, row.outcome],
  );
}

export async function insertFreePair(
  manager: EntityManager,
  schema: string,
  target: EnrollmentRecord,
): Promise<void> {
  await insertEnrollment(manager, schema, target);
  await insertRequest(manager, schema, requestFor(target, target.originKey, 'CREATED'));
}
