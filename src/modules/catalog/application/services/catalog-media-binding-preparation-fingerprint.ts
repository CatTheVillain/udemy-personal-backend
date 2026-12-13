import { createHash } from 'node:crypto';

import type { Nullable, Optional } from '#shared/types/absence.types';
import { isUuid } from '#shared/validation/uuid.validation';

import {
  CATALOG_MEDIA_BINDING_PREPARATION_ABI,
  type CatalogMediaBindingPreparationCanonicalFacts,
  type CatalogMediaBindingPreparationMember,
} from '../contracts/catalog-media-binding-preparation.contracts';
import {
  CatalogMediaBindingInvariantError,
  type InsertCatalogMediaBindingRow,
} from '../contracts/catalog-media-binding.contracts';

interface CatalogMediaBindingPreparationFactsInput {
  readonly catalogSnapshotId: string;
  readonly members: readonly CatalogMediaBindingPreparationMember[];
  readonly bindings: readonly InsertCatalogMediaBindingRow[];
}

/** Encodes opaque facts with byte lengths and explicit tags before hashing their ordered frame. */
export function fingerprintCatalogMediaBindingPreparation(
  input: CatalogMediaBindingPreparationFactsInput,
): CatalogMediaBindingPreparationCanonicalFacts {
  const { catalogSnapshotId, members, bindings } = input;
  const sorted = [...members].sort((left, right) =>
    compareUuid(left.stableLessonId, right.stableLessonId),
  );
  const remaining = new Map(bindings.map((row) => [row.stableLessonId, row]));
  if (remaining.size !== bindings.length || members.length === 0) return invalidFacts();

  const frames = [CATALOG_MEDIA_BINDING_PREPARATION_ABI + '\n'];
  let previousId: Nullable<string> = null;
  for (const member of sorted) {
    const { stableLessonId, contentProvenanceId, mediaSourceKind } = member;
    if (
      !isUuid(stableLessonId) ||
      stableLessonId !== stableLessonId.toLowerCase() ||
      stableLessonId === previousId
    )
      return invalidFacts();
    previousId = stableLessonId;
    frames.push(
      'U36:' +
        stableLessonId +
        encodeString(contentProvenanceId) +
        encodeString(mediaSourceKind) +
        encodeObservation(member, remaining.get(stableLessonId), catalogSnapshotId) +
        '\n',
    );
    remaining.delete(stableLessonId);
  }
  if (remaining.size !== 0) return invalidFacts();

  const frame = Buffer.from(frames.join(''), 'utf8');
  return {
    frame,
    abiVersion: CATALOG_MEDIA_BINDING_PREPARATION_ABI,
    factsDigest: createHash('sha256').update(frame).digest('hex'),
    membershipCount: members.length,
    bindingCount: bindings.length,
    absenceCount: members.length - bindings.length,
  };
}

function compareUuid(left: string, right: string): number {
  if (left < right) return -1;
  return left === right ? 0 : 1;
}

function encodeString(value: Nullable<string>): string {
  return value === null ? 'N' : 'S' + Buffer.byteLength(value, 'utf8') + ':' + value;
}

function encodeObservation(
  member: CatalogMediaBindingPreparationMember,
  binding: Optional<InsertCatalogMediaBindingRow>,
  catalogSnapshotId: string,
): string {
  if (member.contentProvenanceId === null && binding === undefined) return 'A';
  if (
    binding === undefined ||
    binding.catalogSnapshotId !== catalogSnapshotId ||
    binding.contentProvenanceId !== member.contentProvenanceId ||
    (member.mediaSourceKind !== null && member.mediaSourceKind !== binding.contentKind) ||
    !Number.isSafeInteger(binding.lessonContentVersion) ||
    binding.lessonContentVersion < 0
  )
    return invalidFacts();
  return (
    'R' +
    encodeString(binding.contentRef) +
    encodeString(binding.contentKind) +
    'V' +
    binding.lessonContentVersion +
    ';'
  );
}

function invalidFacts(): never {
  throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
}
