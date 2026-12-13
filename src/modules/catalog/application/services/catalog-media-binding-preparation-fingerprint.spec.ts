import { createHash } from 'node:crypto';

import type { CatalogMediaBindingPreparationMember } from '../contracts/catalog-media-binding-preparation.contracts';
import {
  CatalogMediaBindingInvariantError,
  type InsertCatalogMediaBindingRow,
} from '../contracts/catalog-media-binding.contracts';
import { fingerprintCatalogMediaBindingPreparation } from './catalog-media-binding-preparation-fingerprint';

const snapshot = '00000000-0000-0000-0000-100000000000';
const first = '00000000-0000-0000-0000-000000000001';
const second = '00000000-0000-0000-0000-000000000002';
const absentMember: CatalogMediaBindingPreparationMember = {
  stableLessonId: first,
  contentProvenanceId: null,
  mediaSourceKind: null,
};
const readyMember: CatalogMediaBindingPreparationMember = {
  stableLessonId: second,
  contentProvenanceId: '',
  mediaSourceKind: 'TEXT',
};
const binding: InsertCatalogMediaBindingRow = {
  catalogSnapshotId: snapshot,
  stableLessonId: second,
  contentProvenanceId: '',
  contentRef: 'Ω\n:',
  contentKind: 'TEXT',
  lessonContentVersion: 0,
};

describe('Catalog Media preparation canonical facts', () => {
  it('freezes UUID ordering, null, empty, UTF-8 byte lengths and decimal version zero', () => {
    const expected = Buffer.from(
      'CMB-P7-PREP/v1\n' +
        'U36:00000000-0000-0000-0000-000000000001NNA\n' +
        'U36:00000000-0000-0000-0000-000000000002S0:S4:TEXTRS4:Ω\n:S4:TEXTV0;\n',
      'utf8',
    );
    const result = fingerprintCatalogMediaBindingPreparation({
      catalogSnapshotId: snapshot,
      members: [readyMember, absentMember],
      bindings: [binding],
    });
    expect(result.frame).toEqual(expected);
    expect(result).toMatchObject({
      abiVersion: 'CMB-P7-PREP/v1',
      factsDigest: createHash('sha256').update(expected).digest('hex'),
      membershipCount: 2,
      bindingCount: 1,
      absenceCount: 1,
    });
    const reordered = fingerprintCatalogMediaBindingPreparation({
      catalogSnapshotId: snapshot,
      members: [absentMember, readyMember],
      bindings: [binding],
    });
    expect(reordered).toStrictEqual(result);
  });

  it('distinguishes absence from a binding with empty provenance and version zero', () => {
    const absent = fingerprintCatalogMediaBindingPreparation({
      catalogSnapshotId: snapshot,
      members: [{ ...absentMember, stableLessonId: second }],
      bindings: [],
    });
    const ready = fingerprintCatalogMediaBindingPreparation({
      catalogSnapshotId: snapshot,
      members: [readyMember],
      bindings: [binding],
    });
    expect(absent.factsDigest).not.toBe(ready.factsDigest);
    expect(absent).toMatchObject({ membershipCount: 1, bindingCount: 0, absenceCount: 1 });
  });

  it('rejects duplicate lessons and a binding for a different authored media source kind', () => {
    expect(() =>
      fingerprintCatalogMediaBindingPreparation({
        catalogSnapshotId: snapshot,
        members: [absentMember, absentMember],
        bindings: [],
      }),
    ).toThrow(CatalogMediaBindingInvariantError);
    expect(() =>
      fingerprintCatalogMediaBindingPreparation({
        catalogSnapshotId: snapshot,
        members: [{ ...readyMember, mediaSourceKind: 'VIDEO' }],
        bindings: [binding],
      }),
    ).toThrow(CatalogMediaBindingInvariantError);
  });
});
