import type {
  MediaCatalogBindingBatchResult,
  MediaCatalogBindingConstructResult,
} from '../../../media/application/contracts/media-catalog-binding.contracts';
import type {
  CatalogMediaBindingSealContext,
  CatalogMediaBindingSealFacts,
} from '../contracts/catalog-media-binding.contracts';
import type {
  CatalogMediaBindingLockedRevisionBridgePort,
  CatalogMediaBindingObservationMapper,
} from '../interfaces/catalog-media-binding.ports';
import { CatalogMediaBindingRollbackSentinel } from './catalog-media-binding-rollback';

/** Resolves the complete observation partition using the manager that holds the source locks. */
export class CatalogMediaBindingLockedFacts {
  public constructor(
    private readonly mapper: CatalogMediaBindingObservationMapper,
    private readonly provider: CatalogMediaBindingLockedRevisionBridgePort,
  ) {}

  public async resolve(
    context: CatalogMediaBindingSealContext,
  ): Promise<CatalogMediaBindingSealFacts> {
    const constructed = await this.constructBridge(context.catalogSnapshotId);
    if (constructed?.kind !== 'CONSTRUCTED') this.mediaUnavailable();

    const request = this.mapper.mapRequest(context);
    let result: MediaCatalogBindingBatchResult;
    try {
      result = await constructed.bridge.resolveBatch(request);
    } catch {
      this.mediaUnavailable();
    }
    if (result?.kind !== 'RESOLVED') this.mediaUnavailable();

    const observations = this.mapper.mapObservations(context, result.observations);
    if (observations.kind === 'NOT_READY') {
      throw new CatalogMediaBindingRollbackSentinel({
        kind: 'NOT_READY',
        code: 'MEDIA_CONTENT_NOT_READY',
        catalogSnapshotId: context.catalogSnapshotId,
      });
    }
    return observations.facts;
  }

  private async constructBridge(
    courseRevisionId: string,
  ): Promise<MediaCatalogBindingConstructResult> {
    try {
      return await this.provider.createForLockedRevision({ courseRevisionId });
    } catch {
      this.mediaUnavailable();
    }
  }

  private mediaUnavailable(): never {
    throw new CatalogMediaBindingRollbackSentinel({
      kind: 'UNAVAILABLE',
      code: 'MEDIA_BRIDGE_UNAVAILABLE',
    });
  }
}
