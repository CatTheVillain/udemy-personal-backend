import { TypeOrmMediaStartAdmissionFactory } from '../../src/modules/media/infrastructure/composition/typeorm-media-start-admission.factory';
import type { StartInstructorLessonContentResult } from '../../src/modules/media/application/contracts/media-start-admission.contracts';
import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';
import { insertMediaAssociation, newBindingLesson } from '../catalog/catalog-media-binding.fixture';
import {
  prepareAcceptedCatalogLater,
  publishCatalogLaterWithManager,
  startWriterTransaction,
} from '../fixtures/catalog-publication-lock.fixture';
import { awaitTestLatch, expectDatabaseBlock, testLatch } from '../learning/learning.fixture';
import { type MediaTestDatabase, startMediaTestDatabase } from './mdi-001.fixture';
import {
  association,
  authoring,
  effectCounts,
  grantAction,
  initialDraft,
  laterDraft,
  pauseQuery,
  reservations,
  textStart,
  type StartFixture,
} from './mdi-004-oracle.fixture';

const USER_LOCK = /identity_users[\s\S]*for update/u;
const GRANT_LOCK = /identity_access_capabilities[\s\S]*for update/u;
const COURSE_LOCK = /catalog_courses[\s\S]*for update/u;
const LESSON_KEY = /pg_advisory_xact_lock[\s\S]*media-c3-presentation/u;
const POINTER_WRITE = /insert into [^ ]+\.media_presentation_pointers\s/u;

