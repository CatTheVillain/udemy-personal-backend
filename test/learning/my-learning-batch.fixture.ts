import { randomUUID } from 'node:crypto';

import { QueryFailedError, type DataSource, type QueryRunner } from 'typeorm';

import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  awaitTestLatch,
  testLatch,
  type FixtureCapture,
  type FixtureCourse,
  type FixtureLesson,
} from './learning.fixture';

export interface LearningListStatement {
  readonly runner: QueryRunner;
  readonly sql: string;
  readonly parameters: readonly unknown[];
  result?: unknown;
  completedAt?: number;
  errorCode?: string;
}

export interface LearningListTrace {
  readonly statements: readonly LearningListStatement[];
  restore(): void;
}

interface LearningTraceHooks {
  before?(statement: LearningListStatement): Promise<void> | void;
  after?(statement: LearningListStatement): Promise<void> | void;
}

type QueryArgs = [sql: string, parameters?: unknown[], useStructuredResult?: boolean];

interface ObservedQueryRunner {
  query(...args: QueryArgs): Promise<unknown>;
}

export const COURSE_LOCK = /\bfrom\s+\S+\.catalog_courses\b[\s\S]*\bfor update\b/u;
export const ACQUIRED_LOCK = /\bfrom\s+\S+\.catalog_course_revisions\b[\s\S]*\bfor share\b/u;
export const ENROLLMENT_LOCK = /\bfrom\s+\S+\.learning_enrollments\b[\s\S]*\bfor update\b/u;
export const LESSON_LOCK = /\bfrom\s+\S+\.catalog_course_revision_lessons\b[\s\S]*\bfor share\s*$/u;

export function isProjectedCurrentSelection({ sql }: LearningListStatement): boolean {
  return ACQUIRED_LOCK.test(sql) && sql.includes('catalog_course_publication_history');
}

export function acquiredLockFor(
  statements: readonly LearningListStatement[],
  courseId: string,
  revisionId: string,
): LearningListStatement {
  const acquired = statements.find(
    ({ sql, parameters }) =>
      ACQUIRED_LOCK.test(sql) &&
      parameters.includes(courseId) &&
      parameters.includes(revisionId) &&
      parameters.includes('ACCEPTED'),
  );
  if (acquired === undefined) throw new Error('Expected exact acquired revision lock.');
  return acquired;
}

export function expectProjectedHistory(
  acquired: LearningListStatement,
  revisionId: string,
  courseVersion: number,
): void {
  expect(acquired.sql).toMatch(/\bfrom\s+\S+\.catalog_course_revisions\s+acquired\b/u);
  expect(acquired.sql).toMatch(/\bfor share of acquired\s*$/u);
  expect(acquired.sql.match(/\bfor (?:update|share|no key update|key share)\b/gu)).toEqual([
    'for share',
  ]);
  expect(acquired.sql).not.toContain('catalog_course_revision_lessons');
  expect(acquired.sql).not.toContain('learning_enrollments');
  expect(acquired.completedAt).toBeDefined();
  expect(queryRecords(acquired.result)).toEqual([
    expect.objectContaining({ latestPublication: { revisionId, courseVersion } }),
  ]);
}

export function queryRecords(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (typeof result === 'object' && result !== null && 'records' in result) {
    const { records } = result;
    if (Array.isArray(records)) return records;
  }
  throw new Error('Expected PostgreSQL query records.');
}

export function traceLearningStatements(
  source: DataSource,
  hooks: LearningTraceHooks = {},
): LearningListTrace {
  let completionOrder = 0;
  const statements: LearningListStatement[] = [];
  const createRunner = source.createQueryRunner.bind(source);
  const spy = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
    const runner = createRunner(mode);
    const target: ObservedQueryRunner = runner;
    const query = target.query.bind(target);
    jest.spyOn(target, 'query').mockImplementation(async (...args) => {
      const statement: LearningListStatement = {
        runner,
        sql: args[0].replaceAll('"', '').toLowerCase(),
        parameters: args[1] ?? [],
      };
      statements.push(statement);
      try {
        await hooks.before?.(statement);
        statement.result = await query(...args);
        statement.completedAt = ++completionOrder;
        await hooks.after?.(statement);
        return statement.result;
      } catch (error: unknown) {
        if (error instanceof QueryFailedError) {
          const detail: unknown = error.driverError;
          if (
            typeof detail === 'object' &&
            detail !== null &&
            'code' in detail &&
            typeof detail.code === 'string'
          ) {
            statement.errorCode = detail.code;
          }
        }
        throw error;
      }
    });
    return runner;
  });
  return { statements, restore: () => spy.mockRestore() };
}

