import type { DataSource } from 'typeorm';

import type {
  MyLearningItem,
  MyLearningPage,
} from '../../src/modules/learning/application/contracts/my-learning.contracts';
import { MyLearningService } from '../../src/modules/learning/application/services/my-learning.service';
import { TypeOrmLearningTransactionAdapter } from '../../src/modules/learning/infrastructure/persistence/typeorm-learning-transaction.adapter';
import {
  captureFor,
  insertIdentity,
  publishInitialFixture,
  publishLaterFixture,
  startLearningDatabase,
  type FixtureCourse,
  type LearningDatabase,
} from './learning.fixture';
import {
  grantLearningFixture,
  isProjectedCurrentSelection,
  isRecursiveCurrentSelection,
  learningFixtureLesson,
  queryRecords,
  setLearningPageOrder,
  traceLearningStatements,
  type LearningListStatement,
} from './my-learning-batch.fixture';

interface ListObservation {
  readonly page: MyLearningPage;
  readonly statements: readonly LearningListStatement[];
}

interface HistoryMarker {
  readonly id: string;
}

interface OwnedCourse {
  readonly markerId: string;
  readonly acquired: FixtureCourse;
  readonly effective: FixtureCourse;
  readonly item: MyLearningItem;
}

interface ListFixture {
  readonly actorId: string;
  readonly entries: readonly OwnedCourse[];
}

const ROW_MARK = /\bfor (update|share|no key update|key share)(?: of ([a-z_]+))?\s*$/u;
const LEARNING_LOCK_RELATION =
  /\bfrom\s+\S+\.(catalog_courses|catalog_course_public_visibility_states|catalog_course_publication_history|catalog_course_public_listings|catalog_course_revisions|catalog_course_revision_lessons|learning_enrollments)\b/gu;

describe('My Learning list read projections on PostgreSQL', () => {
  let database: LearningDatabase;
  let standard: ListFixture;
  let fallback: ListFixture;

  beforeAll(async () => {
    database = await startLearningDatabase();
    const { source, schema } = database;
    await expect(source.query('SHOW server_version_num')).resolves.toEqual([
      { server_version_num: '180004' },
    ]);
    const actorId = await insertIdentity(source.manager, schema);
    const otherActorId = await insertIdentity(source.manager, schema);
    const courses: FixtureCourse[] = [];
    for (let index = 0; index < 60; index++) {
      courses.push(await publishInitialFixture(source, [learningFixtureLesson()]));
    }
    courses.sort((left, right) => right.id.localeCompare(left.id));
    standard = await setupList(database, actorId, courses, courses);
    const outsider = await publishInitialFixture(source, [learningFixtureLesson()]);
    await grantLearningFixture(source, captureFor(otherActorId, outsider));

    const fallbackActorId = await insertIdentity(source.manager, schema);
    const lessons = [2, 0, 1].map((order) => ({ ...learningFixtureLesson(), order }));
    const initial = await publishInitialFixture(source, lessons);
    const minor = await publishLaterFixture(source, initial, 'MINOR', lessons);
    fallback = await setupList(database, fallbackActorId, [initial], [minor]);
  });

  afterAll(async () => {
    await database?.close();
  });

  it.each([
    [1, 13],
    [20, 145],
    [50, 355],
  ])(
    'retains complete owned results and exactly %i rows at the standard limit',
    async (limit, count) => {
      const observed = await observeList(database.source, standard.actorId, limit);
      const entries = standard.entries.slice(0, limit);
      expect(observed.page).toEqual({ items: entries.map(({ item }) => item), totalItems: 60 });
      expect(observed.statements).toHaveLength(count);
      expectOneTransaction(observed.statements);
      let locks = observed.statements.filter(({ sql }) => ROW_MARK.test(sql));
      for (const entry of entries.toSorted((left, right) =>
        left.acquired.id.localeCompare(right.acquired.id),
      )) {
        expectLockGroup(locks.slice(0, 7), standard.actorId, entry, limit > 1);
        locks = locks.slice(7);
      }
      expect(locks).toEqual([]);
    },
  );

  it('retains the scalar MINOR fallback, all ordered memberships and precise revision locks', async () => {
    const observed = await observeList(database.source, fallback.actorId, 1);
    const [entry] = fallback.entries;
    if (entry === undefined) throw new Error('Expected the MINOR fallback fixture.');
    expect(observed.page).toEqual({ items: [entry.item], totalItems: 1 });
    expectOneTransaction(observed.statements);
    const locks = observed.statements.filter(({ sql }) => ROW_MARK.test(sql));
    expectLockGroup(locks, fallback.actorId, entry, false);
    const selections = observed.statements.filter(isRecursiveCurrentSelection);
    expect(selections.map(({ parameters }) => parameters)).toEqual([
      [entry.acquired.revisionId, entry.effective.revisionId],
    ]);
    expect(selections[0]?.completedAt).toBeGreaterThan(locks[4]?.completedAt ?? Infinity);
    expect(selections[0]?.completedAt).toBeLessThan(locks[5]?.completedAt ?? -Infinity);
  });

  it.each([
    ['scalar list', 1],
    ['exact-current page', 20],
    ['MINOR fallback', 0],
  ])('returns only the required PostgreSQL fields for %s', async (label, limit) => {
    const fixture = limit === 0 ? fallback : standard;
    const observed = await observeList(database.source, fixture.actorId, limit || 1);
    const entries = fixture.entries.slice(0, limit || 1);
    const locks = observed.statements.filter(({ sql }) => ROW_MARK.test(sql));
    const lockedRows = locks.filter(({ sql }) => isProjectionRelation(lockedRelation(sql)));
    const proof = lockedRows.map(({ sql, result }) => ({
      relation: lockedRelation(sql),
      fields: rows(result).map((row) => Object.keys(row).sort()),
      rowCount: rows(result).length,
    }));
    const sample = proof.filter(
      (current, index) =>
        proof.findIndex(
          (previous) =>
            previous.relation === current.relation &&
            JSON.stringify(previous.fields) === JSON.stringify(current.fields),
        ) === index,
    );
    process.stdout.write('MyLearningProjection ' + JSON.stringify({ label, sample }) + '\n');

    const expected = entries
      .toSorted((left, right) => left.acquired.id.localeCompare(right.acquired.id))
      .flatMap((entry) => expectedProjection(fixture.actorId, entry, limit > 1));
    expect(
      lockedRows.map(({ sql, result }) => ({
        relation: lockedRelation(sql),
        values: rows(result).map((row) => sortedValues(Object.values(row))),
      })),
    ).toEqual(expected);
  });
});

