import type { Nullable } from '#shared/types/absence.types';
import type { EnrollmentOrganizationState } from '../../domain/learning.types';

export const MAX_ORGANIZATION_VERSION = 9_223_372_036_854_775_807n;
export const ORGANIZATION_VERSION_PATTERN = /^(?:0|[1-9][0-9]{0,18})$/u;

export function isOrganizationVersion(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ORGANIZATION_VERSION_PATTERN.test(value) &&
    BigInt(value) <= MAX_ORGANIZATION_VERSION
  );
}

export interface SetEnrollmentOrganizationInput {
  readonly actorId: string;
  readonly enrollmentTarget: string;
  readonly organizationState: EnrollmentOrganizationState;
  readonly expectedOrganizationVersion: string;
}

export interface EnrollmentOrganization {
  readonly enrollmentTarget: string;
  readonly organizationState: EnrollmentOrganizationState;
  readonly archivedAt: Nullable<string>;
  readonly organizationVersion: string;
}

export type SetEnrollmentOrganizationResult =
  | { readonly kind: 'APPLIED'; readonly organization: EnrollmentOrganization }
  | { readonly kind: 'CONFLICT' }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'UNAVAILABLE' };