export function ownedAttemptRunners(trace: LearningListTrace, actorId: string): QueryRunner[] {
  return [
    ...new Set(
      trace.statements
        .filter(
          ({ sql, parameters }) =>
            /^select\b[\s\S]*\bfrom\s+\S+\.learning_enrollments\b[\s\S]*\border by\b/u.test(sql) &&
            parameters.includes(actorId),
        )
        .map(({ runner }) => runner),
    ),
  ];
}

export function statementsForAttempt(
  trace: LearningListTrace,
  runner: QueryRunner | undefined,
): LearningListStatement[] {
  if (runner === undefined) throw new Error('Expected an observed request transaction.');
  return trace.statements.filter((statement) => statement.runner === runner);
}

export function isPublicationProof(statement: LearningListStatement): boolean {
  return (
    statement.sql.includes('catalog_course_revision_membership_seals') &&
    statement.sql.includes('catalog_course_publication_history')
  );
}

export function isScalarProof(statement: LearningListStatement): boolean {
  return (
    isPublicationProof(statement) &&
    /^\s*select 1 from\s+\S+\.catalog_course_revision_membership_seals\b/u.test(statement.sql)
  );
}

export function isBatchProof(statement: LearningListStatement): boolean {
  return isPublicationProof(statement) && !isScalarProof(statement);
}

export function isRecursiveCurrentSelection({ sql }: LearningListStatement): boolean {
  return /^\s*with recursive\b/u.test(sql) && sql.includes('current_selection');
}

export function isScalarCurrentSelection({ sql }: LearningListStatement): boolean {
  return (
    /^\s*select course\.id as selectedcourseid,\s*revision\.id as selectedrevisionid\b/u.test(
      sql,
    ) && sql.includes('catalog_course_publication_history')
  );
}

export function expectPositiveBatchPair(
  batch: LearningListStatement | undefined,
  courseId: string,
  revisionId: string,
): void {
  expect(batch?.result).toEqual(
    expect.arrayContaining([{ courseId, acquiredCourseRevisionId: revisionId }]),
  );
}

export function expectRecursiveCurrentSelection(
  statements: readonly LearningListStatement[],
  acquiredRevisionId: string,
  currentRevisionId: string,
): void {
  expect(
    statements
      .filter(isRecursiveCurrentSelection)
      .map(({ parameters, completedAt }) => ({ parameters, completedAt })),
  ).toContainEqual({
    parameters: [acquiredRevisionId, currentRevisionId],
    completedAt: expect.any(Number),
  });
  expect(
    statements.some(
      (statement) =>
        isScalarCurrentSelection(statement) && statement.parameters.includes(acquiredRevisionId),
    ),
  ).toBe(false);
}

export async function pointAtPriorRevision(
  source: DataSource,
  schema: string,
  acquired: FixtureCourse,
  current: FixtureCourse,
  futureLatest: boolean,
): Promise<void> {
  await source.transaction(async (manager) => {
    if (futureLatest) {
      const nextVersion = current.version + 1;
      await manager.query(
        `UPDATE ${schema}.catalog_courses SET current_published_revision_id = $2, course_version = $3
         WHERE id = $1`,
        [acquired.id, acquired.revisionId, nextVersion],
      );
      await manager.query(
        `INSERT INTO ${schema}.catalog_course_publication_history
         (course_id, published_revision_id, previous_published_revision_id, published_by_id,
          course_version, transition_kind, rollback_source_revision_id)
         VALUES ($1, $2, $3, $4, $5, 'ROLLBACK', $3)`,
        [acquired.id, acquired.revisionId, current.revisionId, acquired.ownerId, nextVersion],
      );
    }
    // In the future case, the latest history at or below the locked version also
    // selects the acquired revision. Filtering history before max() must fail this test.
    const lockedVersion = futureLatest ? acquired.version : current.version;
    await manager.query(
      `UPDATE ${schema}.catalog_courses SET current_published_revision_id = $2, course_version = $3
       WHERE id = $1`,
      [acquired.id, acquired.revisionId, lockedVersion],
    );
    await manager.query(
      `UPDATE ${schema}.catalog_course_public_visibility_states SET course_version = $2 WHERE course_id = $1`,
      [acquired.id, lockedVersion],
    );
  });
}

