import { Inject, Injectable } from '@nestjs/common';

import {
  PublicCatalogItem,
  PublicCatalogListQuery,
  PublicCatalogPage,
} from '../contracts/catalog-public-read.contracts';
import {
  CATALOG_PUBLIC_READ_PORT,
  CatalogPublicReadPort,
} from '../interfaces/catalog-public-read.port';
import type { Nullable } from '#shared/types/absence.types';

@Injectable()
export class CatalogPublicReadService {
  public constructor(
    @Inject(CATALOG_PUBLIC_READ_PORT) private readonly reads: CatalogPublicReadPort,
  ) {}

  public findByCourseId(courseId: string): Promise<Nullable<PublicCatalogItem>> {
    return this.reads.findByCourseId(courseId);
  }

  public list(query: PublicCatalogListQuery): Promise<PublicCatalogPage> {
    return this.reads.list(query);
  }
}
