import {
  PublicCatalogCurriculumItem,
  PublicCatalogItem,
} from '../../../application/contracts/catalog-public-read.contracts';

export interface PublicCatalogCourseRow {
  readonly courseId: string;
  readonly priceAmount: number | string;
  readonly priceCurrency: string;
  readonly publishedAt: Date | string;
  readonly title: string;
}

export interface PublicCatalogLessonRow {
  readonly courseId: string;
  readonly order: number;
  readonly title: string;
}

export class PublicCatalogPersistenceMapper {
  public static toItem(
    course: PublicCatalogCourseRow,
    curriculum: readonly PublicCatalogLessonRow[],
  ): PublicCatalogItem {
    return {
      courseId: course.courseId,
      title: course.title,
      summary: null,
      price: { amount: Number(course.priceAmount), currency: course.priceCurrency },
      publishedAt: new Date(course.publishedAt),
      curriculum: curriculum.map((lesson): PublicCatalogCurriculumItem => ({
        title: lesson.title,
        order: lesson.order,
      })),
    };
  }
}
