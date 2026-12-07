export interface ResolveStableLessonMembershipInput {
  readonly acquiredRevisionId: string;
  readonly effectiveRevisionId: string;
  readonly stableLessonId: string;
}

export interface StableLessonMembership {
  readonly member: boolean;
}
