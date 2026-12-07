import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../src/app.module';
import {
  IMMUTABLE_CONTENT_PROVENANCE_PORT,
  ImmutableContentProvenancePort,
} from '../../src/modules/catalog/application/interfaces/immutable-content-provenance.port';
import {
  STABLE_LESSON_MEMBERSHIP_PORT,
  StableLessonMembershipPort,
} from '../../src/modules/catalog/application/interfaces/stable-lesson-membership.port';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { configureApplication } from '../../src/main';
import { TypeOrmCatalogAuthoringRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import { TypeOrmCatalogImmutableLessonReadFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-immutable-lesson-read.factory';
import { TypeOrmCatalogLearningCourseLockRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-learning-course-lock.repository';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';
import {
  AcceptedCatalogLaterFixture,
  publishCatalogInitial,
  publishCatalogLaterWithManager,
  prepareAcceptedCatalogInitial,
  prepareAcceptedCatalogLater,
} from '../fixtures/catalog-publication-lock.fixture';

describe('Catalog immutable lesson read ports', () => {
  let app: INestApplication;
  let plan: IsolatedPostgresPlan;
  let source: DataSource;
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const run = await startIsolatedPostgres(plan);
    cleanup = (): Promise<void> => run.cleanup();
    await run.migrate({ createDataSource: createIdentityDataSource });
    applyEnvironment(plan);
    source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await source.initialize();
    app = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
    configureApplication(app);
    await app.init();
  });

  afterAll(async () => {
    const failures: unknown[] = [];
    try {
      if (app !== undefined) await app.close();
    } catch (error: unknown) {
      failures.push(error);
    }
    try {
      if (source?.isInitialized) await source.destroy();
    } catch (error: unknown) {
      failures.push(error);
    }
    try {
      await cleanup?.();
    } catch (error: unknown) {
      failures.push(error);
    }
    if (failures.length > 0) throw failures[0];
  });

  it('returns membership only for the exact stable lesson in an immutable selected revision', async () => {
    const fixture = await insertImmutableLessonFixture(source, plan.schemaName);
    const membership = app.get<StableLessonMembershipPort>(STABLE_LESSON_MEMBERSHIP_PORT);
    const before = await readLessonRows(
      source.manager,
      plan.schemaName,
      fixture.effectiveRevisionId,
    );

    await expect(
      membership.resolve({
        acquiredRevisionId: fixture.acquiredRevisionId,
        effectiveRevisionId: fixture.effectiveRevisionId,
        stableLessonId: fixture.memberStableLessonId,
      }),
    ).resolves.toEqual({ member: true });
    await expect(
      membership.resolve({
        acquiredRevisionId: fixture.acquiredRevisionId,
        effectiveRevisionId: fixture.acquiredRevisionId,
        stableLessonId: fixture.memberStableLessonId,
      }),
    ).resolves.toEqual({ member: true });
    await expect(
      membership.resolve({
        acquiredRevisionId: fixture.acquiredRevisionId,
        effectiveRevisionId: fixture.effectiveRevisionId,
        stableLessonId: fixture.sameTitleOrderForeignStableLessonId,
      }),
    ).resolves.toEqual({ member: false });
    await expect(
      membership.resolve({
        acquiredRevisionId: fixture.acquiredRevisionId,
        effectiveRevisionId: fixture.foreignRevisionId,
        stableLessonId: fixture.sameTitleOrderForeignStableLessonId,
      }),
    ).resolves.toEqual({ member: false });
    await expect(
      membership.resolve({
        acquiredRevisionId: fixture.acquiredRevisionId,
        effectiveRevisionId: fixture.foreignRevisionId,
        stableLessonId: fixture.memberStableLessonId,
      }),
    ).resolves.toEqual({ member: false });

    await expect(
      readLessonRows(source.manager, plan.schemaName, fixture.effectiveRevisionId),
    ).resolves.toEqual(before);
  });

  it('returns only the immutable opaque provenance of an exact revision member', async () => {
    const fixture = await insertImmutableLessonFixture(source, plan.schemaName);
    const provenance = app.get<ImmutableContentProvenancePort>(IMMUTABLE_CONTENT_PROVENANCE_PORT);
    const before = await readLessonRows(
      source.manager,
      plan.schemaName,
      fixture.effectiveRevisionId,
    );

    await expect(
      provenance.resolve({
        revisionId: fixture.acquiredRevisionId,
        stableLessonId: fixture.memberStableLessonId,
      }),
    ).resolves.toEqual({ contentProvenanceId: 'opaque-content-reference' });
    await expect(
      provenance.resolve({
        revisionId: fixture.effectiveRevisionId,
        stableLessonId: fixture.memberStableLessonId,
      }),
    ).resolves.toEqual({ contentProvenanceId: null });
    await expect(
      provenance.resolve({
        revisionId: fixture.effectiveRevisionId,
        stableLessonId: fixture.sameTitleOrderForeignStableLessonId,
      }),
    ).resolves.toEqual({ contentProvenanceId: null });
    await expect(
      provenance.resolve({
        revisionId: fixture.foreignRevisionId,
        stableLessonId: fixture.memberStableLessonId,
      }),
    ).resolves.toEqual({ contentProvenanceId: null });

    await expect(
      readLessonRows(source.manager, plan.schemaName, fixture.effectiveRevisionId),
    ).resolves.toEqual(before);
  });

  it('keeps accepted historical MINOR membership while rejecting an accepted sibling MINOR', async () => {
    const fixture = await prepareSiblingMinorFixture(source, plan.schemaName);
    const membership = app.get<StableLessonMembershipPort>(STABLE_LESSON_MEMBERSHIP_PORT);

    await expect(
      membership.resolve({
        acquiredRevisionId: fixture.firstMinorRevisionId,
        effectiveRevisionId: fixture.firstMinorRevisionId,
        stableLessonId: fixture.stableLessonId,
      }),
    ).resolves.toEqual({ member: true });
    await expect(
      membership.resolve({
        acquiredRevisionId: fixture.firstMinorRevisionId,
        effectiveRevisionId: fixture.siblingMinorRevisionId,
        stableLessonId: fixture.stableLessonId,
      }),
    ).resolves.toEqual({ member: false });
  });

  it('reads sealed DRAFT provenance through the caller transaction without a live lifecycle lookup', async () => {
    const actorId = await insertFixtureActor(source, plan.schemaName);
    const moderatorId = await insertFixtureActor(source, plan.schemaName);
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const authoring = new TypeOrmCatalogAuthoringRepository(runner.manager);
      const created = await authoring.createInitial({
        actorId,
        snapshot: {
          title: 'Unpublished immutable provenance',
          description: null,
          priceAmount: 0,
          priceCurrency: 'USD',
          lessons: [
            { title: 'Draft lesson', order: 0, contentProvenanceId: 'draft-opaque-reference' },
          ],
        },
      });
      if (created.currentInitialCandidateId === null)
        throw new Error('Expected initial candidate.');
      const stableLessonId = await readStableLessonId(
        runner.manager,
        plan.schemaName,
        created.currentInitialCandidateId,
      );
      const scoped = TypeOrmCatalogImmutableLessonReadFactory.withManager(runner.manager);
      const moduleProvenance = app.get<ImmutableContentProvenancePort>(
        IMMUTABLE_CONTENT_PROVENANCE_PORT,
      );
      const moduleMembership = app.get<StableLessonMembershipPort>(STABLE_LESSON_MEMBERSHIP_PORT);

      await expect(
        scoped.provenance.resolve({
          revisionId: created.currentInitialCandidateId,
          stableLessonId,
        }),
      ).resolves.toEqual({ contentProvenanceId: 'draft-opaque-reference' });
      await expect(
        scoped.membership.resolve({
          acquiredRevisionId: created.currentInitialCandidateId,
          effectiveRevisionId: created.currentInitialCandidateId,
          stableLessonId,
        }),
      ).resolves.toEqual({ member: false });
      await expect(
        moduleProvenance.resolve({ revisionId: created.currentInitialCandidateId, stableLessonId }),
      ).resolves.toEqual({ contentProvenanceId: null });
      const submitted = await authoring.submitInitial({
        actorId,
        courseId: created.courseId,
        revisionId: created.currentInitialCandidateId,
      });
      if (submitted.kind !== 'submitted') throw new Error('Expected submitted initial candidate.');
      const reviewed = await authoring.reviewInitial({
        actorId: moderatorId,
        courseId: created.courseId,
        revisionId: created.currentInitialCandidateId,
        decision: 'ACCEPT',
        resolvedClassification: null,
        reason: null,
      });
      if (reviewed.kind !== 'reviewed') throw new Error('Expected accepted initial candidate.');
      const published = await authoring.publishInitial({
        actorId: moderatorId,
        courseId: created.courseId,
        revisionId: created.currentInitialCandidateId,
        expectedCourseVersion: 0,
      });
      if (published.kind !== 'published') throw new Error('Expected published initial revision.');
      await expect(
        scoped.membership.resolve({
          acquiredRevisionId: created.currentInitialCandidateId,
          effectiveRevisionId: created.currentInitialCandidateId,
          stableLessonId,
        }),
      ).resolves.toEqual({ member: true });
      await expect(
        moduleMembership.resolve({
          acquiredRevisionId: created.currentInitialCandidateId,
          effectiveRevisionId: created.currentInitialCandidateId,
          stableLessonId,
        }),
      ).resolves.toEqual({ member: false });
      const independent = source.createQueryRunner();
      await independent.connect();
      await independent.startTransaction();
      try {
        await expect(
          new TypeOrmCatalogLearningCourseLockRepository(independent.manager).lock({
            courseId: created.courseId,
          }),
        ).rejects.toMatchObject({ code: 'catalog_learning_course_missing' });
      } finally {
        if (independent.isTransactionActive) await independent.rollbackTransaction();
        await independent.release();
      }
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });
});

interface ImmutableLessonFixture {
  readonly acquiredRevisionId: string;
  readonly effectiveRevisionId: string;
  readonly foreignRevisionId: string;
  readonly memberStableLessonId: string;
  readonly sameTitleOrderForeignStableLessonId: string;
}

interface SiblingMinorFixture {
  readonly firstMinorRevisionId: string;
  readonly siblingMinorRevisionId: string;
  readonly stableLessonId: string;
}

async function insertImmutableLessonFixture(
  dataSource: DataSource,
  schema: string,
): Promise<ImmutableLessonFixture> {
  const later = await prepareAcceptedCatalogLater(
    dataSource,
    schema,
    0,
    'opaque-content-reference',
  );
  const effectiveRevisionId = await dataSource.transaction((manager) =>
    publishCatalogLaterWithManager(manager, later),
  );
  const memberStableLessonId = await readStableLessonId(
    dataSource.manager,
    schema,
    effectiveRevisionId,
  );
  const foreign = await prepareAcceptedCatalogInitial(
    dataSource,
    schema,
    0,
    'foreign-content-reference',
  );
  const foreignRevisionId = await publishCatalogInitial(dataSource, foreign);
  const sameTitleOrderForeignStableLessonId = await readStableLessonId(
    dataSource.manager,
    schema,
    foreignRevisionId,
  );

  return {
    acquiredRevisionId: later.publishedRevisionId,
    effectiveRevisionId,
    foreignRevisionId,
    memberStableLessonId,
    sameTitleOrderForeignStableLessonId,
  };
}

async function prepareSiblingMinorFixture(
  dataSource: DataSource,
  schema: string,
): Promise<SiblingMinorFixture> {
  const first = await prepareAcceptedCatalogLater(dataSource, schema, 0);
  const firstMinorRevisionId = await dataSource.transaction((manager) =>
    publishCatalogLaterWithManager(manager, first),
  );
  const stableLessonId = await readStableLessonId(dataSource.manager, schema, firstMinorRevisionId);
  await rollbackPublishedMinor(dataSource, first);
  const siblingMinorRevisionId = await publishSiblingMinor(dataSource, first, stableLessonId);
  return { firstMinorRevisionId, siblingMinorRevisionId, stableLessonId };
}

async function rollbackPublishedMinor(
  dataSource: DataSource,
  fixture: AcceptedCatalogLaterFixture,
): Promise<void> {
  await dataSource.transaction(async (manager) => {
    const outcome = await new TypeOrmCatalogAuthoringRepository(manager).rollbackMinor({
      actorId: fixture.moderatorId,
      courseId: fixture.courseId,
      revisionId: fixture.revisionId,
      expectedCourseVersion: 2,
      reason: null,
    });
    if (outcome.kind !== 'rolled_back') throw new Error('Expected MINOR rollback.');
  });
}

async function publishSiblingMinor(
  dataSource: DataSource,
  fixture: AcceptedCatalogLaterFixture,
  stableLessonId: string,
): Promise<string> {
  return dataSource.transaction(async (manager) => {
    const repository = new TypeOrmCatalogAuthoringRepository(manager);
    const requested = await repository.requestLater({
      actorId: fixture.ownerId,
      courseId: fixture.courseId,
      basePublishedRevisionId: fixture.publishedRevisionId,
      snapshot: {
        title: 'Sibling immutable correction',
        description: null,
        priceAmount: 0,
        priceCurrency: 'USD',
        lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null, stableLessonId }],
      },
    });
    if (requested.kind !== 'requested') throw new Error('Expected sibling MINOR request.');
    const submitted = await repository.submitLater({
      actorId: fixture.ownerId,
      courseId: fixture.courseId,
      revisionId: requested.revision.revisionId,
    });
    if (submitted.kind !== 'submitted') throw new Error('Expected sibling MINOR submission.');
    const reviewed = await repository.reviewLater({
      actorId: fixture.moderatorId,
      courseId: fixture.courseId,
      revisionId: requested.revision.revisionId,
      decision: 'ACCEPT',
      resolvedClassification: 'MINOR',
      reason: null,
    });
    if (reviewed.kind !== 'reviewed') throw new Error('Expected accepted sibling MINOR.');
    const published = await repository.publishLater({
      actorId: fixture.moderatorId,
      courseId: fixture.courseId,
      revisionId: requested.revision.revisionId,
      expectedCourseVersion: 3,
    });
    if (published.kind !== 'published') throw new Error('Expected sibling MINOR publication.');
    return published.publication.publishedRevisionId;
  });
}

