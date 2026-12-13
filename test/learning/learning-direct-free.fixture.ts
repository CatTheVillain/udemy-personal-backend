import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import request, { type Response, type Test } from 'supertest';

import {
  type AcceptedCatalogInitialFixture,
  prepareAcceptedCatalogInitial,
  publishCatalogInitial,
} from '../fixtures/catalog-publication-lock.fixture';
import { type LearningActor, type LearningDatabase, withIdentity } from './learning.fixture';

export const DIRECT_FREE_PATH = '/api/v1/learning/direct-free-acquisitions';
export const DIRECT_FREE_REQUEST_TABLE = 'learning_direct_free_acquisition_requests';
export const DIRECT_FREE_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export async function publishDirectFreeCourse(
  database: LearningDatabase,
  amount = 0,
): Promise<AcceptedCatalogInitialFixture> {
  const course = await prepareAcceptedCatalogInitial(
    database.source,
    database.schema.slice(1, -1),
    amount,
  );
  await publishCatalogInitial(database.source, course);
  return course;
}

export function acquireDirectFree(
  app: INestApplication,
  learner: LearningActor,
  courseId: string,
  key: string = randomUUID(),
): Test {
  return withIdentity(request(app.getHttpServer()).post(DIRECT_FREE_PATH), learner)
    .set('Idempotency-Key', key)
    .send({ courseId });
}

export function expectDirectFreeProblem(response: Response, status: number, code: string): void {
  expect(response.status).toBe(status);
  expect(response.type).toBe('application/problem+json');
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['x-request-id']).toEqual(expect.stringMatching(DIRECT_FREE_UUID));
  expect(response.body).toEqual({
    type: 'about:blank',
    title: expect.any(String),
    status,
    detail: expect.any(String),
    code,
    requestId: response.headers['x-request-id'],
  });
}

export async function observeDirectFreeRows(
  database: LearningDatabase,
  learnerId: string,
): Promise<readonly unknown[]> {
  const runner = database.source.createQueryRunner();
  await runner.connect();
  try {
    const enrollments: unknown = await runner.query(
      `SELECT enrollment_id, course_id, acquired_course_revision_id, status, direct_free_origin_key,
              captured_order_id, captured_attempt_reservation_id, captured_at,
              revocation_source_order_id, revocation_source_event_id, revoked_at
         FROM ${database.schema}.learning_enrollments WHERE learner_id = $1 ORDER BY enrollment_id`,
      [learnerId],
    );
    const requests: unknown = await runner.query(
      `SELECT idempotency_key, course_id, acquired_course_revision_id, enrollment_id, outcome
         FROM ${database.schema}.${DIRECT_FREE_REQUEST_TABLE} WHERE learner_id = $1
         ORDER BY idempotency_key`,
      [learnerId],
    );
    return [enrollments, requests];
  } finally {
    await runner.release();
  }
}