async function setupList(
  { source, schema }: LearningDatabase,
  actorId: string,
  acquiredCourses: readonly FixtureCourse[],
  effectiveCourses: readonly FixtureCourse[],
): Promise<ListFixture> {
  const entries: OwnedCourse[] = [];
  for (const [index, acquired] of acquiredCourses.entries()) {
    const effective = effectiveCourses[index];
    if (effective === undefined) throw new Error('Expected an effective Course revision.');
    const enrollmentTarget = await grantLearningFixture(source, captureFor(actorId, acquired));
    const [marker] = await source.query<HistoryMarker[]>(
      'SELECT marker_history_id AS id FROM ' +
        schema +
        '.catalog_course_public_visibility_states WHERE course_id = $1',
      [acquired.id],
    );
    if (marker === undefined) throw new Error('Expected an initial visibility marker.');
    entries.push({
      markerId: marker.id,
      acquired,
      effective,
      item: {
        enrollmentTarget,
        courseId: acquired.id,
        acquiredCourseRevisionId: acquired.revisionId,
        authorizedContentRevisionId: effective.revisionId,
        accessState: 'AVAILABLE',
        restrictionNotice: null,
        updatedAt: new Date(
          Date.UTC(2026, 1, 1, 0, 0, acquiredCourses.length - index),
        ).toISOString(),
      },
    });
  }
  await setLearningPageOrder(
    source,
    schema,
    entries.map(({ item }) => item.enrollmentTarget),
  );
  return { actorId, entries };
}

async function observeList(
  source: DataSource,
  actorId: string,
  limit: number,
): Promise<ListObservation> {
  const trace = traceLearningStatements(source);
  try {
    const service = new MyLearningService(new TypeOrmLearningTransactionAdapter(source));
    const page = await service.list({ actorId, page: 1, limit });
    return { page, statements: trace.statements };
  } finally {
    trace.restore();
  }
}

function expectOneTransaction(statements: readonly LearningListStatement[]): void {
  expect(statements[0]?.sql).toBe('start transaction');
  expect(statements.at(-1)?.sql).toBe('commit');
  expect(new Set(statements.map(({ runner }) => runner)).size).toBe(1);
  expect(statements.map(({ completedAt }) => completedAt)).toEqual(
    statements.map((_, index) => index + 1),
  );
}

