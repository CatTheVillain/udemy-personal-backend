import { Module } from '@nestjs/common';

import { CatalogMediaStartContextReaderFactory } from '../typeorm-catalog-media-start-context-reader.factory';

/** Exposes only the supplied-manager Catalog START reader. */
@Module({
  providers: [CatalogMediaStartContextReaderFactory],
  exports: [CatalogMediaStartContextReaderFactory],
})
export class CatalogMediaStartPersistenceModule {}
