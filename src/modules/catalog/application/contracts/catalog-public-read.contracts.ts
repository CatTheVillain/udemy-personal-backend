import type { Nullable } from '#shared/types/absence.types';

export interface PublicCatalogPrice {
  readonly amount: number;
  readonly currency: string;
}

export interface PublicCatalogCurriculumItem {
  readonly order: number;
  readonly title: string;
}

export interface PublicCatalogItem {
  readonly courseId: string;
  readonly curriculum: readonly PublicCatalogCurriculumItem[];
  readonly price: PublicCatalogPrice;
  readonly publishedAt: Date;
  readonly summary: Nullable<string>;
  readonly title: string;
}

export interface PublicCatalogListQuery {
  readonly currency: Nullable<string>;
  readonly limit: number;
  readonly page: number;
  readonly priceMax: Nullable<number>;
  readonly priceMin: Nullable<number>;
  readonly search: Nullable<string>;
  readonly select: Nullable<string>;
  readonly sort: Nullable<string>;
}

export interface PublicCatalogPage {
  readonly items: readonly PublicCatalogItem[];
  readonly totalItems: number;
}
