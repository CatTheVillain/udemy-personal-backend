import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import request, { type Response, type Test } from 'supertest';
import type { EntityManager } from 'typeorm';

import {
  REVOKE_ACQUISITION_ACCESS_PORT,
  type RevokeAcquisitionAccessPort,
  type RevokeAcquisitionAccessResult,
} from '../../src/modules/learning/application/contracts/revoke-acquisition.contracts';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import type { FixtureCapture, LearningActor, LearningDatabase } from './learning.fixture';
import { withIdentity } from './learning.fixture';

export const REVIEW_TABLE = 'learning_learner_reviews';

export interface StoredLearnerReview {
  readonly id: string;
  readonly course_id: string;
  readonly learner_id: string;
  readonly rating: number;
  readonly body: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface ReviewInput {
  readonly rating: number;
  readonly body: string | null;
}

type ReviewProblemCode =
  'review_not_found' | 'learning_review_not_allowed' | 'self_review_forbidden' | 'INTERNAL_ERROR';

export function reviewPath(courseId: string): string {
  return `/api/v1/learning/courses/${courseId}/review`;
}

export function getReview(app: INestApplication, actor: LearningActor, courseId: string): Test {
  return withIdentity(request(app.getHttpServer()).get(reviewPath(courseId)), actor);
}

export function putReview(
  app: INestApplication,
  actor: LearningActor,
  courseId: string,
  input: ReviewInput,
): Test {
  return withIdentity(request(app.getHttpServer()).put(reviewPath(courseId)), actor).send(input);
}

export async function grantReviewAcquisition(
  manager: EntityManager,
  input: FixtureCapture,
): Promise<string> {
  const enrollment = await LearningCapturedAcquisitionScopeFactory.withManager({
    manager,
  }).scope.grantCapturedAcquisition.grantCapturedAcquisition(input);
  expect(enrollment.outcome).toBe('CREATED');
  return enrollment.enrollmentId;
}

export function revokeReviewAcquisition(
  app: INestApplication,
  input: FixtureCapture,
): Promise<RevokeAcquisitionAccessResult> {
  return app
    .get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT)
    .revokeAcquisitionAccess({
      acquisitionId: input.acquisitionId,
      revokedAt: '2026-12-13T01:02:03.000Z',
      sourceOrderId: input.capturedOrderId,
      sourceEventId: randomUUID(),
    });
}

export async function readReviews(
  database: LearningDatabase,
  courseId: string,
): Promise<readonly StoredLearnerReview[]> {
  return database.source.query(
    `SELECT id, course_id, learner_id, rating, body, created_at, updated_at
       FROM ${database.schema}.${REVIEW_TABLE}
      WHERE course_id = $1 ORDER BY learner_id`,
    [courseId],
  );
}

export function expectReviewProblem(
  response: Response,
  code: ReviewProblemCode,
  hidden: readonly string[] = [],
): void {
  const status = code === 'review_not_found' ? 404 : code === 'INTERNAL_ERROR' ? 500 : 403;
  const titles = { 403: 'Forbidden', 404: 'Not Found', 500: 'Internal Server Error' };
  expect(response.status).toBe(status);
  expect(response.type).toBe('application/problem+json');
  expect(response.headers['cache-control']).toMatch(/(?:^|,\s*)no-store(?:,|$)/u);
  expect(response.body).toEqual({
    type: 'about:blank',
    title: titles[status],
    status,
    detail:
      status === 500 ? 'An unexpected error occurred.' : 'The request could not be completed.',
    code,
    requestId: expect.any(String),
  });
  expect(response.headers['x-request-id']).toBe(response.body.requestId);
  for (const value of hidden) expect(response.text).not.toContain(value);
}