type IneligibleCurrentRevision = 'PENDING_LATER' | 'DRAFT';

export async function publishIneligibleCurrentRevision(
  source: DataSource,
  schema: string,
  initial: FixtureCourse,
  boundary: IneligibleCurrentRevision,
): Promise<FixtureCourse> {
  const revisionId = randomUUID();
  const version = initial.version + 1;
  const kind = boundary === 'PENDING_LATER' ? boundary : 'MINOR';
  const lifecycle = boundary === 'DRAFT' ? boundary : 'ACCEPTED';
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revisions
       (id, course_id, revision_number, kind, lifecycle, source_revision_id, base_course_version,
        minor_lineage_root_revision_id, title, price_amount, price_currency)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $6, 'Ineligible current fixture', 1000, 'USD')`,
      [revisionId, initial.id, version, kind, lifecycle, initial.revisionId, initial.version],
    );
    await manager.query(
      `UPDATE ${schema}.catalog_courses SET current_published_revision_id = $2, course_version = $3
       WHERE id = $1`,
      [initial.id, revisionId, version],
    );
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_publication_history
       (course_id, published_revision_id, previous_published_revision_id, published_by_id,
        course_version, transition_kind)
       VALUES ($1, $2, $3, $4, $5, 'LATER_PUBLICATION')`,
      [initial.id, revisionId, initial.revisionId, initial.ownerId, version],
    );
    await manager.query(
      `UPDATE ${schema}.catalog_course_public_visibility_states SET course_version = $2 WHERE course_id = $1`,
      [initial.id, version],
    );
  });
  return { ...initial, revisionId, version, lessons: [] };
}

export async function grantLearningFixture(
  source: DataSource,
  capture: FixtureCapture,
): Promise<string> {
  const result = await source.transaction((manager) =>
    LearningCapturedAcquisitionScopeFactory.withManager({
      manager,
    }).scope.grantCapturedAcquisition.grantCapturedAcquisition(capture),
  );
  expect(result.outcome).toBe('CREATED');
  return result.enrollmentId;
}

export function learningFixtureLesson(): FixtureLesson {
  return { id: randomUUID(), title: 'Original lesson', order: 0 };
}

export async function setLearningPageOrder(
  source: DataSource,
  schema: string,
  targets: readonly string[],
): Promise<void> {
  for (const [index, target] of targets.entries()) {
    await source.query(
      `UPDATE ${schema}.learning_enrollments SET updated_at = $2 WHERE enrollment_id = $1`,
      [target, new Date(Date.UTC(2026, 1, 1, 0, 0, targets.length - index))],
    );
  }
}

export function expectExactScalarRecheck(
  statements: readonly LearningListStatement[],
  courseId: string,
  revisionId: string,
  rows: number,
): void {
  const accepted = statements.find(
    ({ sql, parameters }) =>
      ACQUIRED_LOCK.test(sql) &&
      parameters.includes(courseId) &&
      parameters.includes(revisionId) &&
      parameters.includes('ACCEPTED'),
  );
  const scalar = statements.find(
    (statement) =>
      isScalarProof(statement) &&
      statement.parameters[0] === courseId &&
      statement.parameters[1] === revisionId,
  );
  if (accepted === undefined || scalar === undefined)
    throw new Error('Expected the exact accepted-revision lock and scalar proof.');
  expect(accepted.completedAt).toBeDefined();
  expect(statements.indexOf(scalar)).toBe(statements.indexOf(accepted) + 1);
  expect(scalar.result).toEqual(rows === 1 ? [{ '?column?': 1 }] : []);
}

