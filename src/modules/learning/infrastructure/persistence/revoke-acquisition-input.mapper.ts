import { isUuid } from '#shared/validation/uuid.validation';
import {
  InvalidRevokeAcquisitionAccessInput,
  type RevokeAcquisitionAccessInput,
} from '../../application/contracts/revoke-acquisition.contracts';

const UTC_INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/u;

export class RevokeAcquisitionInputMapper {
  public toInput(value: unknown): RevokeAcquisitionAccessInput {
    if (
      typeof value !== 'object' ||
      value === null ||
      Reflect.ownKeys(value).length !== 4 ||
      !('acquisitionId' in value) ||
      !('revokedAt' in value) ||
      !('sourceOrderId' in value) ||
      !('sourceEventId' in value) ||
      !Object.hasOwn(value, 'acquisitionId') ||
      !Object.hasOwn(value, 'revokedAt') ||
      !Object.hasOwn(value, 'sourceOrderId') ||
      !Object.hasOwn(value, 'sourceEventId')
    ) {
      throw new InvalidRevokeAcquisitionAccessInput();
    }
    const { acquisitionId, revokedAt, sourceOrderId, sourceEventId } = value;
    if (!isUuid(acquisitionId) || !isUuid(sourceOrderId) || !isUuid(sourceEventId)) {
      throw new InvalidRevokeAcquisitionAccessInput();
    }
    return {
      acquisitionId: acquisitionId.toLowerCase(),
      revokedAt: canonicalInstant(revokedAt),
      sourceOrderId: sourceOrderId.toLowerCase(),
      sourceEventId: sourceEventId.toLowerCase(),
    };
  }
}

function canonicalInstant(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidRevokeAcquisitionAccessInput();
  const parts = UTC_INSTANT.exec(value);
  const wholeSeconds = parts?.[1];
  if (wholeSeconds === undefined) throw new InvalidRevokeAcquisitionAccessInput();
  const canonical = `${wholeSeconds}.${(parts?.[2] ?? '').padEnd(3, '0')}Z`;
  const date = new Date(canonical);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== canonical) {
    throw new InvalidRevokeAcquisitionAccessInput();
  }
  return canonical;
}