function expectLockGroup(
  group: readonly LearningListStatement[],
  actorId: string,
  { acquired, effective, item, markerId }: OwnedCourse,
  pageCurrent: boolean,
): void {
  const revisionLocks =
    acquired.revisionId === effective.revisionId
      ? ['catalog_course_revisions']
      : ['catalog_course_revisions', 'catalog_course_revisions'];
  expect(group.map(({ sql }) => lockedRelation(sql))).toEqual([
    'catalog_courses',
    'catalog_course_public_visibility_states',
    'catalog_course_publication_history',
    'catalog_course_public_listings',
    ...revisionLocks,
    'catalog_course_revision_lessons',
    'learning_enrollments',
  ]);
  expect(group.map(({ sql }) => ROW_MARK.exec(sql)?.slice(1))).toEqual([
    ['update', undefined],
    ['update', undefined],
    ['share', undefined],
    ['share', 'listing'],
    ['share', pageCurrent ? 'acquired' : undefined],
    ...revisionLocks.slice(1).map(() => ['share', undefined]),
    ['share', undefined],
    ['update', undefined],
  ]);
  for (const lock of group.slice(0, 4)) {
    expect(lock.parameters).toContain(acquired.id);
  }
  expect(group[2]?.parameters).toEqual(expect.arrayContaining([acquired.id, markerId]));
  expect(group[4]?.parameters).toEqual(
    expect.arrayContaining([acquired.id, acquired.revisionId, 'ACCEPTED']),
  );
  expect(group[4] !== undefined && isProjectedCurrentSelection(group[4])).toBe(pageCurrent);
  if (revisionLocks.length === 2) {
    expect(group[5]?.parameters).toEqual(
      expect.arrayContaining([effective.id, effective.revisionId, 'ACCEPTED']),
    );
    const selected = group[5];
    if (selected === undefined) throw new Error('Expected the locked effective revision.');
    const bindings = [
      ...selected.sql.matchAll(
        /\bcourserevisionentity\.(id|course_id|lifecycle)\s*=\s*\$(\d+)\b/gu,
      ),
    ].map(([, column, index]) => [column, selected.parameters[Number(index) - 1]]);
    expect(bindings).toEqual([
      ['id', effective.revisionId],
      ['course_id', effective.id],
      ['lifecycle', 'ACCEPTED'],
    ]);
  }
  expect(group.at(-2)?.parameters).toEqual([effective.revisionId]);
  expect(group.at(-2)?.sql).toMatch(
    /\border by\s+\S+\.lesson_order asc,\s*\S+\.id asc\s+for share/u,
  );
  expect(group.at(-1)?.parameters).toEqual(
    expect.arrayContaining([actorId, item.enrollmentTarget]),
  );
}

function lockedRelation(sql: string): string {
  const relations = [...sql.matchAll(LEARNING_LOCK_RELATION)].map((match) => match[1]);
  const relation = relations.at(-1);
  if (relation === undefined) throw new Error('Expected a tracked Learning lock.');
  return relation;
}

function isProjectionRelation(relation: string): boolean {
  return (
    relation === 'catalog_course_publication_history' ||
    relation === 'catalog_course_revisions' ||
    relation === 'catalog_course_revision_lessons' ||
    relation === 'learning_enrollments'
  );
}

function rows(result: unknown): Record<string, unknown>[] {
  return queryRecords(result).map((row) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new Error('Expected a PostgreSQL row object.');
    }
    return { ...row };
  });
}

function sortedValues(values: readonly unknown[]): string[] {
  return values.map((value) => JSON.stringify(value)).sort();
}

function expectedProjection(
  actorId: string,
  { acquired, effective, item, markerId }: OwnedCourse,
  pageCurrent: boolean,
): readonly unknown[] {
  const witness = pageCurrent
    ? [{ revisionId: acquired.revisionId, courseVersion: acquired.version }]
    : [];
  return [
    {
      relation: 'catalog_course_publication_history',
      values: [sortedValues([markerId, 'FIRST_PUBLICATION', 1, null])],
    },
    {
      relation: 'catalog_course_revisions',
      values: [sortedValues([acquired.id, acquired.revisionId, 'INITIAL', 'ACCEPTED', ...witness])],
    },
    ...(effective.revisionId === acquired.revisionId
      ? []
      : [
          {
            relation: 'catalog_course_revisions',
            values: [sortedValues([effective.revisionId, 'MINOR'])],
          },
        ]),
    {
      relation: 'catalog_course_revision_lessons',
      values: effective.lessons
        .toSorted((left, right) => left.order - right.order)
        .map(({ id }) => sortedValues([id])),
    },
    {
      relation: 'learning_enrollments',
      values: [
        sortedValues([item.enrollmentTarget, actorId, acquired.id, acquired.revisionId, 'ACTIVE']),
      ],
    },
  ];
}
