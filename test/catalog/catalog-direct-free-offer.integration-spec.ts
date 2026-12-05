import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

import { DataSource, QueryRunner } from 'typeorm';

import { CatalogDirectFreeOfferUnavailableError } from '../../src/modules/catalog/application/contracts/catalog-direct-free-offer.contracts';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { CatalogDirectFreeOfferReadModelMapper } from '../../src/modules/catalog/infrastructure/persistence/mappers/catalog-direct-free-offer-read-model.mapper';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

describe('Catalog direct free offer manager scope', () => {
  let source: DataSource;
  let plan: IsolatedPostgresPlan;
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const run = await startIsolatedPostgres(plan);
    cleanup = (): Promise<void> => run.cleanup();
    await run.migrate({ createDataSource: createIdentityDataSource });
    source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await source.initialize();
  });

  afterAll(async () => {
    try {
      if (source?.isInitialized) await source.destroy();
    } finally {
      await cleanup?.();
    }
  });

  it('offers an eligible published revision and keeps a paid published revision opaque', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const eligible = await insertPublishedCourse(runner, plan.schemaName, 0);
      const paid = await insertPublishedCourse(runner, plan.schemaName, 1);
      const ports = TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager);

      await expect(
        ports.snapshot.resolve({
          actorId: randomUUID(),
          courseId: eligible.courseId,
          acquiredCourseRevisionId: eligible.revisionId,
        }),
      ).resolves.toMatchObject({
        courseId: eligible.courseId,
        currentPublishedRevisionId: eligible.revisionId,
        restriction: { scope: 'NONE', affectedStableLessonIds: [] },
      });

      const eligibleResult = await ports.directFreeOffer.resolve({
        learnerId: randomUUID(),
        courseId: eligible.courseId,
      });
      const paidResult = await ports.directFreeOffer.resolve({
        learnerId: randomUUID(),
        courseId: paid.courseId,
      });
      expect([eligibleResult, paidResult]).toEqual([
        {
          kind: 'OFFER',
          courseId: eligible.courseId,
          acquiredCourseRevisionId: eligible.revisionId,
        },
        { kind: 'NO_OFFER' },
      ]);
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('denies the same owner across UUID display forms while offering to a distinct learner', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPublishedCourse(runner, plan.schemaName, 0);
      const offer = TypeOrmCatalogLearningSnapshotFactory.withManager(
        runner.manager,
      ).directFreeOffer;
      const canonicalOwnerResult = await offer.resolve({
        learnerId: fixture.ownerId,
        courseId: fixture.courseId,
      });
      const uppercaseOwnerResult = await offer.resolve({
        learnerId: fixture.ownerId.toUpperCase(),
        courseId: fixture.courseId,
      });
      const compactOwnerResult = await offer.resolve({
        learnerId: fixture.ownerId.replaceAll('-', ''),
        courseId: fixture.courseId,
      });
      const bracedOwnerResult = await offer.resolve({
        learnerId: `{${fixture.ownerId}}`,
        courseId: fixture.courseId,
      });
      const distinctLearnerResult = await offer.resolve({
        learnerId: randomUUID(),
        courseId: fixture.courseId,
      });

      expect([
        canonicalOwnerResult,
        uppercaseOwnerResult,
        compactOwnerResult,
        bracedOwnerResult,
      ]).toEqual([
        { kind: 'NO_OFFER' },
        { kind: 'NO_OFFER' },
        { kind: 'NO_OFFER' },
        { kind: 'NO_OFFER' },
      ]);
      expect(distinctLearnerResult).toEqual({
        kind: 'OFFER',
        courseId: fixture.courseId,
        acquiredCourseRevisionId: fixture.revisionId,
      });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('returns opaque NO_OFFER for an unlisted course and leaves the caller transaction usable', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPublishedCourse(runner, plan.schemaName, 0);
      const quoted = `"${plan.schemaName}"`;
      await runner.query(
        `UPDATE ${quoted}.catalog_course_public_visibility_states
            SET listing_state = 'UNLISTED', listing_reason = 'OUTDATED'
          WHERE course_id = $1`,
        [fixture.courseId],
      );
      await runner.query(
        'CREATE TEMPORARY TABLE direct_free_offer_reread (request_key text PRIMARY KEY, value text NOT NULL) ON COMMIT DROP',
      );
      await runner.query(
        'INSERT INTO direct_free_offer_reread (request_key, value) VALUES ($1, $2), ($3, $4)',
        ['requested-key', fixture.revisionId, 'other-key', randomUUID()],
      );
      const offer = TypeOrmCatalogLearningSnapshotFactory.withManager(
        runner.manager,
      ).directFreeOffer;
      const unavailableResult = await offer.resolve({
        learnerId: randomUUID(),
        courseId: fixture.courseId,
      });
      const callerRead = await runner.query(
        'SELECT value FROM direct_free_offer_reread WHERE request_key = $1',
        ['requested-key'],
      );

      expect([unavailableResult, callerRead]).toEqual([
        { kind: 'NO_OFFER' },
        [{ value: fixture.revisionId }],
      ]);
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('raises a cause-free unavailable error for a persistence failure and leaves rollback to the caller', async () => {
    const runner = source.createQueryRunner();
    let rolledBack = false;
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPublishedCourse(runner, plan.schemaName, 0);
      const quoted = `"${plan.schemaName}"`;
      await expect(
        runner.query(`SELECT id FROM ${quoted}.catalog_courses WHERE id = $1`, [fixture.courseId]),
      ).resolves.toEqual([{ id: fixture.courseId }]);
      await runner.query(
        `ALTER TABLE ${quoted}.catalog_course_public_visibility_states RENAME TO catalog_course_public_visibility_states_faulted`,
      );

      let failure: unknown;
      try {
        await TypeOrmCatalogLearningSnapshotFactory.withManager(
          runner.manager,
        ).directFreeOffer.resolve({
          learnerId: randomUUID(),
          courseId: fixture.courseId,
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(CatalogDirectFreeOfferUnavailableError);
      expect(failure).toMatchObject({
        name: 'CatalogDirectFreeOfferUnavailableError',
        code: 'catalog_direct_free_offer_unavailable',
        message: 'Catalog direct free offer is unavailable.',
      });
      expect(failure).not.toHaveProperty('cause');

      await runner.rollbackTransaction();
      rolledBack = true;
      await expect(
        source.query(`SELECT id FROM ${quoted}.catalog_courses WHERE id = $1`, [fixture.courseId]),
      ).resolves.toEqual([]);
    } finally {
      if (!rolledBack && runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('denies WHOLE_COURSE but offers AFFECTED_LESSONS under trusted moderation provenance', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const whole = await insertPublishedCourse(runner, plan.schemaName, 0);
      const affected = await insertPublishedCourse(runner, plan.schemaName, 0);
      const emptyAffected = await insertPublishedCourse(runner, plan.schemaName, 0);
      await setTrustedRestriction(runner, plan.schemaName, whole, 'WHOLE_COURSE');
      await setTrustedRestriction(runner, plan.schemaName, affected, 'AFFECTED_LESSONS');
      await setTrustedRestriction(runner, plan.schemaName, emptyAffected, 'AFFECTED_LESSONS', 0);
      const ports = TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager);
      const offer = ports.directFreeOffer;

      await expect(
        ports.snapshot.resolve({
          actorId: randomUUID(),
          courseId: affected.courseId,
          acquiredCourseRevisionId: affected.revisionId,
        }),
      ).resolves.toMatchObject({
        restriction: { scope: 'AFFECTED_LESSONS', affectedStableLessonIds: [affected.lessonId] },
      });

      const wholeResult = await offer.resolve({
        learnerId: randomUUID(),
        courseId: whole.courseId,
      });
      const affectedResult = await offer.resolve({
        learnerId: randomUUID(),
        courseId: affected.courseId,
      });
      const emptyAffectedResult = await offer.resolve({
        learnerId: randomUUID(),
        courseId: emptyAffected.courseId,
      });
      expect([wholeResult, affectedResult, emptyAffectedResult]).toEqual([
        { kind: 'NO_OFFER' },
        {
          kind: 'OFFER',
          courseId: affected.courseId,
          acquiredCourseRevisionId: affected.revisionId,
        },
        { kind: 'NO_OFFER' },
      ]);
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('fails closed for a null pointer, unknown course, and forged visibility provenance', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const nullPointer = await insertPublishedCourse(runner, plan.schemaName, 0);
      const forged = await insertPublishedCourse(runner, plan.schemaName, 0);
      const quoted = `"${plan.schemaName}"`;
      await runner.query(
        `UPDATE ${quoted}.catalog_courses SET current_published_revision_id = NULL WHERE id = $1`,
        [nullPointer.courseId],
      );
      await runner.query(`UPDATE ${quoted}.catalog_courses SET course_version = 2 WHERE id = $1`, [
        forged.courseId,
      ]);
      const offer = TypeOrmCatalogLearningSnapshotFactory.withManager(
        runner.manager,
      ).directFreeOffer;

      const nullPointerResult = await offer.resolve({
        learnerId: randomUUID(),
        courseId: nullPointer.courseId,
      });
      const unknownResult = await offer.resolve({
        learnerId: randomUUID(),
        courseId: randomUUID(),
      });
      const forgedResult = await offer.resolve({
        learnerId: randomUUID(),
        courseId: forged.courseId,
      });
      expect([nullPointerResult, unknownResult, forgedResult]).toEqual([
        { kind: 'NO_OFFER' },
        { kind: 'NO_OFFER' },
        { kind: 'NO_OFFER' },
      ]);
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('maps malformed raw price facts to opaque NO_OFFER at the isolated mapper boundary', () => {
    const base = {
      courseId: randomUUID(),
      learnerId: randomUUID(),
      courseOwnerId: randomUUID(),
      currentPublishedRevisionId: randomUUID(),
      restrictionScope: 'NONE' as const,
    };

    expect([
      CatalogDirectFreeOfferReadModelMapper.toContract({ ...base, amount: 0.5, currency: 'USD' }),
      CatalogDirectFreeOfferReadModelMapper.toContract({ ...base, amount: 0, currency: 'usd' }),
    ]).toEqual([{ kind: 'NO_OFFER' }, { kind: 'NO_OFFER' }]);
  });
});

interface PublishedCourseFixture {
  readonly courseId: string;
  readonly lessonId: string;
  readonly ownerId: string;
  readonly revisionId: string;
}

async function insertPublishedCourse(
  runner: QueryRunner,
  schema: string,
  priceAmount: number,
): Promise<PublishedCourseFixture> {
  const ownerId = randomUUID();
  const courseId = randomUUID();
  const revisionId = randomUUID();
  const historyId = randomUUID();
  const lessonId = randomUUID();
  const quoted = `"${schema}"`;

  await runner.query(
    `INSERT INTO ${quoted}.identity_users (id, normalized_email, password_hash, created_at, updated_at)
     VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
    [ownerId, `owner-${ownerId}@example.test`],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_courses (id, owner_id, course_version)
     VALUES ($1, $2, 0)`,
    [courseId, ownerId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_revisions
       (id, course_id, revision_number, initial_generation, kind, lifecycle, title, price_amount, price_currency)
     VALUES ($1, $2, 1, 1, 'INITIAL', 'DRAFT', 'published course', $3, 'USD')`,
    [revisionId, courseId, priceAmount],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_revision_lessons
       (course_revision_id, stable_lesson_id, title, lesson_order)
     VALUES ($1, $2, 'published lesson', 0)`,
    [revisionId, lessonId],
  );
  await runner.query(
    `UPDATE ${quoted}.catalog_course_revisions SET lifecycle = 'ACCEPTED' WHERE id = $1`,
    [revisionId],
  );
  await runner.query(
    `UPDATE ${quoted}.catalog_courses
        SET current_published_revision_id = $2, course_version = 1
      WHERE id = $1`,
    [courseId, revisionId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_publication_history
       (id, course_id, published_revision_id, published_by_id, course_version, transition_kind)
     VALUES ($1, $2, $3, $4, 1, 'FIRST_PUBLICATION')`,
    [historyId, courseId, revisionId, ownerId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_public_listings (course_id, publication_history_id)
     VALUES ($1, $2)`,
    [courseId, historyId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_public_visibility_states
       (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
        course_version, marker_history_id, source_kind)
     VALUES ($1, 'LISTED', 'NONE', 'NONE', 'NONE', 1, $2, 'INITIAL_MARKER')`,
    [courseId, historyId],
  );
  return { courseId, lessonId, ownerId, revisionId };
}

type RestrictionScope = 'WHOLE_COURSE' | 'AFFECTED_LESSONS';

async function setTrustedRestriction(
  runner: QueryRunner,
  schema: string,
  fixture: PublishedCourseFixture,
  scope: RestrictionScope,
  affectedCount: 0 | 1 = 1,
): Promise<void> {
  const eventId = randomUUID();
  const quoted = `"${schema}"`;
  await runner.query(`UPDATE ${quoted}.catalog_courses SET course_version = 2 WHERE id = $1`, [
    fixture.courseId,
  ]);
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_public_visibility_events
       (id, course_id, actor_id, action, before_listing_state, before_listing_reason,
        before_restriction_scope, before_restriction_reason, after_listing_state, after_listing_reason,
        after_restriction_scope, after_restriction_reason, expected_course_version, resulting_course_version,
        affected_lesson_count, restriction_reason)
     VALUES ($1, $2, $3, $4, 'LISTED', 'NONE', 'NONE', 'NONE', 'LISTED', 'NONE', $5,
             'SIGNIFICANT_ERROR', 1, 2, $6, 'SIGNIFICANT_ERROR')`,
    [
      eventId,
      fixture.courseId,
      fixture.ownerId,
      scope === 'WHOLE_COURSE' ? 'RESTRICT_WHOLE_COURSE' : 'RESTRICT_AFFECTED_LESSONS',
      scope,
      scope === 'AFFECTED_LESSONS' ? affectedCount : 0,
    ],
  );
  if (scope === 'AFFECTED_LESSONS' && affectedCount === 1) {
    await runner.query(
      `INSERT INTO ${quoted}.catalog_course_public_visibility_event_affected_lessons
         (event_id, stable_lesson_id) VALUES ($1, $2)`,
      [eventId, fixture.lessonId],
    );
  }
  await runner.query(
    `UPDATE ${quoted}.catalog_course_public_visibility_states
        SET restriction_scope = $2, restriction_reason = 'SIGNIFICANT_ERROR', course_version = 2,
            current_event_id = $3, marker_history_id = NULL, source_kind = 'MODERATION_EVENT'
      WHERE course_id = $1`,
    [fixture.courseId, scope, eventId],
  );
}

async function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        rejectPort(new Error('Loopback port allocation returned no numeric port.'));
        return;
      }
      server.close((error) =>
        error === undefined ? resolvePort(address.port) : rejectPort(error),
      );
    });
  });
}
