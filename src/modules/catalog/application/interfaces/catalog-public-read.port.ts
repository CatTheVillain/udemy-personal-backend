import {
  PublicCatalogItem,
  PublicCatalogListQuery,
  PublicCatalogPage,
} from '../contracts/catalog-public-read.contracts';
import type { Nullable } from '#shared/types/absence.types';

export const CATALOG_PUBLIC_READ_PORT = Symbol('CatalogPublicReadPort');

export interface CatalogPublicReadPort {
  findByCourseId(courseId: string): Promise<Nullable<PublicCatalogItem>>;
  list(query: PublicCatalogListQuery): Promise<PublicCatalogPage>;
}
