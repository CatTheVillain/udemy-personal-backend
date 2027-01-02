import {
  type AfterQueryEvent,
  type BeforeQueryEvent,
  type DataSource,
  type EntitySubscriberInterface,
  type QueryRunner,
} from 'typeorm';
import { RawSqlResultsToEntityTransformer } from 'typeorm/query-builder/transformer/RawSqlResultsToEntityTransformer';

import { CoursePublicVisibilityStateEntity } from '../../src/modules/catalog/infrastructure/persistence/entities/course-public-visibility-state.entity';
import { CourseEntity } from '../../src/modules/catalog/infrastructure/persistence/entities/course.entity';
import { TypeOrmCatalogLearningSnapshotRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-learning-snapshot.repository';
import { MyLearningService } from '../../src/modules/learning/application/services/my-learning.service';
import { TypeOrmLearningTransactionAdapter } from '../../src/modules/learning/infrastructure/persistence/typeorm-learning-transaction.adapter';
import { backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  captureFor,
  expectDatabaseBlock,
  insertIdentity,
  publishInitialFixture,
  releaseLearningRunner,
  restrictLearningCourse,
  startLearningDatabase,
  type FixtureCourse,
  type LearningDatabase,
} from './learning.fixture';
import {
  grantLearningFixture,
  learningFixtureLesson,
  setLearningPageOrder,
  traceLearningStatements,
} from './my-learning-batch.fixture';

type Row = Record<string, unknown>;

interface OwnedCourse {
  readonly course: FixtureCourse;
  readonly target: string;
  readonly restricted: boolean;
}

interface OwnedPage {
  readonly actorId: string;
  readonly ordered: readonly OwnedCourse[];
}

interface PgColumn {
  readonly tableId: number;
  readonly columnId: number;
  readonly relation: string;
  readonly column: string;
}

interface SourceField {
  readonly name: string;
  readonly column: string;
  readonly tableId: unknown;
  readonly columnId: unknown;
  readonly source: string;
}

interface PgRows {
  readonly fields: readonly SourceField[];
  readonly rowCount: number;
  readonly rows: readonly Row[];
}

interface Statement {
  readonly runner: QueryRunner;
  readonly inTransaction: boolean;
  readonly sql: string;
  readonly parameters: readonly unknown[];
  driver?: PgRows;
}

interface ObservedTransform {
  readonly relation: string;
  readonly inputRows: number;
  readonly outputEntities: number;
  readonly properties: readonly string[];
}

interface Observation<Result> {
  readonly output: Result;
  readonly statements: readonly Statement[];
  readonly transforms: readonly ObservedTransform[];
}

const COURSE = 'catalog_courses';
const STATE = 'catalog_course_public_visibility_states';
const EVENT = 'catalog_course_public_visibility_events';
const AFFECTED = 'catalog_course_public_visibility_event_affected_lessons';
const MARKER = 'catalog_course_publication_history';
const LISTING = 'catalog_course_public_listings';
const ENROLLMENT = 'learning_enrollments';

const COURSE_FIELDS = ['course_version', 'current_published_revision_id', 'id'];
const STATE_FACTS = [
  'course_version',
  'current_event_id',
  'listing_reason',
  'listing_state',
  'marker_history_id',
  'restriction_reason',
  'restriction_scope',
  'source_kind',
];
const FULL_COURSE_FIELDS = [
  ...COURSE_FIELDS,
  'created_at',
  'current_initial_candidate_id',
  'owner_id',
  'updated_at',
].sort();
const FULL_STATE_FIELDS = [...STATE_FACTS, 'course_id'].sort();

describe('My Learning Course and visibility ORM reads on PostgreSQL', () => {
  let database: LearningDatabase;
  let initial: OwnedPage;
  let moderated: OwnedPage;
  let columns: readonly PgColumn[];

  beforeAll(async () => {
    database = await startLearningDatabase();
    const { source, schema } = database;
    await expect(source.query('SHOW server_version_num')).resolves.toEqual([
      { server_version_num: '180004' },
    ]);
    columns = await source.query(
      'SELECT c.oid::int AS "tableId", a.attnum::int AS "columnId", c.relname AS relation, a.attname AS "column" ' +
        'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ' +
        'JOIN pg_attribute a ON a.attrelid = c.oid ' +
        'WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND a.attnum > 0 AND NOT a.attisdropped',
      [schema, [COURSE, STATE]],
    );

    const prepared: FixtureCourse[] = [];
    for (let index = 0; index < 3; index++) {
      prepared.push(
        await publishInitialFixture(source, [
          { ...learningFixtureLesson(), order: 1 },
          learningFixtureLesson(),
        ]),
      );
    }
    const [affected, first, second] = prepared.sort((a, b) => a.id.localeCompare(b.id));
    const selectedLesson = affected?.lessons.find(({ order }) => order === 0);
    if (
      affected === undefined ||
      first === undefined ||
      second === undefined ||
      selectedLesson === undefined
    )
      throw new Error('Expected ordered Course and lesson fixtures.');
    await source.transaction((manager) =>
      restrictLearningCourse(manager, affected, [selectedLesson.id]),
    );

    // Reverse the initial page's lock order, and fix the relative mode order on the notice page.
    initial = await grantPage(database, [second, first]);
    moderated = await grantPage(database, [affected, second], affected.id);
  });

  afterAll(async () => {
    await database?.close();
  });

  it('keeps complete FULL Catalog snapshots and both entity transformations', async () => {
    for (const fixture of [initial, moderated]) {
      const [entry] = fixture.ordered;
      if (entry === undefined) throw new Error('Expected a fixture Course.');
      const { course } = entry;
      const facts = await readFacts(database, entry);
      const observed = await observe(database, columns, () =>
        database.source.transaction((manager) =>
          new TypeOrmCatalogLearningSnapshotRepository(manager).resolve({
            actorId: fixture.actorId,
            courseId: course.id,
            acquiredCourseRevisionId: course.revisionId,
          }),
        ),
      );
      expect(observed.output).toEqual({
        courseId: course.id,
        courseOwnerId: course.ownerId,
        currentPublishedRevisionId: course.revisionId,
        acquiredCourseRevisionId: course.revisionId,
        authorizedContentRevisionId: course.revisionId,
        authorizedContentKind: 'INITIAL',
        restriction: entry.restricted
          ? {
              scope: 'AFFECTED_LESSONS',
              affectedStableLessonIds: course.lessons
                .filter(({ order }) => order === 0)
                .map(({ id }) => id),
            }
          : { scope: 'NONE', affectedStableLessonIds: [] },
        lessons: course.lessons
          .toSorted((a, b) => a.order - b.order)
          .map(({ id, title, order }) => ({ stableLessonId: id, title, order })),
      });
      expect(transactionShape(observed.statements)).toEqual(['start transaction', 'commit', 1]);
      const reads = catalogReads(observed.statements);
      expectKeyedReads(reads, [entry]);
      expectDriverRows(reads, [facts]);
      expect(reads.map(projectedFields)).toEqual([FULL_COURSE_FIELDS, FULL_STATE_FIELDS]);
      expect(observed.transforms).toEqual([
        {
          relation: COURSE,
          inputRows: 1,
          outputEntities: 1,
          properties: [
            'courseVersion',
            'createdAt',
            'currentInitialCandidateId',
            'currentPublishedRevisionId',
            'id',
            'ownerId',
            'updatedAt',
          ],
        },
        {
          relation: STATE,
          inputRows: 1,
          outputEntities: 1,
          properties: [
            'courseId',
            'courseVersion',
            'currentEventId',
            'listingReason',
            'listingState',
            'markerHistoryId',
            'restrictionReason',
            'restrictionScope',
            'sourceKind',
          ],
        },
      ]);
      report(entry.restricted ? 'full-moderation' : 'full-initial', observed);
    }
  });

  it.each([
    ['scalar-initial', false, 1],
    ['page-initial', false, 2],
    ['scalar-moderation-notice', true, 1],
    ['page-moderation-notice', true, 2],
  ] as const)(
    'projects both keyed Catalog reads without entity hydration on %s',
    async (label, restricted, limit) => {
      const fixture = restricted ? moderated : initial;
      const sorted = fixture.ordered
        .slice(0, limit)
        .sort((a, b) => a.course.id.localeCompare(b.course.id));
      const facts = await Promise.all(sorted.map((entry) => readFacts(database, entry)));
      const observed = await observe(database, columns, () =>
        list(database.source, fixture.actorId, limit),
      );
      expectPage(observed.output, fixture, limit);
      expect(transactionShape(observed.statements)).toEqual(['start transaction', 'commit', 1]);
      const keyed = observed.statements.filter(
        ({ sql }) =>
          [COURSE, STATE, ENROLLMENT].includes(relationOf(sql)) && /\bfor update\s*$/iu.test(sql),
      );
      expect(
        keyed.map(({ sql, parameters, inTransaction }) => ({
          relation: relationOf(sql),
          parameters,
          inTransaction,
        })),
      ).toEqual(
        sorted.flatMap((entry) => [
          ...catalogLockKeys(entry),
          {
            relation: ENROLLMENT,
            parameters: [fixture.actorId, entry.target],
            inTransaction: true,
          },
          ...(entry.restricted ? catalogLockKeys(entry) : []),
        ]),
      );

      const reads = catalogReads(observed.statements);
      expectDriverRows(
        reads,
        facts.flatMap((fact, index) => (sorted[index]?.restricted ? [fact, fact] : [fact])),
      );
      expectProvenance(observed.statements, sorted, facts);
      report(label, observed);

      // These are the only assertions expected to fail on the exact historical implementation.
      // Report first so RED records both actual transformation calls and the actual pg fields.
      expect({
        courseFields: reads.filter(({ sql }) => relationOf(sql) === COURSE).map(projectedFields),
        stateFields: reads
          .filter(({ sql }) => relationOf(sql) === STATE)
          .map((statement) =>
            projectedFields(statement).filter((column) => column !== 'course_id'),
          ),
        transforms: observed.transforms,
      }).toEqual({
        courseFields: facts.flatMap((_, index) =>
          sorted[index]?.restricted ? [COURSE_FIELDS, COURSE_FIELDS] : [COURSE_FIELDS],
        ),
        stateFields: facts.flatMap((_, index) =>
          sorted[index]?.restricted ? [STATE_FACTS, STATE_FACTS] : [STATE_FACTS],
        ),
        transforms: [],
      });
    },
  );

  it('waits at the exact visibility state row behind a PostgreSQL FOR KEY SHARE lock', async () => {
    const [entry] = moderated.ordered;
    if (entry === undefined) throw new Error('Expected the moderated Course.');
    const { source, schema } = database;
    const before = await readFacts(database, entry);
    const trace = traceLearningStatements(source);
    const holder = source.createQueryRunner();
    let pending: Promise<unknown> | undefined;
    try {
      await holder.connect();
      await holder.startTransaction();
      const pid = await backendPid(holder);
      await expect(
        holder.query(
          'SELECT course_id FROM ' + schema + '.' + STATE + ' WHERE course_id = $1 FOR KEY SHARE',
          [entry.course.id],
        ),
      ).resolves.toEqual([{ course_id: entry.course.id }]);
      const request = list(source, moderated.actorId, 1);
      pending = request;
      void request.catch(() => undefined);

      const waitingPid = await expectDatabaseBlock(
        source,
        null,
        pid,
        // The activity row can truncate a wide SELECT before FROM or FOR UPDATE.
        // The only row lock this blocker holds is the selected state; inspect the full SQL below.
        /^select\b/u,
      );
      const waiter = trace.statements.filter(
        ({ runner, sql }) =>
          runner !== holder && relationOf(sql) === STATE && /\bfor update\s*$/u.test(sql),
      );
      expect(waiter.map(({ parameters, completedAt }) => [parameters, completedAt])).toEqual([
        [[entry.course.id], undefined],
      ]);
      await holder.rollbackTransaction();
      expectPage(await request, moderated, 1);
      expect(await readFacts(database, entry)).toEqual(before);
      process.stdout.write(
        'MyLearningOrmWait ' +
          JSON.stringify({
            waitingPid,
            blockingPid: pid,
            relation: STATE,
            key: entry.course.id,
            waiterMode: 'FOR UPDATE',
            blockerMode: 'FOR KEY SHARE',
            release: 'ROLLBACK',
          }) +
          '\n',
      );
    } finally {
      await releaseLearningRunner(holder);
      await Promise.allSettled([pending]);
      trace.restore();
    }
  });

  it.each(['missing-state', 'mismatched-restriction-reason'] as const)(
    'fails the owned list before Enrollment locking for %s',
    async (variant) => {
      const { source, schema } = database;
      const lesson = learningFixtureLesson();
      const course = await publishInitialFixture(source, [lesson]);
      await source.transaction((manager) => restrictLearningCourse(manager, course, [lesson.id]));
      const fixture = await grantPage(database, [course], course.id);
      const [entry] = fixture.ordered;
      if (entry === undefined) throw new Error('Expected the negative fixture Course.');
      const { state } = await readFacts(database, entry);

      // An isolated Course used only by this case keeps the healthy fixtures intact.
      const missing = variant === 'missing-state';
      const change = missing
        ? 'DELETE FROM ' + schema + '.' + STATE
        : 'UPDATE ' + schema + '.' + STATE + " SET restriction_reason = 'DANGEROUS_OR_RIGHTS'";
      await expect(
        source.query(change + ' WHERE course_id = $1 RETURNING course_id', [course.id]),
      ).resolves.toEqual([[{ course_id: course.id }], 1]);

      const observed = await observe(database, columns, async () => {
        await expect(list(source, fixture.actorId, 1)).rejects.toThrow(
          'My Learning snapshot is unavailable.',
        );
      });
      expect(transactionShape(observed.statements)).toEqual(['start transaction', 'rollback', 1]);
      const reads = catalogReads(observed.statements);
      expectKeyedReads(reads, [entry]);
      const [courseRead, stateRead] = reads;
      if (courseRead?.driver === undefined || stateRead?.driver === undefined)
        throw new Error('Expected both keyed reads before fail-closed denial.');
      expect(courseRead.driver.rowCount).toBe(1);
      expect(stateRead.driver.rowCount).toBe(missing ? 0 : 1);
      const ending = observed.statements
        .slice(observed.statements.indexOf(stateRead) + 1, -1)
        .map(({ sql, parameters }) => {
          expect(sql).toMatch(/\bfor share\s*$/iu);
          return { relation: relationOf(sql), parameters };
        });
      expect(ending).toEqual(
        missing
          ? []
          : [
              { relation: EVENT, parameters: [state.current_event_id, course.id] },
              { relation: EVENT, parameters: [course.id] },
            ],
      );
      process.stdout.write(
        'MyLearningOrmNegative ' +
          JSON.stringify({
            variant,
            stateRows: stateRead.driver.rowCount,
            ending,
            status: 'ROLLBACK',
            statements: observed.statements.map(({ sql, parameters }) => ({ sql, parameters })),
          }) +
          '\n',
      );
    },
  );
});

async function grantPage(
  { source, schema }: LearningDatabase,
  courses: readonly FixtureCourse[],
  restrictedCourseId?: string,
): Promise<OwnedPage> {
  const actorId = await insertIdentity(source.manager, schema);
  const ordered: OwnedCourse[] = [];
  for (const course of courses) {
    ordered.push({
      course,
      target: await grantLearningFixture(source, captureFor(actorId, course)),
      restricted: course.id === restrictedCourseId,
    });
  }
  await setLearningPageOrder(
    source,
    schema,
    ordered.map(({ target }) => target),
  );
  return { actorId, ordered };
}

function list(source: DataSource, actorId: string, limit: number) {
  return new MyLearningService(new TypeOrmLearningTransactionAdapter(source)).list({
    actorId,
    limit,
    page: 1,
  });
}

function expectPage(page: unknown, fixture: OwnedPage, limit: number): void {
  expect(page).toEqual({
    totalItems: fixture.ordered.length,
    items: fixture.ordered.slice(0, limit).map(({ course, target, restricted }, index) => ({
      courseId: course.id,
      enrollmentTarget: target,
      acquiredCourseRevisionId: course.revisionId,
      authorizedContentRevisionId: course.revisionId,
      accessState: restricted ? 'RESTRICTED' : 'AVAILABLE',
      restrictionNotice: null,
      updatedAt: new Date(Date.UTC(2026, 1, 1, 0, 0, fixture.ordered.length - index)).toISOString(),
    })),
  });
}

interface CourseFacts {
  readonly course: Row;
  readonly state: Row;
  readonly events: readonly Row[];
  readonly enrollment: Row;
}

async function readFacts(
  { source, schema }: LearningDatabase,
  { course, target, restricted }: OwnedCourse,
): Promise<CourseFacts> {
  const [courseRow] = await source.query<Row[]>(
    'SELECT * FROM ' + schema + '.' + COURSE + ' WHERE id = $1',
    [course.id],
  );
  const [state] = await source.query<Row[]>(
    'SELECT * FROM ' + schema + '.' + STATE + ' WHERE course_id = $1',
    [course.id],
  );
  const events = await source.query<Row[]>(
    'SELECT * FROM ' +
      schema +
      '.' +
      EVENT +
      ' WHERE course_id = $1 ORDER BY resulting_course_version',
    [course.id],
  );
  const [enrollment] = await source.query<Row[]>(
    'SELECT * FROM ' + schema + '.' + ENROLLMENT + ' WHERE enrollment_id = $1',
    [target],
  );
  if (courseRow === undefined || state === undefined || enrollment === undefined)
    throw new Error('Expected durable fixture facts.');
  expect(courseRow).toMatchObject({
    id: course.id,
    owner_id: course.ownerId,
    current_published_revision_id: course.revisionId,
    course_version: course.version + Number(restricted),
  });
  expect(state).toEqual({
    course_id: course.id,
    listing_state: 'LISTED',
    listing_reason: 'NONE',
    restriction_scope: restricted ? 'AFFECTED_LESSONS' : 'NONE',
    restriction_reason: restricted ? 'SIGNIFICANT_ERROR' : 'NONE',
    course_version: course.version + Number(restricted),
    current_event_id: restricted ? expect.any(String) : null,
    marker_history_id: restricted ? null : expect.any(String),
    source_kind: restricted ? 'MODERATION_EVENT' : 'INITIAL_MARKER',
  });
  expect(events).toHaveLength(Number(restricted));
  if (restricted)
    expect(events[0]).toMatchObject({
      id: state.current_event_id,
      course_id: course.id,
      after_restriction_scope: 'AFFECTED_LESSONS',
    });
  return { course: courseRow, state, events, enrollment };
}

function transactionShape(statements: readonly Statement[]): readonly unknown[] {
  return [
    statements[0]?.sql.toLowerCase(),
    statements.at(-1)?.sql.toLowerCase(),
    new Set(statements.map(({ runner }) => runner)).size,
  ];
}

function relationOf(sql: string): string {
  return /\bfrom\s+\S+?\.(\w+)\b/iu.exec(sql.replaceAll('"', ''))?.[1]?.toLowerCase() ?? '';
}

function isKeyedCatalogRead(sql: string): boolean {
  return (
    [COURSE, STATE].includes(relationOf(sql)) &&
    /^select\b[\s\S]*\bwhere\b[\s\S]*\bfor update\s*$/iu.test(sql) &&
    !/\bjoin\b/iu.test(sql)
  );
}

function catalogReads(statements: readonly Statement[]): Statement[] {
  return statements.filter(({ sql }) => isKeyedCatalogRead(sql));
}

function catalogLockKeys({ course }: OwnedCourse) {
  return [COURSE, STATE].map((relation) => ({
    relation,
    parameters: [course.id],
    inTransaction: true,
  }));
}

function expectKeyedReads(reads: readonly Statement[], order: readonly OwnedCourse[]): void {
  expect(
    reads.map(({ sql, parameters, inTransaction }) => {
      expect(sql).toMatch(/\bfor update\s*$/iu);
      return { relation: relationOf(sql), parameters, inTransaction };
    }),
  ).toEqual(order.flatMap(catalogLockKeys));
}

function projectedFields({ driver }: Statement): string[] {
  if (driver === undefined) throw new Error('Expected native PostgreSQL fields.');
  return driver.fields.map(({ column }) => column).sort();
}

function expectDriverRows(reads: readonly Statement[], facts: readonly CourseFacts[]): void {
  expect(reads).toHaveLength(facts.length * 2);
  for (const [index, read] of reads.entries()) {
    const fact = facts[Math.floor(index / 2)];
    const { driver } = read;
    if (fact === undefined || driver === undefined)
      throw new Error('Expected keyed driver evidence.');
    const row = index % 2 === 0 ? fact.course : fact.state;
    expect(driver.rowCount).toBe(1);
    expect(driver.rows).toEqual([
      Object.fromEntries(
        driver.fields.map(({ name, column }) => {
          expect(row).toHaveProperty(column);
          return [name, row[column]];
        }),
      ),
    ]);
  }
}

function expectProvenance(
  statements: readonly Statement[],
  entries: readonly OwnedCourse[],
  facts: readonly CourseFacts[],
): void {
  for (const [index, entry] of entries.entries()) {
    const fact = facts[index];
    if (fact === undefined) throw new Error('Expected visibility facts for the Course.');
    const courseSections = statements.flatMap(({ sql, parameters }, position) =>
      isKeyedCatalogRead(sql) && relationOf(sql) === COURSE && parameters.includes(entry.course.id)
        ? [position]
        : [],
    );
    expect(courseSections).toHaveLength(entry.restricted ? 2 : 1);
    for (const start of courseSections) {
      const provenance = statements.slice(start + 2);
      if (entry.restricted) {
        expect(
          provenance.slice(0, 3).map(({ sql, parameters }) => {
            expect(sql).toMatch(/\bfor share\s*$/iu);
            return { relation: relationOf(sql), parameters };
          }),
        ).toEqual([
          { relation: EVENT, parameters: [fact.state.current_event_id, entry.course.id] },
          { relation: EVENT, parameters: [entry.course.id] },
          { relation: AFFECTED, parameters: [fact.state.current_event_id] },
        ]);
      } else {
        const [marker, listing] = provenance;
        expect(marker?.sql).toMatch(/\bfor share\s*$/iu);
        expect(marker === undefined ? undefined : relationOf(marker.sql)).toBe(MARKER);
        expect(marker?.parameters).toEqual([fact.state.marker_history_id, entry.course.id]);
        expect(listing?.sql.replaceAll('"', '')).toMatch(
          /\bfrom\s+\S+\.catalog_course_public_listings\b[\s\S]*\bfor share of listing\s*$/iu,
        );
        expect(listing?.parameters).toEqual([entry.course.id]);
      }
    }
  }
}

async function observe<Result>(
  { source }: LearningDatabase,
  columns: readonly PgColumn[],
  run: () => Promise<Result>,
): Promise<Observation<Result>> {
  const statements: Statement[] = [];
  const subscriber: EntitySubscriberInterface = {
    beforeQuery(event: BeforeQueryEvent<unknown>): void {
      statements.push({
        runner: event.queryRunner,
        inTransaction: event.queryRunner.isTransactionActive,
        sql: event.query,
        parameters: event.parameters ?? [],
      });
    },
    afterQuery(event: AfterQueryEvent<unknown>): void {
      const relation = relationOf(event.query);
      if (!event.success || !isKeyedCatalogRead(event.query)) return;
      const statement = statements.find(
        ({ runner, sql, driver }) =>
          runner === event.queryRunner && sql === event.query && driver === undefined,
      );
      if (statement === undefined) throw new Error('Expected matching PostgreSQL query start.');
      statement.driver = readPgRows(event.rawResults, columns, relation);
    },
  };
  // spyOn calls the genuine transformer. Both observed entities run through the same observer in FULL.
  const spy = jest.spyOn(RawSqlResultsToEntityTransformer.prototype, 'transform');
  source.subscribers.push(subscriber);
  try {
    const output = await run();
    const transforms = spy.mock.calls.flatMap(([input, alias], index) => {
      if (!alias.hasMetadata) return [];
      const target = alias.metadata.target;
      if (target !== CourseEntity && target !== CoursePublicVisibilityStateEntity) return [];
      const value: unknown = spy.mock.results[index]?.value;
      if (!Array.isArray(value)) throw new Error('Expected genuine TypeORM transformer output.');
      const entity: unknown = value[0];
      return [
        {
          relation: alias.metadata.tableName,
          inputRows: input.length,
          outputEntities: value.length,
          properties: isRow(entity) ? Object.keys(entity).sort() : [],
        },
      ];
    });
    return { output, statements, transforms };
  } finally {
    const at = source.subscribers.indexOf(subscriber);
    if (at >= 0) source.subscribers.splice(at, 1);
    spy.mockRestore();
  }
}

function readPgRows(raw: unknown, columns: readonly PgColumn[], relation: string): PgRows {
  if (
    !isRow(raw) ||
    typeof raw.rowCount !== 'number' ||
    !Array.isArray(raw.fields) ||
    !Array.isArray(raw.rows)
  )
    throw new Error('Expected raw node-postgres field descriptors and rows.');
  return {
    rowCount: raw.rowCount,
    fields: raw.fields.map((field: unknown) => {
      if (!isRow(field) || typeof field.name !== 'string')
        throw new Error('Expected a native pg field.');
      const source = columns.find(
        ({ tableId, columnId }) =>
          Number(tableId) === field.tableID && Number(columnId) === field.columnID,
      );
      const column = source?.column ?? readColumnAlias(field.name, relation);
      if (column === undefined || (source !== undefined && source.relation !== relation))
        throw new Error('Unexpected source column on ' + relation + ': ' + field.name);
      return {
        name: field.name,
        column,
        tableId: field.tableID,
        columnId: field.columnID,
        source: source === undefined ? 'alias' : 'pg-catalog',
      };
    }),
    rows: raw.rows.map((row: unknown) => {
      if (!isRow(row)) throw new Error('Expected native pg result row.');
      return row;
    }),
  };
}

function readColumnAlias(name: string, relation: string): string | undefined {
  const alias = relation === COURSE ? 'CourseEntity_' : 'CoursePublicVisibilityStateEntity_';
  const column = (name.startsWith(alias) ? name.slice(alias.length) : name).replace(
    /[A-Z]/gu,
    (letter) => '_' + letter.toLowerCase(),
  );
  const allowed = relation === COURSE ? FULL_COURSE_FIELDS : FULL_STATE_FIELDS;
  return allowed.includes(column) ? column : undefined;
}

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function report<Result>(
  label: string,
  { output, statements, transforms }: Observation<Result>,
): void {
  process.stdout.write(
    'MyLearningOrm ' +
      JSON.stringify({
        label,
        output,
        transforms,
        statements: statements.map(({ sql, parameters, driver, inTransaction }) => ({
          sql,
          parameters,
          driver,
          inTransaction,
        })),
      }) +
      '\n',
  );
}