describe('MDI-004 real PostgreSQL START contention', () => {
  let database: MediaTestDatabase;
  let start: TypeOrmMediaStartAdmissionFactory;
  let media: TypeOrmMediaImmutableContentFactory;

  beforeAll(async () => {
    database = await startMediaTestDatabase();
    start = new TypeOrmMediaStartAdmissionFactory(database.source);
    media = new TypeOrmMediaImmutableContentFactory(database.observer);
  });

  afterAll(async () => {
    await database?.close();
  });

  it.each([
    ['grant', 'writer-first', 'TEXT'],
    ['grant', 'start-first', 'DENIED'],
    ['revoke', 'writer-first', 'DENIED'],
    ['revoke', 'start-first', 'TEXT'],
  ] as const)(
    'AC04 serializes %s and START %s at the real User row with final %s',
    async (action, order, expected) => {
      const draft = await initialDraft(database, ['TEXT'], action === 'revoke');
      const request = textStart(draft);
      const effects = await effectCounts(database);
      let decision: unknown;
      if (order === 'writer-first') {
        const holder = testLatch();
        const writer = await startWriterTransaction(database.observer, async (manager) => {
          await grantAction(manager, draft.ownerId, action);
          await holder.pause();
        });
        let pending: Promise<unknown> | undefined;
        try {
          await awaitTestLatch(holder, writer.promise);
          pending = start.start(request);
          await expectDatabaseBlock(database.observer, null, writer.pid, USER_LOCK);
        } finally {
          holder.release();
          [decision] = await Promise.all([pending, writer.promise]);
        }
      } else {
        const gate = pauseQuery(database.source, GRANT_LOCK, 'after');
        const pending = start.start(request);
        let writer: Promise<unknown> | undefined;
        try {
          await awaitTestLatch(gate.latch, pending);
          const ticket = await startWriterTransaction(database.observer, (manager) =>
            grantAction(manager, draft.ownerId, action),
          );
          writer = ticket.promise;
          await expectDatabaseBlock(database.observer, ticket.pid, gate.pid(), USER_LOCK);
        } finally {
          gate.dispose();
          [decision] = await Promise.all([pending, writer]);
        }
      }
      expect(decision).toEqual(
        expected === 'DENIED' ? { kind: 'DENIED' } : expect.objectContaining({ kind: 'TEXT' }),
      );
      await expect(
        database.observer.query(
          `SELECT active FROM ${database.schema}.identity_access_capabilities
       WHERE user_id = $1 AND capability = 'instructor'`,
          [draft.ownerId],
        ),
      ).resolves.toEqual([{ active: action === 'grant' }]);
      expect(await reservations(database, draft.courseId)).toHaveLength(
        expected === 'TEXT' ? 1 : 0,
      );
      expect(await effectCounts(database)).toEqual(effects);
    },
  );

  it.each([
    ['replace', 'writer-first'],
    ['replace', 'start-first'],
    ['submit', 'writer-first'],
    ['submit', 'start-first'],
  ] as const)('AC04 orders actual Catalog %s and START %s', async (change, order) => {
    const draft = await initialDraft(database, ['TEXT']);
    await insertMediaAssociation(database, draft, draft.lesson);
    const request = textStart(draft);
    const effects = await effectCounts(database);
    const catalog = authoring(database.observer);
    const input = {
      actorId: draft.ownerId,
      courseId: draft.courseId,
      revisionId: draft.catalogSnapshotId,
    };
    const changeDraft = () =>
      change === 'submit'
        ? catalog.submit(input)
        : catalog.replace({
            ...input,
            snapshot: {
              title: 'New snapshot',
              description: null,
              priceAmount: 0,
              priceCurrency: 'USD',
              lessons: [{ title: 'New member', order: 0, contentProvenanceId: null }],
            },
          });
    const writerFirst = order === 'writer-first';
    const gate = pauseQuery(
      writerFirst ? database.observer : database.source,
      COURSE_LOCK,
      'after',
    );
    let admission: Promise<unknown> | undefined;
    let authoringResult: Promise<unknown> | undefined;
    try {
      if (writerFirst) {
        authoringResult = changeDraft();
        await awaitTestLatch(gate.latch, authoringResult);
        admission = start.start(request);
      } else {
        admission = start.start(request);
        await awaitTestLatch(gate.latch, admission);
        authoringResult = changeDraft();
      }
      await expectDatabaseBlock(database.observer, null, gate.pid(), USER_LOCK);
    } finally {
      gate.dispose();
      await Promise.all([admission, authoringResult]);
    }
    expect(await authoringResult).toMatchObject({
      kind: change === 'submit' ? 'submitted' : 'replaced',
    });
    expect(await admission).toEqual(
      writerFirst ? { kind: 'DENIED' } : expect.objectContaining({ kind: 'TEXT' }),
    );
    await expect(start.start(request)).resolves.toEqual({ kind: 'DENIED' });
    expect(await reservations(database, draft.courseId)).toHaveLength(writerFirst ? 0 : 1);
    expect(await effectCounts(database)).toEqual(effects);
  });
  it.each(['course', 'revision', 'membership'] as const)(
    'AC03/04 refuses a competing %s row with NOWAIT and admits a fresh request after release',
    async (row) => {
      const draft = await initialDraft(database, ['TEXT']);
      const { schema } = database;
      const locks = {
        course: [
          `SELECT id FROM ${schema}.catalog_courses WHERE id = $1 FOR UPDATE`,
          [draft.courseId],
        ],
        revision: [
          `SELECT id FROM ${schema}.catalog_course_revisions WHERE id = $1 FOR UPDATE`,
          [draft.catalogSnapshotId],
        ],
        membership: [
          `SELECT stable_lesson_id FROM ${schema}.catalog_course_revision_lessons
          WHERE course_revision_id = $1 AND stable_lesson_id = $2 FOR UPDATE`,
          [draft.catalogSnapshotId, draft.lesson.stableLessonId],
        ],
      } as const;
      const [sql, parameters] = locks[row];
      const holder = testLatch();
      const ticket = await startWriterTransaction(database.observer, async (manager) => {
        const rows: readonly unknown[] = await manager.query(sql, [...parameters]);
        expect(rows).toHaveLength(1);
        await holder.pause();
      });
      const effects = await effectCounts(database);
      const request = textStart(draft);
      let pending: Promise<unknown> | undefined;
      try {
        await awaitTestLatch(holder, ticket.promise);
        pending = start.start(request);
        await expectSettledWhileHeld(pending, { kind: 'UNAVAILABLE' });
        expect(await reservations(database, draft.courseId)).toEqual([]);
        expect(await effectCounts(database)).toEqual(effects);
      } finally {
        holder.release();
        await Promise.all([pending, ticket.promise]);
      }
      await expect(start.start(request)).resolves.toMatchObject({ kind: 'TEXT' });
    },
  );

  it('AC04 rechecks Course ownership when the formerly owned row changes after the hint', async () => {
    const draft = await initialDraft(database, ['TEXT']);
    const successor = await initialDraft(database, ['TEXT']);
    const gate = pauseQuery(
      database.source,
      /select[\s\S]*catalog_courses(?![\s\S]*for update)/u,
      'after',
    );
    const request = textStart(draft);
    const pending = start.start(request);
    try {
      await awaitTestLatch(gate.latch, pending);
      await database.observer.query(
        `UPDATE ${database.schema}.catalog_courses SET owner_id = $2 WHERE id = $1`,
        [draft.courseId, successor.ownerId],
      );
    } finally {
      gate.dispose();
      await pending;
    }
    await expect(pending).resolves.toEqual({ kind: 'DENIED' });
    expect(await reservations(database, draft.courseId)).toEqual([]);
    await expect(
      start.start({ ...request, actor: { actorId: successor.ownerId } }),
    ).resolves.toMatchObject({ kind: 'TEXT' });
  });

  it('AC04 rechecks a DRAFT base after actual Catalog publication changes the source and version', async () => {
    const fixture = await prepareAcceptedCatalogLater(
      database.source,
      database.schema.slice(1, -1),
      0,
    );
    const [row]: readonly { stable_lesson_id: string }[] = await database.observer.query(
      `SELECT stable_lesson_id FROM ${database.schema}.catalog_course_revision_lessons
        WHERE course_revision_id = $1`,
      [fixture.publishedRevisionId],
    );
    if (row === undefined) throw new Error('Expected a stable published member.');
    const published = {
      courseId: fixture.courseId,
      ownerId: fixture.ownerId,
      catalogSnapshotId: fixture.publishedRevisionId,
      lesson: { ...newBindingLesson('TEXT'), stableLessonId: row.stable_lesson_id },
    };
    await database.source.transaction((manager) => grantAction(manager, fixture.ownerId, 'grant'));
    const stale = await laterDraft(database, published, 'Before publication');
    const gate = pauseQuery(
      database.source,
      /select[\s\S]*catalog_courses(?![\s\S]*for update)/u,
      'after',
    );
    const pending = start.start(textStart(stale));
    try {
      await awaitTestLatch(gate.latch, pending);
      await expect(
        database.observer.transaction((manager) =>
          publishCatalogLaterWithManager(manager, fixture),
        ),
      ).resolves.toBe(fixture.revisionId);
    } finally {
      gate.dispose();
      await pending;
    }
    await expect(pending).resolves.toEqual({ kind: 'DENIED' });
    expect(await reservations(database, fixture.courseId)).toEqual([]);
    const current = await laterDraft(
      database,
      { ...published, catalogSnapshotId: fixture.revisionId },
      'After publication',
    );
    await expect(start.start(textStart(current))).resolves.toMatchObject({
      kind: 'TEXT',
      reservation: { kind: 'CREATED' },
    });
  });

  it.each([
    ['cas-first', 0],
    ['start-first', 0],
    ['start-first', 1],
  ] as const)(
    'AC04 serializes %s CAS at presentation version %s on the shared key',
    async (order, version) => {
      const draft = await initialDraft(database, ['TEXT', 'TEXT']);
      const otherCourse = await initialDraft(database, ['TEXT']);
      if (version === 1) {
        const first = await readyReference(draft);
        await expect(
          media.activate({
            association: association(draft),
            contentKind: 'TEXT',
            contentRef: first,
            expectedContentVersion: 0,
          }),
        ).resolves.toMatchObject({ kind: 'ACTIVATED', contentVersion: 1 });
      } else {
        await expect(media.readPresentation(association(draft))).resolves.toEqual({
          kind: 'FOUND',
          activeRef: null,
          contentVersion: 0,
        });
      }
      const ready = await readyReference(draft);
      const startFirst = order === 'start-first';
      const gate = startFirst
        ? pauseQuery(database.source, COURSE_LOCK, 'after')
        : pauseQuery(database.observer, POINTER_WRITE, 'before');
      let activation: Promise<unknown> | undefined;
      let admission: Promise<unknown> | undefined;
      let siblingAdmission: Promise<StartInstructorLessonContentResult> | undefined;
      const activate = () =>
        media.activate({
          association: association(draft),
          contentKind: 'TEXT',
          contentRef: ready,
          expectedContentVersion: version,
        });
      // Reuse the same canonical lesson with caller UUID case changed.
      const original = textStart(draft);
      const request = {
        ...original,
        selector: {
          ...original.selector,
          stableLessonId: original.selector.stableLessonId.toUpperCase(),
        },
      };
      try {
        if (startFirst) {
          admission = start.start(request);
          await awaitTestLatch(gate.latch, admission);
          activation = activate();
        } else {
          activation = activate();
          await awaitTestLatch(gate.latch, activation);
          admission = start.start(request);
        }
        await expectDatabaseBlock(database.observer, null, gate.pid(), LESSON_KEY);
        if (startFirst) {
          const sibling = draft.lessons[1];
          if (sibling === undefined) throw new Error('Expected a distinct sibling lesson.');
          expect(await start.start(textStart(otherCourse))).toMatchObject({ kind: 'TEXT' });
          // The disjoint key gets past the advisory to the common actor's User lock.
          siblingAdmission = start.start(textStart(draft, sibling));
          await expectDatabaseBlock(database.observer, null, gate.pid(), USER_LOCK);
        } else {
          // The blocked START must hold no User/Course row lock before the advisory.
          await database.observer.transaction(async (manager) => {
            const users: readonly unknown[] = await manager.query(
              `SELECT id FROM ${database.schema}.identity_users WHERE id = $1 FOR UPDATE NOWAIT`,
              [draft.ownerId],
            );
            const courses: readonly unknown[] = await manager.query(
              `SELECT id FROM ${database.schema}.catalog_courses WHERE id = $1 FOR UPDATE NOWAIT`,
              [draft.courseId],
            );
            expect(users).toHaveLength(1);
            expect(courses).toHaveLength(1);
          });
        }
      } finally {
        gate.dispose();
        await Promise.all([activation, admission, siblingAdmission]);
      }
      expect(await activation).toEqual({
        kind: 'ACTIVATED',
        activeRef: ready,
        contentVersion: version + 1,
      });
      expect(await admission).toMatchObject({ kind: 'TEXT', reservation: { kind: 'CREATED' } });
      await expect(media.readPresentation(association(draft))).resolves.toEqual({
        kind: 'FOUND',
        activeRef: ready,
        contentVersion: version + 1,
      });
      const siblingResult = await siblingAdmission;
      if (startFirst)
        expect(siblingResult).toMatchObject({
          kind: expect.stringMatching(/^(TEXT|UNAVAILABLE)$/u),
        });
      const siblingWon = siblingResult?.kind === 'TEXT';
      expect(await reservations(database, draft.courseId)).toHaveLength(
        version + 2 + Number(siblingWon),
      );
    },
  );

  async function readyReference(draft: StartFixture): Promise<string> {
    const result = await start.start(textStart(draft));
    if (result.kind !== 'TEXT')
      throw new Error(`Expected an exact READY TEXT target, got ${result.kind}`);
    return result.reservation.reference.contentRef;
  }
});

async function expectSettledWhileHeld(task: Promise<unknown>, expected: unknown): Promise<void> {
  const settled = testLatch();
  const completed = task.then(async (result) => {
    expect(result).toEqual(expected);
    await settled.pause();
  });
  try {
    await awaitTestLatch(settled, completed);
  } finally {
    settled.release();
    // The holder is released by the owning case if the task wrongly waits on it.
    void completed.catch(() => undefined);
  }
}
