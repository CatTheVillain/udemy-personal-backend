import type {
  ResolveLearningMediaAccessInput,
  ResolveLearningMediaAccessResult,
} from '../contracts/learning-media-access.contracts';

export const LEARNING_MEDIA_ACCESS_PORT = Symbol('LearningMediaAccessPort');

/** Authorizes exact lesson content for an already authenticated internal caller. */
export interface LearningMediaAccessPort {
  resolve(input: ResolveLearningMediaAccessInput): Promise<ResolveLearningMediaAccessResult>;
}
