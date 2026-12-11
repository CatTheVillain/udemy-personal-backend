import { EntityManager } from 'typeorm';

import { CatalogMediaBindingUnavailableError } from '../../application/contracts/catalog-media-binding.contracts';
import type {
  CatalogMediaBindingCapturePort,
  CatalogMediaBindingReadPort,
} from '../../application/interfaces/catalog-media-binding.ports';
import { CatalogMediaBindingSealApplicationService } from '../../application/services/catalog-media-binding-seal.service';
import { CatalogMediaBindingLockedRevisionBridgeProvider } from './catalog-media-binding-locked-revision-bridge.provider';
import { CatalogMediaBindingMapper } from './mappers/catalog-media-binding.mapper';
import { TypeOrmCatalogMediaBindingRepository } from './repositories/typeorm-catalog-media-binding.repository';
import { TypeOrmCatalogMediaBindingSealRepository } from './repositories/typeorm-catalog-media-binding-seal.repository';
import { TypeOrmCatalogMediaBindingSourceRepository } from './repositories/typeorm-catalog-media-binding-source.repository';
import {
  hasActiveCatalogMediaBindingTransaction,
  TypeOrmCatalogMediaBindingReadPort,
  TypeOrmCatalogMediaBindingSealPort,
  TypeOrmCatalogMediaBindingSnapshotPort,
} from './typeorm-catalog-media-binding.ports';

export { mapCatalogMediaBindingRollback } from '../../application/services/catalog-media-binding-rollback';

export interface CatalogMediaBindingScopedPorts {
  readonly sealService: CatalogMediaBindingCapturePort;
  readonly readPort: CatalogMediaBindingReadPort;
}

export interface CmbMediaReadExportInput {
  readonly manager: EntityManager;
}

export interface CmbMediaReadExport {
  readonly readPort: CatalogMediaBindingReadPort;
}

export class CmbMediaReadExportUnavailableError extends Error {
  public readonly code = 'cmb_media_read_export_unavailable';

  public constructor() {
    super('Catalog Media binding read export is unavailable.');
  }
}

/** Binds Catalog's capture and read capabilities to the caller's active manager. */
export class TypeOrmCatalogMediaBindingFactory {
  public static withManager(manager: EntityManager): CatalogMediaBindingScopedPorts {
    if (!hasActiveCatalogMediaBindingTransaction(manager)) {
      throw new CatalogMediaBindingUnavailableError('LOCK_FAILURE');
    }
    const mapper = new CatalogMediaBindingMapper();
    const source = new TypeOrmCatalogMediaBindingSourceRepository(manager);
    const bindings = new TypeOrmCatalogMediaBindingRepository(manager);
    const seals = new TypeOrmCatalogMediaBindingSealRepository(manager);
    const snapshot = new TypeOrmCatalogMediaBindingSnapshotPort(
      manager,
      source,
      bindings,
      seals,
      mapper,
    );
    const seal = new TypeOrmCatalogMediaBindingSealPort(manager, bindings, seals, mapper);
    const provider = new CatalogMediaBindingLockedRevisionBridgeProvider(manager);
    const capture = new CatalogMediaBindingSealApplicationService(snapshot, seal, mapper, provider);
    const read = new TypeOrmCatalogMediaBindingReadPort(manager, bindings, mapper);

    return {
      sealService: { sealForAcquisition: (input) => capture.sealForAcquisition(input) },
      readPort: { resolve: (input) => read.resolve(input) },
    };
  }

  /** Exposes only the exact read operation within this caller transaction. */
  public static async createMediaReadExport(
    input: CmbMediaReadExportInput,
  ): Promise<CmbMediaReadExport> {
    try {
      const { readPort } = this.withManager(input.manager);
      return { readPort };
    } catch {
      throw new CmbMediaReadExportUnavailableError();
    }
  }
}
