import { randomUUID } from 'node:crypto';

import { EntityManager, QueryRunner } from 'typeorm';

import type { CatalogMediaBindingCaptureAttempt } from '../../src/modules/catalog/application/contracts/catalog-media-binding.contracts';
import { CatalogMediaBindingLockedRevisionBridgeProvider } from '../../src/modules/catalog/infrastructure/persistence/catalog-media-binding-locked-revision-bridge.provider';
import {
  mapCatalogMediaBindingRollback,
  TypeOrmCatalogMediaBindingFactory,
} from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import {
  TypeOrmCatalogMediaBindingSealPort,
  TypeOrmCatalogMediaBindingSnapshotPort,
} from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.ports';
import type {
  MediaCatalogBindingBatchResult,
  MediaCatalogBindingObservation,
} from '../../src/modules/media/application/contracts/media-catalog-binding.contracts';
import { TypeOrmMediaCatalogBindingFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-catalog-binding.factory';

import {
  type BindingCourse,
  type BindingDatabase,
  type BindingLesson,
  insertBindingCourse,
  insertLaterPublication,
  insertMediaAssociation,
  newBindingLesson,
  promoteFile,
  readEffects,
  readEnrollmentRows,
  startBindingDatabase,
  traceMedia,
  waitForCourseBlock,
} from './catalog-media-binding.fixture';

const NO_EFFECTS = {
  bindings: [],
  seals: [],
  caller: [],
  foreign: [
    {
      orders: 0,
      order_items: 0,
      direct_free_acquisition_requests: 0,
      unexpected_acquisition_or_enrollment_tables: 0,
    },
  ],
};

describe('Catalog immutable Media binding seal', () => {
  let database: BindingDatabase;

  beforeAll(async () => {
    database = await startBindingDatabase();
  });

  beforeEach(async () => {
    await expect(readEnrollmentRows(database)).resolves.toEqual([]);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (database !== undefined) await expect(readEnrollmentRows(database)).resolves.toEqual([]);
  });

  afterAll(async () => {
    await database?.close();
  });

  it('persists the exact READY facts and complete seal for an eligible Catalog snapshot', async () => {
    const lessons = [
      newBindingLesson('TEXT'),
      { ...newBindingLesson('PDF'), lessonContentVersion: Number.MAX_SAFE_INTEGER },
      newBindingLesson('VIDEO'),
    ];
    const absence = newBindingLesson(null);
    const target = await insertBindingCourse(database, [...lessons, absence]);
    for (const lesson of lessons) {
      await insertMediaAssociation(database, target, lesson);
      if (lesson.contentKind !== 'TEXT') await promoteFile(database, lesson);
    }
    const requested = [...lessons, absence].sort((a, b) =>
      a.stableLessonId.localeCompare(b.stableLessonId),
    );
    const media = traceMedia();
    const captureCalls = traceCapture();
    const sentinel = randomUUID();

    await database.source.transaction(async (manager) => {
      const composition = TypeOrmCatalogMediaBindingFactory.withManager(manager);
      expect(media.factory).toHaveBeenCalledTimes(0);
      const query = traceQueries(manager);
      await expect(
        composition.sealService.sealForAcquisition({
          catalogSnapshotId: target.catalogSnapshotId,
        }),
      ).resolves.toEqual({
        kind: 'SEALED',
        catalogSnapshotId: target.catalogSnapshotId,
        membershipCount: 4,
        bindingCount: 3,
        absenceCount: 1,
      });
      expect(media.factory).toHaveBeenCalledTimes(1);
      expect(captureCalls.snapshot).toHaveBeenCalledTimes(1);
      expect(captureCalls.provider).toHaveBeenCalledTimes(1);
      expect(captureCalls.provider).toHaveBeenCalledWith({
        courseRevisionId: target.catalogSnapshotId,
      });
      expect(captureCalls.seal).toHaveBeenCalledTimes(1);
      expect(media.factory.mock.calls[0]?.[0].manager).toBe(manager);
      expect(media.factory.mock.calls[0]?.[0].courseRevisionId).toBe(target.catalogSnapshotId);
      expect(media.requests).toEqual([
        {
          entries: requested.map(({ stableLessonId, contentProvenanceId }) => ({
            stableLessonId,
            contentProvenanceId,
          })),
        },
      ]);
      expect(sealWrites(query)).toHaveLength(1);
      expect(courseLocks(query)).toHaveLength(1);
      expectSourceLockOrder(query);
      await markCaller(database, manager, sentinel);
    });

    expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual({
      ...NO_EFFECTS,
      bindings: requested.filter((lesson) => lesson.contentKind !== null).map(persistedBinding),
      seals: [{ membership_count: 4, binding_count: 3, absence_count: 1 }],
      caller: [{ id: sentinel }],
    });

    const resolvedLesson = lessons[0];
    if (resolvedLesson === undefined) throw new Error('Expected READY reference fixture.');
    await expectImmutableRows(database, target, resolvedLesson, absence);
    media.factory.mockClear();
    media.requests.length = 0;
    captureCalls.snapshot.mockClear();
    captureCalls.provider.mockClear();
    captureCalls.seal.mockClear();
    media.factory.mockReturnValue({ kind: 'UNAVAILABLE' });
    await database.source.transaction(async (manager) => {
      const query = traceQueries(manager);
      const { sealService } = TypeOrmCatalogMediaBindingFactory.withManager(manager);
      await expect(
        sealService.sealForAcquisition({
          catalogSnapshotId: target.catalogSnapshotId,
        }),
      ).resolves.toMatchObject({
        kind: 'ALREADY_SEALED',
        catalogSnapshotId: target.catalogSnapshotId,
      });
      const readExport = await TypeOrmCatalogMediaBindingFactory.createMediaReadExport({ manager });
      expect(Object.keys(readExport)).toEqual(['readPort']);
      await expect(readExport.readPort.resolve(exactKey(target, resolvedLesson))).resolves.toEqual(
        found(resolvedLesson),
      );
      await expect(
        readExport.readPort.resolve({
          ...exactKey(target, resolvedLesson),
          expectedLessonContentVersion: 0,
        }),
      ).resolves.toEqual(found(resolvedLesson));
      await expect(
        readExport.readPort.resolve({
          ...exactKey(target, resolvedLesson),
          expectedLessonContentVersion: 1,
        }),
      ).resolves.toEqual({ kind: 'VERSION_MISMATCH' });
      const maxVersion = lessons.find(
        (lesson) => lesson.lessonContentVersion === Number.MAX_SAFE_INTEGER,
      );
      if (maxVersion === undefined) throw new Error('Expected the maximum safe version fixture.');
      await expect(
        readExport.readPort.resolve({
          ...exactKey(target, maxVersion),
          expectedLessonContentVersion: Number.MAX_SAFE_INTEGER,
        }),
      ).resolves.toEqual(found(maxVersion));
      await expect(readExport.readPort.resolve(exactKey(target, absence))).resolves.toEqual({
        kind: 'ABSENT',
      });
      await expect(
        readExport.readPort.resolve({
          ...exactKey(target, resolvedLesson),
          stableLessonId: randomUUID(),
        }),
      ).resolves.toEqual({ kind: 'ABSENT' });
      expect(media.factory).toHaveBeenCalledTimes(0);
      expect(captureCalls.snapshot).toHaveBeenCalledTimes(1);
      expect(captureCalls.provider).not.toHaveBeenCalled();
      expect(captureCalls.seal).not.toHaveBeenCalled();
      expect(media.requests).toHaveLength(0);
      expect(sealWrites(query)).toHaveLength(0);
    });
  });

  it('fails closed with the cause-free typed read error outside a caller transaction', async () => {
    const media = traceMedia();
    const read = TypeOrmCatalogMediaBindingFactory.createMediaReadExport({
      manager: database.source.manager,
    });
    await expect(read).rejects.toMatchObject({ code: 'cmb_media_read_export_unavailable' });
    await expect(read).rejects.not.toHaveProperty('cause');
    expect(media.factory).not.toHaveBeenCalled();
  });

  it('rolls back the caller sentinel for an eligible snapshot with an exact durable NOT_READY and seals on retry', async () => {
    const pending = newBindingLesson('VIDEO');
    const ready = newBindingLesson('TEXT');
    const target = await insertBindingCourse(database, [pending, ready]);
    const { schema, source } = database;
    await insertMediaAssociation(database, target, pending);
    await insertMediaAssociation(database, target, ready);
    await expect(
      source.query(
        `SELECT r.lifecycle, f.state FROM ${schema}.catalog_course_revisions r
       JOIN ${schema}.catalog_course_publication_history h
         ON h.published_revision_id = r.id AND h.course_id = r.course_id
       JOIN ${schema}.media_source_associations a ON a.course_revision_id = r.id
       JOIN ${schema}.media_file_operations f ON f.association_id = a.id
       WHERE r.id = $1 AND a.stable_lesson_id = $2 AND a.content_provenance_id = $3`,
        [target.catalogSnapshotId, pending.stableLessonId, pending.contentProvenanceId],
      ),
    ).resolves.toEqual([{ lifecycle: 'ACCEPTED', state: 'PENDING' }]);

    const media = traceMedia();
    const sentinel = randomUUID();
    const captureCalls = traceCapture();
    let query: QueryTrace | undefined;
    await expect(
      source
        .transaction(async (manager) => {
          await markCaller(database, manager, sentinel);
          query = traceQueries(manager);
          return seal(manager, target.catalogSnapshotId);
        })
        .catch(mapCatalogMediaBindingRollback),
    ).resolves.toEqual({
      kind: 'NOT_READY',
      code: 'MEDIA_CONTENT_NOT_READY',
      catalogSnapshotId: target.catalogSnapshotId,
    });
    expect(media.factory).toHaveBeenCalledTimes(1);
    expect(captureCalls.provider).toHaveBeenCalledTimes(1);
    expect(captureCalls.seal).not.toHaveBeenCalled();
    expect(media.factory.mock.calls[0]?.[0].manager.queryRunner?.isTransactionActive).toBe(false);
    expect(media.requests).toHaveLength(1);
    expect(media.observations).toEqual([
      expect.objectContaining({
        kind: 'RESOLVED',
        observations: expect.arrayContaining([
          {
            kind: 'NOT_READY',
            stableLessonId: pending.stableLessonId,
            contentProvenanceId: pending.contentProvenanceId,
          },
        ]),
      }),
    ]);
    expect(sealWrites(query)).toHaveLength(0);
    expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual(NO_EFFECTS);

    await promoteFile(database, pending);
    await expect(
      source.query(
        `SELECT state, verified_at IS NOT NULL AS verified FROM ${schema}.media_file_operations WHERE association_id = $1`,
        [pending.associationId],
      ),
    ).resolves.toEqual([{ state: 'READY', verified: true }]);
    await expect(
      source.transaction(async (manager) => {
        const result = await seal(manager, target.catalogSnapshotId);
        await markCaller(database, manager, sentinel);
        return result;
      }),
    ).resolves.toMatchObject({
      kind: 'SEALED',
      membershipCount: 2,
      bindingCount: 2,
      absenceCount: 0,
    });
    expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual({
      ...NO_EFFECTS,
      bindings: [pending, ready]
        .sort((a, b) => a.stableLessonId.localeCompare(b.stableLessonId))
        .map(persistedBinding),
      seals: [{ membership_count: 2, binding_count: 2, absence_count: 0 }],
      caller: [{ id: sentinel }],
    });
  });

  it.each(['later', 'null'])(
    'seals and reads exactly historical R when the current pointer is %s',
    async (pointer) => {
      const { source, schema } = database;
      const target = await insertBindingCourse(database, [newBindingLesson('TEXT')]);
      const later = await insertLaterPublication(database, target);
      await insertMediaAssociation(database, later, later.lesson);
      if (pointer === 'null') {
        await source.query(
          `UPDATE ${schema}.catalog_courses SET current_published_revision_id = NULL WHERE id = $1`,
          [target.courseId],
        );
      }
      await expect(
        source.query(
          `SELECT current_published_revision_id FROM ${schema}.catalog_courses WHERE id = $1`,
          [target.courseId],
        ),
      ).resolves.toEqual([
        { current_published_revision_id: pointer === 'null' ? null : later.catalogSnapshotId },
      ]);
      await source.transaction(async (manager) => {
        // Global media reads would only see the unrelated current revision. The exact R fact is uncommitted.
        await insertMediaAssociation(database, target, target.lesson, manager);
        await expect(seal(manager, target.catalogSnapshotId)).resolves.toMatchObject({
          kind: 'SEALED',
        });
        const { readPort } = await TypeOrmCatalogMediaBindingFactory.createMediaReadExport({
          manager,
        });
        await expect(readPort.resolve(exactKey(target, target.lesson))).resolves.toEqual(
          found(target.lesson),
        );
        await expect(readPort.resolve(exactKey(later, later.lesson))).resolves.toEqual({
          kind: 'ABSENT',
        });
        await source.transaction(async (outside) => {
          const { readPort: independentRead } =
            await TypeOrmCatalogMediaBindingFactory.createMediaReadExport({ manager: outside });
          await expect(independentRead.resolve(exactKey(target, target.lesson))).resolves.toEqual({
            kind: 'ABSENT',
          });
        });
      });
      await source.transaction(async (manager) => {
        await expect(seal(manager, later.catalogSnapshotId)).resolves.toMatchObject({
          kind: 'SEALED',
        });
        const { readPort } = await TypeOrmCatalogMediaBindingFactory.createMediaReadExport({
          manager,
        });
        await expect(
          readPort.resolve({ ...exactKey(later, later.lesson), expectedLessonContentVersion: 1 }),
        ).resolves.toEqual(found(later.lesson));
        await expect(
          readPort.resolve({ ...exactKey(target, target.lesson), expectedLessonContentVersion: 1 }),
        ).resolves.toEqual({ kind: 'VERSION_MISMATCH' });
      });
    },
  );

  it('seals a zero-member snapshot with a complete zero-count seal', async () => {
    const target = await insertBindingCourse(database, []);
    const media = traceMedia();
    await expect(
      database.source.transaction((manager) => seal(manager, target.catalogSnapshotId)),
    ).resolves.toEqual({
      kind: 'SEALED',
      catalogSnapshotId: target.catalogSnapshotId,
      membershipCount: 0,
      bindingCount: 0,
      absenceCount: 0,
    });
    expect(media.requests).toEqual([{ entries: [] }]);
    expect(await readEffects(database, target.catalogSnapshotId, randomUUID())).toEqual({
      ...NO_EFFECTS,
      seals: [{ membership_count: 0, binding_count: 0, absence_count: 0 }],
    });
  });

  it('observes an existing Enrollment and preserves every persisted field through a real Media seal', async () => {
    const lesson = newBindingLesson('TEXT');
    const target = await insertBindingCourse(database, [lesson]);
    await insertMediaAssociation(database, target, lesson);
    const enrollmentId = randomUUID();
    const acquisitionId = randomUUID();
    const orderId = randomUUID();
    const attemptId = randomUUID();
    await database.source.query(
      `INSERT INTO ${database.schema}.learning_enrollments
         (enrollment_id, acquisition_id, learner_id, course_id, acquired_course_revision_id,
          captured_order_id, captured_attempt_reservation_id, captured_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-12-12T00:00:00Z', 'ACTIVE')`,
      [
        enrollmentId,
        acquisitionId,
        target.ownerId,
        target.courseId,
        target.catalogSnapshotId,
        orderId,
        attemptId,
      ],
    );
    try {
      const before = await readEnrollmentRows(database);
      expect(before).toEqual([
        expect.objectContaining({
          enrollment_id: enrollmentId,
          acquisition_id: acquisitionId,
          learner_id: target.ownerId,
          course_id: target.courseId,
          acquired_course_revision_id: target.catalogSnapshotId,
          captured_order_id: orderId,
          captured_attempt_reservation_id: attemptId,
          status: 'ACTIVE',
        }),
      ]);
      await expect(
        database.source.transaction((manager) => seal(manager, target.catalogSnapshotId)),
      ).resolves.toEqual({
        kind: 'SEALED',
        catalogSnapshotId: target.catalogSnapshotId,
        membershipCount: 1,
        bindingCount: 1,
        absenceCount: 0,
      });
      await expect(readEnrollmentRows(database)).resolves.toEqual(before);
      expect(await readEffects(database, target.catalogSnapshotId, randomUUID())).toEqual({
        ...NO_EFFECTS,
        bindings: [persistedBinding(lesson)],
        seals: [{ membership_count: 1, binding_count: 1, absence_count: 0 }],
      });
    } finally {
      await database.source.query(
        `DELETE FROM ${database.schema}.learning_enrollments WHERE enrollment_id = $1`,
        [enrollmentId],
      );
    }
  });

  it('preserves empty opaque Catalog provenance when the Media collaborator supplies an exact READY fact', async () => {
    // Legacy Catalog provenance may be empty. The delivered Media declaration path cannot create this fact.
    const member = { ...newBindingLesson(null), contentProvenanceId: '' };
    const target = await insertBindingCourse(database, [member]);
    const resolveBatch = jest.fn(async (): Promise<MediaCatalogBindingBatchResult> => ({
      kind: 'RESOLVED',
      observations: [
        {
          kind: 'READY',
          stableLessonId: member.stableLessonId,
          contentProvenanceId: '',
          contentRef: member.contentRef,
          contentKind: 'TEXT',
          lessonContentVersion: 0,
        },
      ],
    }));
    jest
      .spyOn(TypeOrmMediaCatalogBindingFactory, 'createForLockedRevision')
      .mockReturnValue({ kind: 'CONSTRUCTED', bridge: { resolveBatch } });
    await expect(
      database.source.transaction((manager) => seal(manager, target.catalogSnapshotId)),
    ).resolves.toMatchObject({
      kind: 'SEALED',
      membershipCount: 1,
      bindingCount: 1,
      absenceCount: 0,
    });
    expect(resolveBatch).toHaveBeenCalledWith({
      entries: [{ stableLessonId: member.stableLessonId, contentProvenanceId: '' }],
    });
    await expect(
      database.source.query(
        `SELECT content_provenance_id FROM ${database.schema}.catalog_media_bindings WHERE catalog_snapshot_id = $1`,
        [target.catalogSnapshotId],
      ),
    ).resolves.toEqual([{ content_provenance_id: '' }]);
  });

  it.each([
    ['missing', 'SNAPSHOT_NOT_FOUND'],
    ['draft', 'REVISION_NOT_ACCEPTED'],
    ['without history', 'PUBLICATION_PROVENANCE_MISSING'],
  ])('rejects a %s revision before constructing Media', async (scenario, reason) => {
    const target = await insertBindingCourse(database, [newBindingLesson(null)], false);
    const { source, schema } = database;
    if (scenario === 'without history') {
      await source.query(
        `UPDATE ${schema}.catalog_course_revisions SET lifecycle = 'ACCEPTED' WHERE id = $1`,
        [target.catalogSnapshotId],
      );
    }
    const snapshotId = scenario === 'missing' ? randomUUID() : target.catalogSnapshotId;
    const media = traceMedia();
    const sentinel = randomUUID();
    await expect(
      source
        .transaction(async (manager) => {
          await markCaller(database, manager, sentinel);
          return seal(manager, snapshotId);
        })
        .catch(mapCatalogMediaBindingRollback),
    ).rejects.toMatchObject({ code: reason });
    expect(media.factory).not.toHaveBeenCalled();
    expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual(NO_EFFECTS);
  });

  it.each(['construction', 'dependency blocked', 'construction throw', 'batch'])(
    'rolls back an authoritative Media %s failure',
    async (stage) => {
      const target = await insertBindingCourse(database, [newBindingLesson('TEXT')]);
      await insertMediaAssociation(database, target, target.lesson);
      const media =
        stage === 'batch'
          ? undefined
          : jest.spyOn(TypeOrmMediaCatalogBindingFactory, 'createForLockedRevision');
      if (stage === 'construction') media?.mockReturnValue({ kind: 'UNAVAILABLE' });
      if (stage === 'dependency blocked') media?.mockReturnValue({ kind: 'DEPENDENCY_BLOCKED' });
      if (stage === 'construction throw')
        media?.mockImplementation(() => {
          throw new Error('Synthetic supplier failure.');
        });
      const { source, schema } = database;
      const captureCalls = traceCapture();
      const locker = source.createQueryRunner();
      const sentinel = randomUUID();
      let query: QueryTrace | undefined;
      try {
        if (stage === 'batch') {
          await locker.startTransaction();
          await locker.query(
            `LOCK TABLE ${schema}.media_source_associations IN ACCESS EXCLUSIVE MODE`,
          );
        }
        await expect(
          source
            .transaction(async (manager) => {
              await markCaller(database, manager, sentinel);
              if (stage === 'batch') await manager.query("SET LOCAL lock_timeout = '400ms'");
              query = traceQueries(manager);
              return seal(manager, target.catalogSnapshotId);
            })
            .catch(mapCatalogMediaBindingRollback),
        ).resolves.toEqual({
          kind: 'UNAVAILABLE',
          code: 'MEDIA_BRIDGE_UNAVAILABLE',
        });
        expect(sealWrites(query)).toHaveLength(0);
        if (stage === 'batch') {
          expect(query?.filter(([sql]) => sql.includes('media_source_associations'))).toHaveLength(
            1,
          );
        } else {
          expect(media).toHaveBeenCalledTimes(1);
        }
        expect(captureCalls.provider).toHaveBeenCalledTimes(1);
        expect(captureCalls.seal).not.toHaveBeenCalled();
        expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual(NO_EFFECTS);
      } finally {
        await releaseRunner(locker);
      }
    },
  );

  it('rejects a missing real non-null Media fact even when the current revision has a matching lesson and provenance', async () => {
    const target = await insertBindingCourse(database, [newBindingLesson('TEXT')]);
    const later = await insertLaterPublication(database, target);
    await insertMediaAssociation(database, later, later.lesson);
    const media = traceMedia();
    const sentinel = randomUUID();
    await expect(
      database.source
        .transaction(async (manager) => {
          await markCaller(database, manager, sentinel);
          return seal(manager, target.catalogSnapshotId);
        })
        .catch(mapCatalogMediaBindingRollback),
    ).rejects.toMatchObject({ code: 'TYPE_MISMATCH' });
    expect(media.requests).toHaveLength(1);
    expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual(NO_EFFECTS);
  });

  it('rolls back the complete write and the caller when the seal insert fails after binding insertion', async () => {
    const target = await insertBindingCourse(database, [newBindingLesson('TEXT')]);
    await insertMediaAssociation(database, target, target.lesson);
    const { source, schema } = database;
    const sentinel = randomUUID();
    // This local constraint injects only the targeted seal failure, after a normal accepted Media result.
    await source.query(`ALTER TABLE ${schema}.catalog_media_binding_seals
      ADD CONSTRAINT cmb_test_refuse_target_seal CHECK (catalog_snapshot_id <> '${target.catalogSnapshotId}')`);
    let query: QueryTrace | undefined;
    try {
      await expect(
        source
          .transaction(async (manager) => {
            await markCaller(database, manager, sentinel);
            query = traceQueries(manager);
            return seal(manager, target.catalogSnapshotId);
          })
          .catch(mapCatalogMediaBindingRollback),
      ).rejects.toBeInstanceOf(Error);
      if (query === undefined) throw new Error('Expected the caller transaction to reach writes.');
      const inserts = query.map(([sql]) => sql.replaceAll('"', '').toLowerCase());
      const bindingInsert = inserts.findIndex((sql) =>
        /insert\s+into\s+[a-z0-9_.]*catalog_media_bindings\b/u.test(sql),
      );
      const sealInsert = inserts.findIndex((sql) =>
        /insert\s+into\s+[a-z0-9_.]*catalog_media_binding_seals\b/u.test(sql),
      );
      expect(bindingInsert).toBeGreaterThanOrEqual(0);
      expect(sealInsert).toBeGreaterThan(bindingInsert);
      expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual(NO_EFFECTS);
    } finally {
      await source.query(
        `ALTER TABLE ${schema}.catalog_media_binding_seals DROP CONSTRAINT cmb_test_refuse_target_seal`,
      );
    }
  });

  it.each([
    'wrong lesson',
    'wrong provenance',
    'duplicate',
    'omitted',
    'empty ref',
    'unsafe version',
    'unexpected absence',
  ])('rejects a Media batch with %s before any seal write', async (defect) => {
    const target = await insertBindingCourse(database, [newBindingLesson('TEXT')]);
    const resolveBatch = jest.fn(async (): Promise<MediaCatalogBindingBatchResult> => ({
      kind: 'RESOLVED',
      observations: badObservations(target.lesson, defect),
    }));
    const media = jest
      .spyOn(TypeOrmMediaCatalogBindingFactory, 'createForLockedRevision')
      .mockReturnValue({ kind: 'CONSTRUCTED', bridge: { resolveBatch } });
    const sentinel = randomUUID();
    let query: QueryTrace | undefined;
    await expect(
      database.source
        .transaction(async (manager) => {
          await markCaller(database, manager, sentinel);
          query = traceQueries(manager);
          return seal(manager, target.catalogSnapshotId);
        })
        .catch(mapCatalogMediaBindingRollback),
    ).rejects.toBeInstanceOf(Error);
    expect(media).toHaveBeenCalledTimes(1);
    expect(resolveBatch).toHaveBeenCalledTimes(1);
    expect(sealWrites(query)).toHaveLength(0);
    expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual(NO_EFFECTS);
  });

  it('serializes two independent callers at the Course lock and commits exactly one seal', async () => {
    const target = await insertBindingCourse(database, [newBindingLesson('TEXT')]);
    await insertMediaAssociation(database, target, target.lesson);
    const media = traceMedia();
    const first = database.source.createQueryRunner();
    const second = database.source.createQueryRunner();
    try {
      await first.startTransaction();
      await second.startTransaction();
      const firstPid = await backendPid(first);
      const secondPid = await backendPid(second);
      expect(firstPid).not.toBe(secondPid);
      await expect(seal(first.manager, target.catalogSnapshotId)).resolves.toMatchObject({
        kind: 'SEALED',
      });
      const follow = seal(second.manager, target.catalogSnapshotId);
      void follow.catch(() => undefined);
      try {
        await waitForCourseBlock(database, secondPid, firstPid);
        expect(media.factory).toHaveBeenCalledTimes(1);
        await first.commitTransaction();
        await expect(follow).resolves.toMatchObject({ kind: 'ALREADY_SEALED' });
        await second.commitTransaction();
      } finally {
        // Release the blocker before waiting for the second connection on a failed assertion.
        if (first.isTransactionActive) await first.rollbackTransaction();
        await follow.catch(() => undefined);
      }
    } finally {
      await releaseRunner(first);
      await releaseRunner(second);
    }
    expect(media.factory).toHaveBeenCalledTimes(1);
    expect(media.requests).toHaveLength(1);
    expect(await readEffects(database, target.catalogSnapshotId, randomUUID())).toEqual({
      ...NO_EFFECTS,
      bindings: [persistedBinding(target.lesson)],
      seals: [{ membership_count: 1, binding_count: 1, absence_count: 0 }],
    });
  });

  it('seals with caller constraints immediate and preserves unrelated immediate checks', async () => {
    const target = await insertBindingCourse(database, [newBindingLesson('TEXT')]);
    await insertMediaAssociation(database, target, target.lesson);
    const sentinel = randomUUID();
    await expect(
      database.source.transaction(async (manager) => {
        await manager.query(
          'CREATE TEMP TABLE cmb_constraint_parent (id integer PRIMARY KEY) ON COMMIT DROP',
        );
        await manager.query(`CREATE TEMP TABLE cmb_constraint_child (
        parent_id integer REFERENCES cmb_constraint_parent(id) DEFERRABLE INITIALLY DEFERRED
      ) ON COMMIT DROP`);
        await manager.query('SET CONSTRAINTS ALL IMMEDIATE');
        await markCaller(database, manager, sentinel);
        const attempt = await seal(manager, target.catalogSnapshotId);

        await manager.query('SAVEPOINT cmb_immediate_check');
        try {
          await expect(
            manager.query('INSERT INTO cmb_constraint_child (parent_id) VALUES (1)'),
          ).rejects.toMatchObject({
            driverError: { code: '23503', table: 'cmb_constraint_child' },
          });
        } finally {
          await manager.query('ROLLBACK TO SAVEPOINT cmb_immediate_check');
          await manager.query('RELEASE SAVEPOINT cmb_immediate_check');
        }
        return attempt;
      }),
    ).resolves.toEqual({
      kind: 'SEALED',
      catalogSnapshotId: target.catalogSnapshotId,
      membershipCount: 1,
      bindingCount: 1,
      absenceCount: 0,
    });
    expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual({
      ...NO_EFFECTS,
      bindings: [persistedBinding(target.lesson)],
      seals: [{ membership_count: 1, binding_count: 1, absence_count: 0 }],
      caller: [{ id: sentinel }],
    });
  });

  it('classifies a stale repeatable-read snapshot as retryable and a fresh caller sees the one committed seal', async () => {
    const target = await insertBindingCourse(database, [newBindingLesson('TEXT')]);
    await insertMediaAssociation(database, target, target.lesson);
    const { source, schema } = database;
    const media = traceMedia();
    const captureCalls = traceCapture();
    const sentinel = randomUUID();
    const winner = source.createQueryRunner();
    const loser = source.createQueryRunner();
    const selectSeal = `SELECT catalog_snapshot_id FROM ${schema}.catalog_media_binding_seals WHERE catalog_snapshot_id = $1`;
    const key = [target.catalogSnapshotId];
    try {
      await winner.startTransaction('READ COMMITTED');
      await loser.startTransaction('REPEATABLE READ');
      const winnerPid = await backendPid(winner);
      const loserPid = await backendPid(loser);
      expect(winnerPid).not.toBe(loserPid);
      await expect(loser.query('SHOW transaction_isolation')).resolves.toEqual([
        { transaction_isolation: 'repeatable read' },
      ]);
      await expect(loser.query(selectSeal, key)).resolves.toEqual([]);
      await markCaller(database, loser.manager, sentinel);
      await expect(seal(winner.manager, target.catalogSnapshotId)).resolves.toMatchObject({
        kind: 'SEALED',
      });

      const follow = seal(loser.manager, target.catalogSnapshotId);
      void follow.catch(() => undefined);
      try {
        await waitForCourseBlock(database, loserPid, winnerPid);
        await winner.commitTransaction();
        await expect(source.query(selectSeal, key)).resolves.toEqual([
          { catalog_snapshot_id: target.catalogSnapshotId },
        ]);
        await expect(follow).rejects.toMatchObject({ code: 'LOCK_FAILURE' });
      } finally {
        if (winner.isTransactionActive) await winner.rollbackTransaction();
        await follow.catch(() => undefined);
      }
    } finally {
      await releaseRunner(winner);
      await releaseRunner(loser);
    }

    const oneSeal = {
      ...NO_EFFECTS,
      bindings: [persistedBinding(target.lesson)],
      seals: [{ membership_count: 1, binding_count: 1, absence_count: 0 }],
    };
    expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual(oneSeal);
    const previousFactoryCalls = media.factory.mock.calls.length;
    const previousSealCalls = captureCalls.seal.mock.calls.length;
    await expect(
      source.transaction('REPEATABLE READ', async (manager) => {
        await markCaller(database, manager, sentinel);
        return seal(manager, target.catalogSnapshotId);
      }),
    ).resolves.toEqual({ kind: 'ALREADY_SEALED', catalogSnapshotId: target.catalogSnapshotId });
    expect(media.factory).toHaveBeenCalledTimes(previousFactoryCalls);
    expect(captureCalls.seal).toHaveBeenCalledTimes(previousSealCalls);
    expect(await readEffects(database, target.catalogSnapshotId, sentinel)).toEqual({
      ...oneSeal,
      caller: [{ id: sentinel }],
    });
  });
});

interface SnapshotLessonKey {
  readonly catalogSnapshotId: string;
  readonly stableLessonId: string;
}

interface ExpectedFound {
  readonly kind: 'FOUND';
  readonly contentRef: string;
  readonly contentKind: string | null;
  readonly lessonContentVersion: number;
}

interface PersistedBinding {
  readonly stable_lesson_id: string;
  readonly content_ref: string;
  readonly lesson_content_version: string;
  readonly content_kind: string | null;
}

type QueryTrace = readonly (readonly [string, ...unknown[]])[];

function exactKey(target: BindingCourse, lesson: BindingLesson): SnapshotLessonKey {
  return { catalogSnapshotId: target.catalogSnapshotId, stableLessonId: lesson.stableLessonId };
}

function seal(
  manager: EntityManager,
  catalogSnapshotId: string,
): Promise<CatalogMediaBindingCaptureAttempt> {
  return TypeOrmCatalogMediaBindingFactory.withManager(manager).sealService.sealForAcquisition({
    catalogSnapshotId,
  });
}

function found(lesson: BindingLesson): ExpectedFound {
  return {
    kind: 'FOUND',
    contentRef: lesson.contentRef,
    contentKind: lesson.contentKind,
    lessonContentVersion: lesson.lessonContentVersion,
  };
}

function persistedBinding(lesson: BindingLesson): PersistedBinding {
  return {
    stable_lesson_id: lesson.stableLessonId,
    content_ref: lesson.contentRef,
    lesson_content_version: String(lesson.lessonContentVersion),
    content_kind: lesson.contentKind,
  };
}

async function markCaller(
  database: BindingDatabase,
  manager: EntityManager,
  sentinel: string,
): Promise<void> {
  await manager.query(`INSERT INTO ${database.schema}.cmb_test_caller_effects (id) VALUES ($1)`, [
    sentinel,
  ]);
}

function traceQueries(manager: EntityManager): QueryTrace {
  if (manager.queryRunner === undefined)
    throw new Error('Expected a caller-owned transaction runner.');
  return jest.spyOn(manager.queryRunner, 'query').mock.calls;
}

interface CaptureTrace {
  readonly snapshot: jest.SpyInstance;
  readonly provider: jest.SpyInstance;
  readonly seal: jest.SpyInstance;
}

function traceCapture(): CaptureTrace {
  return {
    snapshot: jest.spyOn(TypeOrmCatalogMediaBindingSnapshotPort.prototype, 'lockDescribeForSeal'),
    provider: jest.spyOn(
      CatalogMediaBindingLockedRevisionBridgeProvider.prototype,
      'createForLockedRevision',
    ),
    seal: jest.spyOn(TypeOrmCatalogMediaBindingSealPort.prototype, 'seal'),
  };
}

function sealWrites(query: QueryTrace | undefined): readonly string[] {
  if (query === undefined) throw new Error('Seal did not reach the actual transaction.');
  return query
    .map(([sql]) => sql.replaceAll('"', '').toLowerCase())
    .filter((sql) => /insert\s+into\s+[a-z0-9_.]*catalog_media_binding_seals\b/u.test(sql));
}

function lockQueries(query: QueryTrace): readonly string[] {
  return query
    .map(([sql]) => sql.replaceAll('"', '').toLowerCase())
    .filter((sql) => /for\s+(?:(?:no\s+key\s+)?update|(?:key\s+)?share)\b/u.test(sql));
}

function courseLocks(query: QueryTrace): readonly string[] {
  return lockQueries(query).filter((sql) => /\bcatalog_courses\b/u.test(sql));
}

function expectSourceLockOrder(query: QueryTrace): void {
  const locks = lockQueries(query);
  expect(locks[0]).toContain('catalog_courses');
  const expected = [
    'catalog_courses',
    'catalog_course_revisions',
    'catalog_course_publication_history',
    'catalog_course_revision_lessons',
    'catalog_media_bindings',
    'catalog_media_binding_seals',
  ];
  let previous = -1;
  for (const table of expected) {
    const index = locks.findIndex((sql) => sql.includes(table));
    expect(index).toBeGreaterThan(previous);
    previous = index;
  }
}

function badObservations(
  lesson: BindingLesson,
  defect: string,
): readonly MediaCatalogBindingObservation[] {
  const { stableLessonId, contentProvenanceId, contentRef } = lesson;
  if (contentProvenanceId === null) throw new Error('Expected exact non-null provenance.');
  const ready: MediaCatalogBindingObservation = {
    kind: 'READY',
    stableLessonId,
    contentProvenanceId,
    contentRef,
    contentKind: 'TEXT',
    lessonContentVersion: 0,
  };
  switch (defect) {
    case 'wrong lesson':
      return [{ ...ready, stableLessonId: randomUUID() }];
    case 'wrong provenance':
      return [{ ...ready, contentProvenanceId: 'wrong' }];
    case 'duplicate':
      return [ready, ready];
    case 'omitted':
      return [];
    case 'empty ref':
      return [{ ...ready, contentRef: '' }];
    case 'unsafe version':
      return [{ ...ready, lessonContentVersion: Number.MAX_SAFE_INTEGER + 1 }];
    case 'unexpected absence':
      return [{ kind: 'ABSENT', stableLessonId, contentProvenanceId: null }];
    default:
      throw new Error('Unknown malformed Media observation fixture.');
  }
}

async function expectImmutableRows(
  database: BindingDatabase,
  target: BindingCourse,
  ready: BindingLesson,
  absent: BindingLesson,
): Promise<void> {
  const { schema, source } = database;
  const id = target.catalogSnapshotId;
  await expect(
    source.query(
      `SELECT contype FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype IN ('p', 'u')
     AND pg_get_constraintdef(oid) LIKE '%(catalog_snapshot_id, stable_lesson_id)%'`,
      [`${schema}.catalog_media_bindings`],
    ),
  ).resolves.toEqual([expect.objectContaining({ contype: expect.stringMatching(/^[pu]$/u) })]);
  await expect(
    source.query(
      `UPDATE ${schema}.catalog_media_bindings SET lesson_content_version = 1 WHERE catalog_snapshot_id = $1`,
      [id],
    ),
  ).rejects.toMatchObject({ driverError: { code: expect.stringMatching(/^(23514|P0001)$/u) } });
  await expect(
    source.query(`DELETE FROM ${schema}.catalog_media_bindings WHERE catalog_snapshot_id = $1`, [
      id,
    ]),
  ).rejects.toMatchObject({ driverError: { code: expect.stringMatching(/^(23514|P0001)$/u) } });
  await expect(
    source.query(
      `UPDATE ${schema}.catalog_media_binding_seals
       SET binding_count = 2, absence_count = 2 WHERE catalog_snapshot_id = $1`,
      [id],
    ),
  ).rejects.toMatchObject({
    driverError: {
      code: '23514',
      message: 'Catalog Media bindings and seals are immutable',
    },
  });
  await expect(
    source.query(
      `DELETE FROM ${schema}.catalog_media_binding_seals WHERE catalog_snapshot_id = $1`,
      [id],
    ),
  ).rejects.toMatchObject({ driverError: { code: expect.stringMatching(/^(23514|P0001)$/u) } });
  for (const [stableId, code] of [
    [ready.stableLessonId, '23505'],
    [absent.stableLessonId, '23514'],
  ]) {
    await expect(
      source.query(
        `INSERT INTO ${schema}.catalog_media_bindings
        (catalog_snapshot_id, stable_lesson_id, content_provenance_id, content_ref, lesson_content_version, content_kind)
       VALUES ($1, $2, $3, $4, 0, 'TEXT')`,
        [id, stableId, ready.contentProvenanceId, ready.contentRef],
      ),
    ).rejects.toMatchObject({ driverError: { code } });
  }
}

async function backendPid(runner: QueryRunner): Promise<number> {
  const rows: readonly { pid: number }[] = await runner.query('SELECT pg_backend_pid() AS pid');
  const row = rows[0];
  if (row === undefined) throw new Error('Expected a PostgreSQL backend PID.');
  return row.pid;
}

async function releaseRunner(runner: QueryRunner): Promise<void> {
  try {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
  } finally {
    await runner.release();
  }
}
