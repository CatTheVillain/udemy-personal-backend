import type { DataSource, EntityManager, QueryRunner } from 'typeorm';

import type {
  CatalogMediaBindingPreparationDiscoveryHint,
  CatalogMediaBindingPreparationHint,
} from '../../src/modules/catalog/application/contracts/catalog-media-binding-preparation.contracts';
import type {
  CatalogMediaBindingReadResult,
  ResolveCatalogMediaBindingInput,
} from '../../src/modules/catalog/application/contracts/catalog-media-binding.contracts';
import { TypeOrmCatalogMediaBindingPreparationAdapter } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding-preparation.adapter';
import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import { type FixtureCourse, type LearningDatabase } from './learning.fixture';

export const RECEIPTS = 'catalog_media_binding_preparation_receipts';
export const SEALS = 'catalog_media_binding_seals';
export const BINDINGS = 'catalog_media_bindings';

interface PendingPreparation {
  readonly discovery: CatalogMediaBindingPreparationDiscoveryHint;
  readonly due: CatalogMediaBindingPreparationHint;
  readonly producer: TypeOrmCatalogMediaBindingPreparationAdapter;
}

export async function startPreparation(
  database: LearningDatabase,
  effective: FixtureCourse,
): Promise<PendingPreparation> {
  const producer = new TypeOrmCatalogMediaBindingPreparationAdapter(database.source);
  const discovery = (await producer.findUnreceipted()).find(
    (hint) => hint.catalogSnapshotId === effective.revisionId,
  );
  expect(discovery).toMatchObject({ courseId: effective.id });
  if (discovery === undefined) throw new Error('Expected the real producer to discover E.');
  await producer.materialize(discovery);
  const due = (await producer.findDue(null)).find(
    (hint) => hint.catalogSnapshotId === effective.revisionId,
  );
  if (due === undefined) throw new Error('Expected the materialized P7 receipt to be due.');
  return { discovery, due, producer };
}

export async function completePreparation(
  database: LearningDatabase,
  effective: FixtureCourse,
): Promise<CatalogMediaBindingPreparationDiscoveryHint> {
  const { discovery, due, producer } = await startPreparation(database, effective);
  await expect(producer.attempt(due)).resolves.toStrictEqual({ kind: 'COMPLETE' });
  return discovery;
}

interface PreparationRows {
  readonly receipts: readonly unknown[];
  readonly seals: readonly unknown[];
  readonly bindings: readonly unknown[];
  readonly enrollments: readonly unknown[];
  readonly directFree: readonly unknown[];
  readonly paidItems: readonly unknown[];
}

export const UNPREPARED: PreparationRows = {
  receipts: [],
  seals: [],
  bindings: [],
  enrollments: [],
  directFree: [],
  paidItems: [],
};

export async function preparationRows(
  database: LearningDatabase,
  effective: FixtureCourse,
): Promise<PreparationRows> {
  const { source, schema } = database;
  const id = [effective.revisionId];
  return {
    receipts: await source.query(
      `SELECT * FROM ${schema}.${RECEIPTS} WHERE catalog_snapshot_id = $1`,
      id,
    ),
    seals: await source.query(
      `SELECT * FROM ${schema}.${SEALS} WHERE catalog_snapshot_id = $1`,
      id,
    ),
    bindings: await source.query(
      `SELECT * FROM ${schema}.${BINDINGS} WHERE catalog_snapshot_id = $1 ORDER BY stable_lesson_id`,
      id,
    ),
    enrollments: await source.query(
      `SELECT * FROM ${schema}.learning_enrollments WHERE acquired_course_revision_id = $1`,
      id,
    ),
    directFree: await source.query(
      `SELECT * FROM ${schema}.learning_direct_free_acquisition_requests WHERE acquired_course_revision_id = $1`,
      id,
    ),
    paidItems: await source.query(
      `SELECT * FROM ${schema}.commerce_order_items WHERE course_revision_id = $1`,
      id,
    ),
  };
}

export interface ObservedSql {
  readonly runner: QueryRunner;
  readonly sql: string;
  readonly args: readonly unknown[];
}

type QueryObservation = (query: ObservedSql) => Promise<void> | void;

interface QueryTarget {
  query(sql: string, parameters?: unknown[], useStructuredResult?: boolean): Promise<unknown>;
}