async function readLessonRows(
  manager: EntityManager,
  schema: string,
  revisionId: string,
): Promise<readonly unknown[]> {
  return manager.query(
    `SELECT stable_lesson_id, content_provenance_id
     FROM "${schema}".catalog_course_revision_lessons
     WHERE course_revision_id = $1 ORDER BY stable_lesson_id ASC`,
    [revisionId],
  );
}

async function readStableLessonId(
  manager: EntityManager,
  schema: string,
  revisionId: string,
): Promise<string> {
  const rows = (await manager.query(
    `SELECT stable_lesson_id AS "stableLessonId" FROM "${schema}".catalog_course_revision_lessons
     WHERE course_revision_id = $1`,
    [revisionId],
  )) as readonly { readonly stableLessonId?: unknown }[];
  if (typeof rows[0]?.stableLessonId !== 'string') throw new Error('Expected stable lesson ID.');
  return rows[0].stableLessonId;
}

async function insertFixtureActor(dataSource: DataSource, schema: string): Promise<string> {
  const actorId = randomUUID();
  await dataSource.query(
    `INSERT INTO "${schema}".identity_users (id, normalized_email, password_hash, created_at, updated_at)
     VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
    [actorId, `draft-provenance-${actorId}@example.test`],
  );
  return actorId;
}

function applyEnvironment(plan: IsolatedPostgresPlan): void {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_HOST = plan.environment.IDENTITY_TEST_POSTGRES_HOST;
  process.env.DATABASE_PORT = plan.environment.IDENTITY_TEST_POSTGRES_PORT;
  process.env.DATABASE_USERNAME = plan.environment.IDENTITY_TEST_DATABASE_USER;
  process.env.DATABASE_PASSWORD = plan.environment.IDENTITY_TEST_DATABASE_PASSWORD;
  process.env.DATABASE_NAME = plan.environment.IDENTITY_TEST_DATABASE;
  process.env.DATABASE_SCHEMA = plan.environment.IDENTITY_TEST_SCHEMA;
  process.env.IDENTITY_ORIGIN_ALLOWLIST = 'http://localhost:4200';
  process.env.IDENTITY_BOOTSTRAP_TOKEN = 'immutable-lesson-read-bootstrap-token';
  process.env.IDENTITY_THROTTLE_HMAC_SECRET = randomBytes(32).toString('base64url');
}

async function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error !== undefined || address === null || typeof address === 'string')
          rejectPort(error ?? new Error('Expected loopback port.'));
        else resolvePort(address.port);
      });
    });
  });
}
