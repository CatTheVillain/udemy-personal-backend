import { randomUUID } from 'node:crypto';

import type { MediaReserveFile } from '../../src/modules/media/application/contracts/media-immutable-content.contracts';
import type { MediaFileKind } from '../../src/modules/media/application/contracts/media-source.contracts';
import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';
import type { BindingCourse, BindingLesson } from '../catalog/catalog-media-binding.fixture';
import { expectDatabaseBlock } from '../learning/learning.fixture';
import {
  type MediaAdmittedFixture,
  type MediaBarrierTable,
  type MediaTestAssociation,
  type MediaTestDatabase,
  holdMediaPointer,
  makeMediaDraft,
  readAdmittedFixture,
  startMediaTestDatabase,
  startMediaWriteBarrier,
} from './mdi-001.fixture';

interface TextReference {
  readonly contentRef: string;
  readonly bindingVersion: number;
}

interface ReservedText extends TextReference {
  readonly draft: BindingCourse;
  readonly association: MediaTestAssociation;
}

const VALID_MARKDOWN = '## Visible\n\n[Guide](HTTPS://EXAMPLE.COM)\n\n<b>Literal</b>';
const DOCUMENT = {
  blocks: [
    { kind: 'heading', level: 2, children: [{ kind: 'text', value: 'Visible' }] },
    {
      kind: 'paragraph',
      children: [
        {
          kind: 'link',
          href: 'https://example.com/',
          children: [{ kind: 'text', value: 'Guide' }],
        },
      ],
    },
    { kind: 'paragraph', children: [{ kind: 'text', value: '<b>Literal</b>' }] },
  ],
};

