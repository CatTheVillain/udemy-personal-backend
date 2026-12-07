import {
  ResolveStableLessonMembershipInput,
  StableLessonMembership,
} from '../contracts/stable-lesson-membership.contracts';

export const STABLE_LESSON_MEMBERSHIP_PORT = Symbol('StableLessonMembershipPort');

export interface StableLessonMembershipPort {
  /**
   * Caller selects and authorizes an immutable acquired/effective pair before this read.
   * Returns false for a pair outside the acquired MINOR lineage, missing, foreign,
   * unsealed, unpublished, or non-member stable identities.
   */
  resolve(input: ResolveStableLessonMembershipInput): Promise<StableLessonMembership>;
}
