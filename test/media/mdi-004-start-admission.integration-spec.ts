import { randomUUID } from 'node:crypto';

import { TypeOrmMediaStartAdmissionFactory } from '../../src/modules/media/infrastructure/composition/typeorm-media-start-admission.factory';
import { insertMediaAssociation } from '../catalog/catalog-media-binding.fixture';
import { type MediaTestDatabase, startMediaTestDatabase } from './mdi-001.fixture';
import {
  authoring,
  catalogState,
  effectCounts,
  fileStart,
  grantAction,
  initialDraft,
  laterDraft,
  publishedCourse,
  reservations,
  textStart,
} from './mdi-004-oracle.fixture';

describe('MDI-004 START admission and rollback on PostgreSQL', () => {
  let database: MediaTestDatabase;
  let start: TypeOrmMediaStartAdmissionFactory;

  beforeAll(async () => {
    database = await startMediaTestDatabase();
    start = new TypeOrmMediaStartAdmissionFactory(database.source);
  });

  afterAll(async () => {
    await database?.close();
  });

  it('AC01/06 selects current INITIAL and either eligible later DRAFT, with exact trusted TEXT tuple and no file work', async () => {
    const initial = await initialDraft(database, ['TEXT']);
    const published = await publishedCourse(database);
    const earlier = await laterDraft(database, published, 'Earlier eligible');
    const later = await laterDraft(database, published, 'Later eligible');
    expect(earlier.catalogSnapshotId).not.toBe(later.catalogSnapshotId);
    expect(earlier.lesson.stableLessonId).toBe(later.lesson.stableLessonId);
    const initialCatalog = await catalogState(database, initial.courseId);
    const laterCatalog = await catalogState(database, published.courseId);
    const effects = await effectCounts(database);

    const expected = [];
    for (const target of [initial, later, earlier]) {
      const input = textStart(target);
      const untrusted = {
        courseVersion: 999,
        contentProvenanceId: 'forged',
        ownerId: randomUUID(),
      };
      const result = await start.start({ ...untrusted, ...input });
      expect(result).toMatchObject({ kind: 'TEXT', reservation: { kind: 'CREATED' } });
      if (result.kind !== 'TEXT' || result.reservation.kind !== 'CREATED')
        throw new Error('Expected a committed immutable TEXT revision.');
      expect(await start.start(input)).toEqual({
        kind: 'TEXT',
        reservation: { ...result.reservation, kind: 'REPLAY' },
      });
      expected.push({
        course_revision_id: target.catalogSnapshotId,
        stable_lesson_id: target.lesson.stableLessonId,
        content_provenance_id: target.lesson.contentProvenanceId,
        content_kind: 'TEXT',
        owner_id: target.ownerId,
        idempotency_key: input.candidate.reservation.idempotencyKey,
        state: 'READY',
        content_ref: result.reservation.reference.contentRef,
      });
      if (target === later) {
        await expect(
          start.start(
            textStart(earlier, earlier.lesson, input.candidate.reservation.idempotencyKey),
          ),
        ).resolves.toEqual({ kind: 'CONFLICT' });
        const changed = {
          idempotencyKey: input.candidate.reservation.idempotencyKey,
          markdown: 'Different input',
        };
        await expect(
          start.start({ ...input, candidate: { kind: 'TEXT', reservation: changed } }),
        ).resolves.toEqual({ kind: 'CONFLICT' });
      }
    }
    expect(await reservations(database, initial.courseId)).toEqual([expected[0]]);
    expect(await reservations(database, published.courseId)).toEqual(expected.slice(1));
    expect(await catalogState(database, initial.courseId)).toEqual(initialCatalog);
    expect(await catalogState(database, published.courseId)).toEqual(laterCatalog);
    expect(await effectCounts(database)).toEqual(effects);
  });

  it('AC02 denies foreign, missing, mismatched, absent and revoked authority with one result and no state changes', async () => {
    const allowed = await initialDraft(database, ['TEXT']);
    const foreign = await initialDraft(database, ['TEXT']);
    const ungranted = await initialDraft(database, ['TEXT'], false);
    const revoked = await initialDraft(database, ['TEXT']);
    const legacy = await initialDraft(database, [null]);
    await database.source.transaction((manager) => grantAction(manager, revoked.ownerId, 'revoke'));
    const inputs = [
      { ...textStart(allowed), actor: { actorId: foreign.ownerId } },
      { ...textStart(allowed), actor: { actorId: randomUUID() } },
      {
        ...textStart(allowed),
        selector: { ...textStart(allowed).selector, courseId: randomUUID() },
      },
      {
        ...textStart(allowed),
        selector: { ...textStart(allowed).selector, targetRevisionId: randomUUID() },
      },
      {
        ...textStart(allowed),
        selector: { ...textStart(allowed).selector, targetRevisionId: foreign.catalogSnapshotId },
      },
      {
        ...textStart(allowed),
        selector: { ...textStart(allowed).selector, stableLessonId: foreign.lesson.stableLessonId },
      },
      textStart(legacy),
      {
        ...textStart(ungranted),
        actor: { ...textStart(ungranted).actor, capabilities: ['instructor'], learner: true },
      },
      textStart(revoked),
      fileStart(allowed),
    ];
    const courses = [allowed, foreign, ungranted, revoked, legacy];
    const before = await Promise.all(
      courses.map(({ courseId }) => catalogState(database, courseId)),
    );
    const effects = await effectCounts(database);
    for (const input of inputs)
      await expect(start.start(input)).resolves.toEqual({ kind: 'DENIED' });
    expect(
      await Promise.all(courses.map(({ courseId }) => catalogState(database, courseId))),
    ).toEqual(before);
    expect(
      await Promise.all(courses.map(({ courseId }) => reservations(database, courseId))),
    ).toEqual(courses.map(() => []));
    expect(await effectCounts(database)).toEqual(effects);
  });

  it('AC02 denies a noncurrent INITIAL, superseded and submitted targets, and stale later version', async () => {
    const replaced = await initialDraft(database, ['TEXT']);
    const noInitialPointer = await initialDraft(database, ['TEXT']);
    await database.source.query(
      `UPDATE ${database.schema}.catalog_courses SET current_initial_candidate_id = NULL WHERE id = $1`,
      [noInitialPointer.courseId],
    );
    const submit = await initialDraft(database, ['TEXT']);
    await insertMediaAssociation(database, submit, submit.lesson);
    const catalog = authoring(database.source);
    await expect(
      catalog.replace({
        actorId: replaced.ownerId,
        courseId: replaced.courseId,
        revisionId: replaced.catalogSnapshotId,
        snapshot: {
          title: 'Replacement',
          description: null,
          priceAmount: 0,
          priceCurrency: 'USD',
          lessons: [{ title: 'Replacement member', order: 0, contentProvenanceId: null }],
        },
      }),
    ).resolves.toMatchObject({ kind: 'replaced' });
    await expect(
      catalog.submit({
        actorId: submit.ownerId,
        courseId: submit.courseId,
        revisionId: submit.catalogSnapshotId,
      }),
    ).resolves.toMatchObject({ kind: 'submitted' });
    const published = await publishedCourse(database);
    const stale = await laterDraft(database, published, 'Stale version candidate');
    await database.source.query(
      `UPDATE ${database.schema}.catalog_courses SET course_version = course_version + 1 WHERE id = $1`,
      [published.courseId],
    );
    const denied = [replaced, noInitialPointer, submit, stale];
    const effects = await effectCounts(database);
    const before = await Promise.all(
      denied.map(({ courseId }) => catalogState(database, courseId)),
    );
    for (const target of denied) {
      await expect(start.start(textStart(target))).resolves.toEqual({ kind: 'DENIED' });
      expect(await reservations(database, target.courseId)).toEqual([]);
    }
    expect(
      await Promise.all(denied.map(({ courseId }) => catalogState(database, courseId))),
    ).toEqual(before);
    expect(await effectCounts(database)).toEqual(effects);
  });

  it.each(['statement', 'commit'] as const)(
    'AC03 aborts after actual FILE writes on %s failure',
    async (failure) => {
      const draft = await initialDraft(database, ['PDF']);
      const request = fileStart(draft);
      const before = await catalogState(database, draft.courseId);
      const effects = await effectCounts(database);
      const { schema } = database;
      const deferred = failure === 'commit';
      await database.observer.query(`CREATE SEQUENCE ${schema}.mdi004_failure_reached`);
      await database.observer.query(`CREATE FUNCTION ${schema}.mdi004_abort() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        PERFORM nextval('${schema}.mdi004_failure_reached'::regclass);
        RAISE EXCEPTION 'private synthetic marker must not cross START';
      END $$`);
      await database.observer.query(`CREATE ${deferred ? 'CONSTRAINT ' : ''}TRIGGER mdi004_abort
      AFTER INSERT ON ${schema}.media_effect_intents ${deferred ? 'DEFERRABLE INITIALLY DEFERRED' : ''}
      FOR EACH ROW EXECUTE FUNCTION ${schema}.mdi004_abort()`);
      try {
        await expect(start.start(request)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        await expect(
          database.observer.query(`SELECT is_called FROM ${schema}.mdi004_failure_reached`),
        ).resolves.toEqual([{ is_called: true }]);
        expect(await reservations(database, draft.courseId)).toEqual([]);
        expect(await effectCounts(database)).toEqual(effects);
        expect(await catalogState(database, draft.courseId)).toEqual(before);
      } finally {
        await database.observer.query(
          `DROP TRIGGER mdi004_abort ON ${schema}.media_effect_intents`,
        );
        await database.observer.query(
          `DROP FUNCTION ${schema}.mdi004_abort(); DROP SEQUENCE ${schema}.mdi004_failure_reached`,
        );
      }
      await expect(start.start(request)).resolves.toMatchObject({
        kind: 'FILE',
        reservation: { kind: 'CREATED' },
      });
    },
  );
});
