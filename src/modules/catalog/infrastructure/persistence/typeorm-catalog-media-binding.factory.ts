import { EntityManager } from 'typeorm';

import { CatalogMediaBindingUnavailableError } from '../../application/contracts/catalog-media-binding.contracts';
import type {
  CatalogAttestedMediaReadPort,
  CatalogMediaBindingCapturePort,
  CatalogMediaBindingReadPort,
} from '../../application/interfaces/catalog-media-binding.ports';
import { CatalogMediaBindingLockedFacts } from '../../application/services/catalog-media-binding-locked-facts';
import { CatalogMediaBindingPreparationApplicationService } from '../../application/services/catalog-media-binding-preparation.service';
import { CatalogMediaBindingSealApplicationService } from '../../application/services/catalog-media-binding-seal.service';
import { CatalogMediaBindingLockedRevisionBridgeProvider } from './catalog-media-binding-locked-revision-bridge.provider';
import { CatalogMediaBindingMapper } from './mappers/catalog-media-binding.mapper';
import { TypeOrmCatalogMediaBindingRepository } from './repositories/typeorm-catalog-media-binding.repository';
import { TypeOrmCatalogMediaBindingSealRepository } from './repositories/typeorm-catalog-media-binding-seal.repository';
import { TypeOrmCatalogMediaBindingSourceRepository } from './repositories/typeorm-catalog-media-binding-source.repository';
import {
  hasActiveCatalogMediaBindingTransaction,
  TypeOrmCatalogAttestedMediaReadPort,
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

export interface CmbAttestedMediaReadExport {
  readonly readPort: CatalogAttestedMediaReadPort;
}

export class CmbMediaReadExportUnavailableError extends Error {
  public readonly code = 'cmb_media_read_export_unavailable';

  public constructor() {
    super('Catalog Media binding read export is unavailable.');
  }
}

interface CatalogMediaBindingScopedComponents {
  readonly mapper: CatalogMediaBindingMapper;
  readonly source: TypeOrmCatalogMediaBindingSourceRepository;
  readonly bindings: TypeOrmCatalogMediaBindingRepository;
  readonly seals: TypeOrmCatalogMediaBindingSealRepository;
  readonly seal: TypeOrmCatalogMediaBindingSealPort;
  readonly provider: CatalogMediaBindingLockedRevisionBridgeProvider;
}

/** Binds Catalog's capture and read capabilities to the caller's active manager. */
export class TypeOrmCatalogMediaBindingFactory {
  public static withManager(manager: EntityManager): CatalogMediaBindingScopedPorts {
    const { mapper, source, bindings, seals, seal, provider } =
      TypeOrmCatalogMediaBindingFactory.bind(manager);
    const snapshot = new TypeOrmCatalogMediaBindingSnapshotPort(
      manager,
      source,
      bindings,
      seals,
      mapper,
    );
    const capture = new CatalogMediaBindingSealApplicationService(snapshot, seal, mapper, provider);
    const read = new TypeOrmCatalogMediaBindingReadPort(manager, bindings, mapper);

    return {
      sealService: { sealForAcquisition: (input) => capture.sealForAcquisition(input) },
      readPort: { resolve: (input) => read.resolve(input) },
    };
  }

  /** Call only while the preparation transaction retains its Course and receipt row locks. */
  public static forPreparation(
    manager: EntityManager,
  ): CatalogMediaBindingPreparationApplicationService {
    const { mapper, source, bindings, seals, seal, provider } =
      TypeOrmCatalogMediaBindingFactory.bind(manager);
    return new CatalogMediaBindingPreparationApplicationService(
      {
        lockPreparationContext: async (identity) => {
          const authored = await source.lockDescribeForPreparation(identity);
          const rows = await bindings.lockBindings(authored.catalogSnapshotId);
          const existingSeal = await seals.lockSeal(authored.catalogSnapshotId);
          return mapper.mapPreparationContext(authored, rows, existingSeal);
        },
      },
      seal,
      new CatalogMediaBindingLockedFacts(mapper, provider),
    );
  }

  private static bind(manager: EntityManager): CatalogMediaBindingScopedComponents {
    if (!hasActiveCatalogMediaBindingTransaction(manager)) {
      throw new CatalogMediaBindingUnavailableError('LOCK_FAILURE');
    }
    const mapper = new CatalogMediaBindingMapper();
    const source = new TypeOrmCatalogMediaBindingSourceRepository(manager);
    const bindings = new TypeOrmCatalogMediaBindingRepository(manager);
    const seals = new TypeOrmCatalogMediaBindingSealRepository(manager);
    const seal = new TypeOrmCatalogMediaBindingSealPort(manager, bindings, seals, mapper);
    const provider = new CatalogMediaBindingLockedRevisionBridgeProvider(manager);
    return { mapper, source, bindings, seals, seal, provider };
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

  /** Exposes the sealed server-derived binding projection within this caller transaction. */
  public static async createAttestedReadExport(
    input: CmbMediaReadExportInput,
  ): Promise<CmbAttestedMediaReadExport> {
    try {
      const { mapper, source, bindings, seals } = this.bind(input.manager);
      return {
        readPort: new TypeOrmCatalogAttestedMediaReadPort(
          input.manager,
          source,
          bindings,
          seals,
          mapper,
        ),
      };
    } catch {
      throw new CmbMediaReadExportUnavailableError();
    }
  }
}
