import { createHash, randomBytes } from 'node:crypto';

import { IDENTITY_OPAQUE_TOKEN_PATTERN } from '#shared/validation/identity-input.validation';

const OPAQUE_TOKEN_BYTES = 32;

export function createOpaqueIdentityToken(): string {
  return randomBytes(OPAQUE_TOKEN_BYTES).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function isOpaqueIdentityToken(value: string): boolean {
  return IDENTITY_OPAQUE_TOKEN_PATTERN.test(value);
}