export function observeSql(
  source: DataSource,
  after: QueryObservation,
  before?: QueryObservation,
): jest.SpyInstance {
  const create = source.createQueryRunner.bind(source);
  return jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
    const runner = create(mode);
    const target: QueryTarget = runner;
    const query = target.query.bind(target);
    jest.spyOn(target, 'query').mockImplementation(async (sql, args, useStructuredResult) => {
      const entry = { runner, sql: sql.replaceAll('"', '').toLowerCase(), args: args ?? [] };
      if (before !== undefined) await before(entry);
      const result = await query(sql, args, useStructuredResult);
      await after(entry);
      return result;
    });
    return runner;
  });
}

interface ObservedCmb {
  readonly manager: EntityManager;
  readonly key: ResolveCatalogMediaBindingInput;
  readonly result: CatalogMediaBindingReadResult;
}

type AfterCmb = (call: ObservedCmb) => Promise<CatalogMediaBindingReadResult>;

export function observeCmb(
  read: AfterCmb = async ({ result }) => result,
  actualKey: (key: ResolveCatalogMediaBindingInput) => ResolveCatalogMediaBindingInput = (key) =>
    key,
) {
  const calls: ObservedCmb[] = [];
  const create = TypeOrmCatalogMediaBindingFactory.createMediaReadExport.bind(
    TypeOrmCatalogMediaBindingFactory,
  );
  const factory = jest
    .spyOn(TypeOrmCatalogMediaBindingFactory, 'createMediaReadExport')
    .mockImplementation(async (input) => {
      const actual = await create(input);
      return {
        readPort: {
          resolve: async (key) => {
            const result = await actual.readPort.resolve(actualKey(key));
            const call = { manager: input.manager, key, result };
            calls.push(call);
            return read(call);
          },
        },
      };
    });
  return { calls, factory };
}

type GuardedPreparationTable = typeof BINDINGS | typeof RECEIPTS | typeof SEALS;

export async function mutateBeyondGuard(
  database: LearningDatabase,
  table: GuardedPreparationTable,
  trigger: string,
  mutate: (manager: EntityManager, qualifiedTable: string) => Promise<void>,
): Promise<void> {
  const qualifiedTable = `${database.schema}.${table}`;
  // Simulate committed corruption while restoring the original trigger before the caller can read.
  await database.source.transaction(async (manager) => {
    await manager.query(`ALTER TABLE ${qualifiedTable} DISABLE TRIGGER ${trigger}`);
    await mutate(manager, qualifiedTable);
    await manager.query(`ALTER TABLE ${qualifiedTable} ENABLE TRIGGER ${trigger}`);
  });
}

type CompleteReceiptFact = 'abi_version' | 'facts_digest';

interface ConstraintDefinition {
  readonly definition: string;
}

export async function withMalformedCompleteReceipt(
  database: LearningDatabase,
  effective: FixtureCourse,
  fact: CompleteReceiptFact,
  examine: () => Promise<void>,
): Promise<void> {
  const constraint = 'chk_catalog_media_prep_facts';
  const relation = `${database.schema}.${RECEIPTS}`;
  const values: readonly { readonly value: string }[] = await database.source.query(
    `SELECT ${fact} AS value FROM ${relation} WHERE catalog_snapshot_id = $1`,
    [effective.revisionId],
  );
  const [original] = values;
  if (original === undefined) throw new Error('Expected a real COMPLETE receipt to corrupt.');
  const definitions: ConstraintDefinition[] = await database.source.query(
    'SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2',
    [relation, constraint],
  );
  const [originalConstraint] = definitions;
  if (originalConstraint === undefined) throw new Error('Expected the migrated receipt check.');
  const trigger = 'trg_catalog_media_prep_guard';
  await mutateBeyondGuard(database, RECEIPTS, trigger, async (manager, table) => {
    await manager.query(`ALTER TABLE ${table} DROP CONSTRAINT ${constraint}`);
    await manager.query(`UPDATE ${table} SET ${fact} = $2 WHERE catalog_snapshot_id = $1`, [
      effective.revisionId,
      'p7-test-malformed',
    ]);
    await manager.query(
      `ALTER TABLE ${table} ADD CONSTRAINT ${constraint} ${originalConstraint.definition} NOT VALID`,
    );
  });
  try {
    await examine();
  } finally {
    await mutateBeyondGuard(database, RECEIPTS, trigger, async (manager, table) => {
      await manager.query(`UPDATE ${table} SET ${fact} = $2 WHERE catalog_snapshot_id = $1`, [
        effective.revisionId,
        original.value,
      ]);
      await manager.query(`ALTER TABLE ${table} VALIDATE CONSTRAINT ${constraint}`);
    });
  }
}