describe('MDI1-AC-01, MDI1-AC-02 and MDI1-AC-04 immutable admission, TEXT and activation', () => {
  let database: MediaTestDatabase;
  let media: TypeOrmMediaImmutableContentFactory;

  beforeAll(async () => {
    database = await startMediaTestDatabase();
    media = new TypeOrmMediaImmutableContentFactory(database.observer);
  });

  afterAll(async () => {
    await database?.close();
  });

  it.each(['VIDEO', 'PDF'] as const)(
    'AC01 reserves %s atomically and only replays the exact admitted payload',
    async (kind) => {
      const draft = await makeMediaDraft(database, [kind, kind]);
      const foreign = await makeMediaDraft(database, [kind]);
      const sibling = draft.lessons[1];
      if (sibling === undefined) throw new Error('Expected a sibling lesson.');
      const command = fileReservation(kind);
      const admitted = await readAdmittedFixture(database.source.manager, database, draft);
      const reserve = (context: MediaAdmittedFixture, payload = command): Promise<unknown> =>
        database.source.transaction((manager) =>
          TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(manager, context).reserveFile(
            payload,
          ),
        );
      const created: unknown = await reserve(admitted);
      expect(created).toMatchObject({ kind: 'CREATED', reference: { kind } });
      await expect(reserve(admitted)).resolves.toEqual({
        ...createdObject(created),
        kind: 'REPLAY',
      });
      const before = await reservationRows(database, draft);
      expect(before).toEqual([{ candidates: 1, sessions: 1, intents: 1 }]);
      for (const changed of [
        { ...command, expectedSha256: 'c'.repeat(64) },
        { ...command, expectedByteLength: 211 },
        { ...command, expectedPresentationVersion: 1 },
      ]) {
        await expect(reserve(admitted, changed)).resolves.toEqual({ kind: 'CONFLICT' });
      }
      const otherKind = kind === 'VIDEO' ? 'PDF' : 'VIDEO';
      const mismatches: readonly MediaAdmittedFixture[] = [
        { ...admitted, actorId: foreign.ownerId },
        { ...admitted, ownerId: foreign.ownerId },
        { ...admitted, actorId: foreign.ownerId, ownerId: foreign.ownerId },
        { ...admitted, contentKind: otherKind },
        { ...admitted, association: { ...admitted.association, courseId: foreign.courseId } },
        {
          ...admitted,
          association: { ...admitted.association, courseRevisionId: foreign.catalogSnapshotId },
        },
        {
          ...admitted,
          association: { ...admitted.association, stableLessonId: sibling.stableLessonId },
        },
        {
          ...admitted,
          association: {
            ...admitted.association,
            contentProvenanceId: admitted.association.contentProvenanceId.toUpperCase(),
          },
        },
      ];
      for (const mismatch of mismatches) {
        await expect(reserve(mismatch)).resolves.toMatchObject({
          kind: expect.stringMatching(/^(CONFLICT|DENIED|INVALID)$/u),
        });
      }
      const foreignAdmission = await readAdmittedFixture(
        database.source.manager,
        database,
        foreign,
      );
      await expect(reserve(foreignAdmission)).resolves.toEqual({ kind: 'CONFLICT' });
      expect(await reservationRows(database, draft)).toEqual(before);
      expect(await reservationRows(database, foreign)).toEqual([
        { candidates: 0, sessions: 0, intents: 0 },
      ]);
    },
  );

  it('AC01 rolls back a successful provisional candidate, session and intent with its caller', async () => {
    const draft = await makeMediaDraft(database, ['VIDEO']);
    const command = fileReservation('VIDEO');
    const failure = new Error('intentional test-only outer transaction rollback');
    const reserve = (): Promise<unknown> =>
      database.source.transaction(async (manager) => {
        const admitted = await readAdmittedFixture(manager, database, draft);
        return TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(
          manager,
          admitted,
        ).reserveFile(command);
      });
    await expect(
      database.source.transaction(async (manager) => {
        const admitted = await readAdmittedFixture(manager, database, draft);
        const result = await TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(
          manager,
          admitted,
        ).reserveFile(command);
        expect(result).toMatchObject({ kind: 'CREATED' });
        expect(await reservationRows(database, draft)).toEqual([
          { candidates: 0, sessions: 0, intents: 0 },
        ]);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await reservationRows(database, draft)).toEqual([
      { candidates: 0, sessions: 0, intents: 0 },
    ]);
    await expect(reserve()).resolves.toMatchObject({ kind: 'CREATED' });
    expect(await reservationRows(database, draft)).toEqual([
      { candidates: 1, sessions: 1, intents: 1 },
    ]);
  });

  it('AC01 converges overlapping exact file admissions on one durable candidate, session and intent', async () => {
    const draft = await makeMediaDraft(database, ['VIDEO']);
    const command = fileReservation('VIDEO');
    const reserve = (): Promise<unknown> =>
      database.source.transaction(async (manager) => {
        const admitted = await readAdmittedFixture(manager, database, draft);
        return TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(
          manager,
          admitted,
        ).reserveFile(command);
      });
    const outcomes = await overlapWrites(
      database,
      draft.courseId,
      'media_immutable_content',
      reserve,
      reserve,
    );
    const [created, replay] = outcomes;
    expect(created).toMatchObject({ kind: 'CREATED' });
    expect(replay).toEqual({ ...createdObject(created), kind: 'REPLAY' });
    expect(await reservationRows(database, draft)).toEqual([
      { candidates: 1, sessions: 1, intents: 1 },
    ]);
  });

  it('AC02 commits the sanitized immutable TEXT document immediately without file work', async () => {
    const draft = await makeMediaDraft(database, ['TEXT']);
    const key = randomUUID();
    const reserve = (markdown: string): Promise<unknown> =>
      database.source.transaction(async (manager) => {
        const admitted = await readAdmittedFixture(manager, database, draft);
        return TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(
          manager,
          admitted,
        ).reserveText({
          idempotencyKey: key,
          markdown,
        });
      });
    for (const markdown of ['', ' \n\t ', '[Guide](http://example.com)', 'a'.repeat(16_385)]) {
      await expect(reserve(markdown)).resolves.toEqual({ kind: 'INVALID' });
    }
    expect(await reservationRows(database, draft)).toEqual([
      { candidates: 0, sessions: 0, intents: 0 },
    ]);
    const created: unknown = await reserve(VALID_MARKDOWN);
    const ref = textReference(created);
    const admitted = await readAdmittedFixture(database.observer.manager, database, draft);
    const selection = {
      association: admitted.association,
      contentRef: ref.contentRef,
      bindingVersion: ref.bindingVersion,
    };
    await expect(media.readExactContent(selection)).resolves.toMatchObject({
      kind: 'READY',
      document: DOCUMENT,
    });
    await expect(reserve(VALID_MARKDOWN)).resolves.toEqual({
      ...createdObject(created),
      kind: 'REPLAY',
    });
    await expect(reserve('Changed TEXT document')).resolves.toEqual({ kind: 'CONFLICT' });
    await expect(
      media.activate({ ...selection, contentKind: 'TEXT', expectedContentVersion: 1 }),
    ).resolves.toEqual({ kind: 'CONFLICT' });
    await expect(media.readExactContent(selection)).resolves.toMatchObject({
      kind: 'READY',
      document: DOCUMENT,
    });
    expect(await reservationRows(database, draft)).toEqual([
      { candidates: 1, sessions: 0, intents: 0 },
    ]);
  });

  it('AC04 admits one winner from concurrent first and existing-pointer activations', async () => {
    const draft = await makeMediaDraft(database, ['TEXT']);
    const a = await reserveText(draft, 'Text A');
    const b = await reserveText(draft, 'Text B');
    await expect(media.readPresentation(a.association)).resolves.toEqual({
      kind: 'FOUND',
      activeRef: null,
      contentVersion: 0,
    });
    const activate = (reference: ReservedText, version: number): Promise<unknown> =>
      new TypeOrmMediaImmutableContentFactory(database.source).activate({
        association: reference.association,
        contentKind: 'TEXT',
        contentRef: reference.contentRef,
        expectedContentVersion: version,
      });
    const first = await overlapWrites(
      database,
      draft.courseId,
      'media_presentation_pointers',
      () => activate(a, 0),
      () => activate(b, 0),
    );
    expect(first).toEqual([
      { kind: 'ACTIVATED', activeRef: a.contentRef, contentVersion: 1 },
      { kind: 'CONFLICT' },
    ]);
    await expectPointer(database, a, 1);
    const existing = await overlapWrites(
      database,
      draft.courseId,
      'media_presentation_pointers',
      () => activate(b, 1),
      () => activate(a, 1),
    );
    expect(existing).toEqual([
      { kind: 'ACTIVATED', activeRef: b.contentRef, contentVersion: 2 },
      { kind: 'CONFLICT' },
    ]);
    await expectPointer(database, b, 2);
    await expect(activate(a, 2)).resolves.toEqual({
      kind: 'ACTIVATED',
      activeRef: a.contentRef,
      contentVersion: 3,
    });
    await expect(activate(b, 1)).resolves.toEqual({ kind: 'CONFLICT' });
    await expectPointer(database, a, 3);
  });

  it.each(['target association and reference', 'expected version'] as const)(
    'AC04 uses its original command if the caller mutates the %s while it waits',
    async (mutation) => {
      const draft = await makeMediaDraft(database, ['TEXT', 'TEXT']);
      const sibling = draft.lessons[1];
      if (sibling === undefined) throw new Error('Expected a sibling DRAFT lesson.');
      const originalActive = await reserveText(draft, 'Original active TEXT');
      const originalNext = await reserveText(draft, 'Original replacement TEXT');
      const otherActive = await reserveText(draft, 'Other active TEXT', sibling);
      const otherNext = await reserveText(draft, 'Other replacement TEXT', sibling);
      const writer = new TypeOrmMediaImmutableContentFactory(database.source);
      for (const active of [originalActive, otherActive]) {
        await expect(
          writer.activate({
            association: active.association,
            contentRef: active.contentRef,
            contentKind: 'TEXT',
            expectedContentVersion: 0,
          }),
        ).resolves.toEqual({ kind: 'ACTIVATED', activeRef: active.contentRef, contentVersion: 1 });
      }
      const command = {
        association: { ...originalNext.association },
        contentKind: 'TEXT' as const,
        contentRef: originalNext.contentRef,
        expectedContentVersion: 1,
      };
      const holder = await holdMediaPointer(database, originalNext.association);
      const pending = writer.activate(command);
      try {
        const contenderPid = await expectDatabaseBlock(
          database.observer,
          null,
          holder.pid,
          /media_presentation_pointers/u,
        );
        expect(contenderPid).not.toBe(holder.pid);
        await expectPointer(database, originalActive, 1);
        await expectPointer(database, otherActive, 1);
        if (mutation === 'expected version') {
          command.expectedContentVersion = 2;
        } else {
          command.association.stableLessonId = otherNext.association.stableLessonId;
          command.association.contentProvenanceId = otherNext.association.contentProvenanceId;
          command.contentRef = otherNext.contentRef;
        }
      } finally {
        await holder.release();
      }
      await expect(pending).resolves.toEqual({
        kind: 'ACTIVATED',
        activeRef: originalNext.contentRef,
        contentVersion: 2,
      });
      await expectPointer(database, originalNext, 2);
      await expectPointer(database, otherActive, 1);
    },
  );

  it('AC04 control observes two stale writers when the version check is split from the write', async () => {
    const table = `${database.schema}.mdi_001_race_control`;
    const courseId = randomUUID();
    await database.observer.query(
      `CREATE TABLE ${table} (course_id uuid PRIMARY KEY, version integer NOT NULL)`,
    );
    try {
      await database.observer.query(`INSERT INTO ${table} (course_id, version) VALUES ($1, 0)`, [
        courseId,
      ]);
      const unsafeWrite = (): Promise<unknown> =>
        database.source.transaction(async (manager) => {
          const rows: unknown = await manager.query(
            `SELECT version FROM ${table} WHERE course_id = $1`,
            [courseId],
          );
          expect(rows).toEqual([{ version: 0 }]);
          await manager.query(`UPDATE ${table} SET version = 1 WHERE course_id = $1`, [courseId]);
          return 'accepted';
        });
      await expect(
        overlapWrites(database, courseId, 'mdi_001_race_control', unsafeWrite, unsafeWrite),
      ).resolves.toEqual(['accepted', 'accepted']);
      const result: unknown = await database.observer.query(
        `SELECT version FROM ${table} WHERE course_id = $1`,
        [courseId],
      );
      expect(result).toEqual([{ version: 1 }]);
    } finally {
      await database.observer.query(`DROP TABLE ${table}`);
    }
  });

  it('AC04 refuses mismatched references and preserves the active pointer at version exhaustion', async () => {
    const draft = await makeMediaDraft(database, ['TEXT', 'TEXT']);
    const foreignDraft = await makeMediaDraft(database, ['TEXT']);
    const foreign = await reserveText(foreignDraft, 'Foreign TEXT');
    const first = await reserveText(draft, 'First TEXT');
    const prior = await reserveText(draft, 'Prior TEXT for the same lesson');
    const sibling = await reserveText(draft, 'Sibling TEXT', draft.lessons[1]);
    const activateFirst = (version: number): Promise<unknown> =>
      media.activate({
        association: first.association,
        contentKind: 'TEXT',
        contentRef: first.contentRef,
        expectedContentVersion: version,
      });
    for (const contentRef of [foreign.contentRef, sibling.contentRef, randomUUID()]) {
      await expect(
        media.activate({
          association: first.association,
          contentKind: 'TEXT',
          contentRef,
          expectedContentVersion: 0,
        }),
      ).resolves.toEqual({ kind: 'DENIED' });
    }
    await expect(
      media.activate({
        association: first.association,
        contentRef: first.contentRef,
        contentKind: 'VIDEO',
        expectedContentVersion: 0,
      }),
    ).resolves.toEqual({ kind: 'DENIED' });
    for (const association of [
      { ...first.association, courseRevisionId: foreign.association.courseRevisionId },
      {
        ...first.association,
        contentProvenanceId: first.association.contentProvenanceId.toUpperCase(),
      },
    ]) {
      await expect(
        media.activate({
          association,
          contentKind: 'TEXT',
          contentRef: first.contentRef,
          expectedContentVersion: 0,
        }),
      ).resolves.toEqual({ kind: 'DENIED' });
    }
    await expect(activateFirst(-1)).resolves.toEqual({ kind: 'INVALID' });
    await expect(activateFirst(Number.MAX_SAFE_INTEGER + 1)).resolves.toEqual({ kind: 'INVALID' });
    await database.observer.query(
      `INSERT INTO ${database.schema}.media_presentation_pointers (course_id, stable_lesson_id, active_ref, content_version)
       VALUES ($1, $2, $3, $4)`,
      [
        first.association.courseId,
        first.association.stableLessonId,
        prior.contentRef,
        Number.MAX_SAFE_INTEGER - 1,
      ],
    );
    await expect(activateFirst(Number.MAX_SAFE_INTEGER - 1)).resolves.toEqual({
      kind: 'ACTIVATED',
      activeRef: first.contentRef,
      contentVersion: Number.MAX_SAFE_INTEGER,
    });
    await expect(activateFirst(Number.MAX_SAFE_INTEGER)).resolves.toMatchObject({
      kind: expect.stringMatching(/^(CONFLICT|INVALID)$/u),
    });
    await expectPointer(database, first, Number.MAX_SAFE_INTEGER);
    await expect(
      database.observer.query(
        `UPDATE ${database.schema}.media_presentation_pointers SET content_version = $3
       WHERE course_id = $1 AND stable_lesson_id = $2`,
        [first.association.courseId, first.association.stableLessonId, '9007199254740992'],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('AC05 enforces immutable TEXT and the actual database uniqueness constraint', async () => {
    const draft = await makeMediaDraft(database, ['TEXT']);
    const first = await reserveText(draft, 'Text held by an immutable reference');
    const { observer, schema } = database;
    const content = `${schema}.media_immutable_content`;
    const before: unknown = await observer.query(
      `SELECT text_document, state FROM ${content} WHERE content_ref = $1`,
      [first.contentRef],
    );
    expect(before).toEqual([
      {
        text_document: {
          blocks: [
            {
              kind: 'paragraph',
              children: [{ kind: 'text', value: 'Text held by an immutable reference' }],
            },
          ],
        },
        state: 'READY',
      },
    ]);
    await expect(
      observer.query(
        `UPDATE ${content} SET text_document = '{"blocks":[]}'::jsonb WHERE content_ref = $1`,
        [first.contentRef],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      observer.query(`DELETE FROM ${content} WHERE content_ref = $1`, [first.contentRef]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      observer.query(
        `INSERT INTO ${content} (id, content_ref, course_id, course_revision_id, stable_lesson_id,
        content_provenance_id, owner_id, content_kind, binding_version, ordinal, idempotency_key,
        request_digest, text_document, text_sha256, state, created_at, ready_at)
       SELECT $2, $3, course_id, course_revision_id, stable_lesson_id, content_provenance_id,
        owner_id, content_kind, binding_version + 1, ordinal + 1, idempotency_key, request_digest,
        text_document, text_sha256, state, created_at, ready_at FROM ${content} WHERE content_ref = $1`,
        [first.contentRef, randomUUID(), randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    expect(
      await observer.query(`SELECT text_document, state FROM ${content} WHERE content_ref = $1`, [
        first.contentRef,
      ]),
    ).toEqual(before);
    await expect(reserveText(draft, 'Separately reserved valid TEXT')).resolves.toMatchObject({
      contentRef: expect.any(String),
    });
  });

  async function reserveText(
    draft: BindingCourse,
    markdown: string,
    lesson?: BindingLesson,
  ): Promise<ReservedText> {
    return database.source.transaction(async (manager) => {
      const admitted = await readAdmittedFixture(manager, database, draft, lesson);
      const result = await TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(
        manager,
        admitted,
      ).reserveText({ idempotencyKey: randomUUID(), markdown });
      return { draft, association: admitted.association, ...textReference(result) };
    });
  }
});

function fileReservation(kind: MediaFileKind): MediaReserveFile {
  return {
    idempotencyKey: randomUUID(),
    kind,
    expectedPresentationVersion: 0,
    expectedSha256: 'b'.repeat(64),
    expectedByteLength: 210,
    expiresAt: new Date(Date.now() + 600_000),
  };
}

function reservationRows(database: MediaTestDatabase, draft: BindingCourse): Promise<unknown> {
  return database.observer.query(
    `WITH owned AS (SELECT id FROM ${database.schema}.media_immutable_content WHERE course_id = $1)
     SELECT (SELECT count(*)::integer FROM owned) AS candidates,
            (SELECT count(*)::integer FROM ${database.schema}.media_upload_sessions WHERE generation_id IN (SELECT id FROM owned)) AS sessions,
            (SELECT count(*)::integer FROM ${database.schema}.media_effect_intents WHERE generation_id IN (SELECT id FROM owned)) AS intents`,
    [draft.courseId],
  );
}

function createdObject(result: unknown): Record<string, unknown> {
  if (typeof result !== 'object' || result === null)
    throw new Error('Expected a reservation result.');
  return { ...result };
}

function textReference(result: unknown): TextReference {
  const outcome = createdObject(result);
  const ref = createdObject(outcome.reference);
  expect(outcome.kind).toBe('CREATED');
  expect(ref.kind).toBe('TEXT');
  if (typeof ref.contentRef !== 'string' || typeof ref.bindingVersion !== 'number')
    throw new Error('Expected a typed TEXT reference.');
  return { contentRef: ref.contentRef, bindingVersion: ref.bindingVersion };
}

async function expectPointer(
  database: MediaTestDatabase,
  reference: ReservedText,
  version: number,
): Promise<void> {
  const result: unknown = await database.observer.query(
    `SELECT active_ref, content_version::text FROM ${database.schema}.media_presentation_pointers
     WHERE course_id = $1 AND stable_lesson_id = $2`,
    [reference.association.courseId, reference.association.stableLessonId],
  );
  expect(result).toEqual([{ active_ref: reference.contentRef, content_version: String(version) }]);
}

async function overlapWrites(
  database: MediaTestDatabase,
  courseId: string,
  table: MediaBarrierTable,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<readonly unknown[]> {
  const barrier = await startMediaWriteBarrier(database, table, courseId);
  const pending: Promise<unknown>[] = [];
  try {
    pending.push(first());
    const firstPid = await expectDatabaseBlock(
      database.observer,
      null,
      barrier.pid,
      new RegExp(table, 'u'),
    );
    pending.push(second());
    const secondPid = await expectDatabaseBlock(
      database.observer,
      null,
      firstPid,
      new RegExp(`${table}|pg_advisory_xact_lock`, 'u'),
    );
    expect(new Set([barrier.pid, firstPid, secondPid]).size).toBe(3);
    await barrier.release();
    return await Promise.all(pending);
  } finally {
    await barrier.release();
    await Promise.allSettled(pending);
    await barrier.dispose();
  }
}
