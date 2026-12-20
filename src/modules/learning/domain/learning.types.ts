export type EnrollmentStatus = 'ACTIVE' | 'REVOKED';
export type EnrollmentOrganizationState = 'ACTIVE' | 'ARCHIVED';

export const ENROLLMENT_ORGANIZATION_STATES = ['ACTIVE', 'ARCHIVED'] as const;
export type MyLearningAccessState = 'AVAILABLE' | 'RESTRICTED' | 'REVOKED';
export type LearningContentKind = 'VIDEO' | 'PDF' | 'TEXT';
