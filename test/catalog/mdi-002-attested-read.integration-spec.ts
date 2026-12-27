import { randomUUID } from 'node:crypto';

import type { EntityManager } from 'typeorm';

import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';

import {
  type BindingCourse,
  type BindingDatabase,
  type BindingLesson,
  insertBindingCourse,
  insertLaterPublication,
  insertMediaAssociation,
  newBindingLesson,
  startBindingDatabase,
} from './catalog-media-binding.fixture';

describe('MDI-002 Catalog attested immutable lesson read', () => {
  let database: BindingDatabase;

  beforeAll(async () => {
    database = await startBindingDatabase();
  });

  afterAll(async () => {
    await database?.close();
  });

  it('returns only the exact sealed tuple under the caller transaction, not a later current revision', async () => {
    const lesson = newBindingLesson('TEXT');
    const acquired = await insertBindingCourse(database, [lesson]);
    await insertMediaAssociation(database, acquired, lesson);
    const later = await insertLaterPublication(database, acquired);
    await insertMediaAssociation(database, later, later.lesson);

    await database.source.transaction(async (manager) => {
      await seal(manager, acquired);
      await seal(manager, later);

      const { readPort } = await TypeOrmCatalogMediaBindingFactory.createAttestedReadExport({
        manager,
      });
      await expect(
        readPort.resolveAttestedExact({
          authorizedContentRevisionId: acquired.catalogSnapshotId,
          stableLessonId: lesson.stableLessonId,
        }),
      ).resolves.toEqual(attested(acquired, lesson));

      // The pre-existing CMB export remains its deliberately smaller ABI: no provenance is
      // disclosed through it. MDI-002 consumes only the separately named private export.
      const oldRead = await TypeOrmCatalogMediaBindingFactory.createMediaReadExport({ manager });
      await expect(
        oldRead.readPort.resolve({
          catalogSnapshotId: acquired.catalogSnapshotId,
          stableLessonId: lesson.stableLessonId,
        }),
      ).resolves.toEqual({
        kind: 'FOUND',
        contentRef: lesson.contentRef,
        contentKind: lesson.contentKind,
        lessonContentVersion: lesson.lessonContentVersion,
      });
    });
  });

  it('fails closed for an unknown or wrong exact authorization key without selecting another binding', async () => {
    const lesson = newBindingLesson('TEXT');
    const acquired = await insertBindingCourse(database, [lesson]);
    await insertMediaAssociation(database, acquired, lesson);
    const later = await insertLaterPublication(database, acquired);
    await insertMediaAssociation(database, later, later.lesson);

    await database.source.transaction(async (manager) => {
      await seal(manager, acquired);
      await seal(manager, later);
      const { readPort } = await TypeOrmCatalogMediaBindingFactory.createAttestedReadExport({
        manager,
      });

      await expect(
        readPort.resolveAttestedExact({
          authorizedContentRevisionId: acquired.catalogSnapshotId,
          stableLessonId: randomUUID(),
        }),
      ).resolves.toEqual({ kind: 'ABSENT' });
      await expect(
        readPort.resolveAttestedExact({
          authorizedContentRevisionId: randomUUID(),
          stableLessonId: lesson.stableLessonId,
        }),
      ).resolves.toEqual({ kind: 'ABSENT' });
      await expect(
        readPort.resolveAttestedExact({
          authorizedContentRevisionId: later.catalogSnapshotId,
          stableLessonId: lesson.stableLessonId,
        }),
      ).resolves.toEqual(attested(later, later.lesson));
    });
  });

  it('does not export a private attested reader from the global manager', async () => {
    const exportAttempt = TypeOrmCatalogMediaBindingFactory.createAttestedReadExport({
      manager: database.source.manager,
    });

    await expect(exportAttempt).rejects.toMatchObject({
      code: 'cmb_media_read_export_unavailable',
    });
    await expect(exportAttempt).rejects.not.toHaveProperty('cause');
  });
});

async function seal(manager: EntityManager, target: BindingCourse): Promise<void> {
  await expect(
    TypeOrmCatalogMediaBindingFactory.withManager(manager).sealService.sealForAcquisition({
      catalogSnapshotId: target.catalogSnapshotId,
    }),
  ).resolves.toMatchObject({ kind: 'SEALED' });
}

function attested(target: BindingCourse, lesson: BindingLesson) {
  return {
    kind: 'FOUND',
    courseId: target.courseId,
    authorizedContentRevisionId: target.catalogSnapshotId,
    stableLessonId: lesson.stableLessonId,
    contentProvenanceId: lesson.contentProvenanceId,
    contentRef: lesson.contentRef,
    contentKind: lesson.contentKind,
    lessonContentVersion: lesson.lessonContentVersion,
  };
}