export function expectBatchMissWithPositive(
  statements: readonly LearningListStatement[],
  positiveRevisionIds: readonly string[],
  missingCourseId: string,
  missingRevisionId: string,
): void {
  const batches = statements.filter(isBatchProof);
  expect(batches).toHaveLength(1);
  const batch = batches[0];
  if (batch === undefined) throw new Error('Expected a completed positive-proof batch.');
  expect(batch.parameters.flat()).toEqual(
    expect.arrayContaining([missingCourseId, missingRevisionId]),
  );
  expect(Array.isArray(batch.result)).toBe(true);
  const serialized = JSON.stringify(batch.result);
  for (const revisionId of positiveRevisionIds) expect(serialized).toContain(revisionId);
  expect(serialized).not.toContain(missingRevisionId);
  const scalarIndex = statements.findIndex(
    (statement) => isScalarProof(statement) && statement.parameters[1] === missingRevisionId,
  );
  if (scalarIndex !== -1) expect(statements.indexOf(batch)).toBeLessThan(scalarIndex);
}

interface HeldEnrollmentWrite {
  readonly key: string;
  wait(operation: Promise<unknown>): Promise<number>;
  release(): void;
}

export interface HeldEnrollmentWrites {
  readonly trace: LearningListTrace;
  readonly holds: readonly HeldEnrollmentWrite[];
}

export function holdEnrollmentWrites(
  source: DataSource,
  keys: readonly string[],
): HeldEnrollmentWrites {
  const gates = keys.map((key) => ({ key, latch: testLatch(), pid: null as number | null }));
  const trace = traceLearningStatements(source, {
    after: async ({ sql, parameters, runner }) => {
      if (!/^update\s+\S+\.learning_enrollments\b/u.test(sql)) return;
      const gate = gates.find(({ key }) => parameters.includes(key));
      if (gate === undefined) return;
      if (gate.pid !== null) throw new Error('Expected only one controlled writer update.');
      gate.pid = await backendPid(runner);
      await gate.latch.pause();
    },
  });
  return {
    trace,
    holds: gates.map(({ key, latch }, index) => ({
      key,
      wait: async (operation) => {
        await awaitTestLatch(latch, operation);
        const pid = gates[index]?.pid;
        if (pid === null || pid === undefined) throw new Error('Expected the writer backend PID.');
        return pid;
      },
      release: () => latch.release(),
    })),
  };
}

interface LearningStatementReceipt {
  readonly relation?: string | undefined;
  readonly mode?: string;
  readonly parameters?: readonly unknown[];
  readonly completedAt?: number | undefined;
  readonly errorCode?: string | undefined;
  readonly proof?: 'batch' | 'scalar';
  readonly currentSelection?: 'witness' | 'recursive';
  readonly returnedRows?: number | undefined;
  readonly sql?: string;
  readonly historyProjection?: boolean;
}

export function reportLearningStatementTrace(
  schedule: string,
  ...attempts: readonly (readonly LearningListStatement[])[]
): void {
  const selected = attempts.map((statements) =>
    statements.flatMap<LearningStatementReceipt>((statement) => {
      const { sql, parameters, completedAt, errorCode } = statement;
      const lock = /\bfor (update|share)(?: of (listing|acquired))?\s*$/u.exec(sql);
      const mode = lock?.[0]?.trim();
      const targetAlias = lock?.[2];
      if (mode !== undefined) {
        return [
          {
            relation:
              targetAlias === 'listing'
                ? 'catalog_course_public_listings'
                : targetAlias === 'acquired'
                  ? 'catalog_course_revisions'
                  : /\bfrom\s+\S+\.(\w+)\b/u.exec(sql)?.[1],
            mode,
            parameters,
            completedAt,
            errorCode,
            ...(isProjectedCurrentSelection(statement) ? { historyProjection: true, sql } : {}),
          },
        ];
      }
      if (isScalarCurrentSelection(statement) || isRecursiveCurrentSelection(statement)) {
        return [
          {
            currentSelection: isScalarCurrentSelection(statement) ? 'witness' : 'recursive',
            parameters,
            completedAt,
            errorCode,
            returnedRows: Array.isArray(statement.result) ? statement.result.length : undefined,
          },
        ];
      }
      if (isBatchProof(statement) || isScalarProof(statement)) {
        return [
          {
            proof: isBatchProof(statement) ? 'batch' : 'scalar',
            parameters,
            completedAt,
            errorCode,
          },
        ];
      }
      if (
        /^(?:start transaction|set transaction isolation level repeatable read|commit|rollback)$/u.test(
          sql,
        )
      ) {
        return [{ sql, completedAt }];
      }
      return [];
    }),
  );
  process.stdout.write(JSON.stringify({ schedule, attempts: selected }) + '\n');
}
