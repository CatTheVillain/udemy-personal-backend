export interface CatalogLearningCourseLockInput {
  readonly courseId: string;
}

export interface CatalogLearningCourseLockResult {
  readonly courseId: string;
  readonly courseOwnerId: string;
}

export class CatalogLearningCourseMissingError extends Error {
  public readonly code = 'catalog_learning_course_missing';
  public readonly courseId: string;

  public constructor(courseId: string) {
    super('Catalog Learning course is missing.');
    this.name = 'CatalogLearningCourseMissingError';
    this.courseId = courseId;
  }
}

export class CatalogLearningCourseLockUnavailableError extends Error {
  public readonly code = 'catalog_learning_course_lock_unavailable';

  public constructor() {
    super('Catalog Learning course lock is unavailable.');
    this.name = 'CatalogLearningCourseLockUnavailableError';
  }
}
