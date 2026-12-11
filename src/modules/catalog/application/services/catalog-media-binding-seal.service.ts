import type {
  MediaCatalogBindingBridge,
  MediaCatalogBindingConstructResult,
  MediaCatalogBindingBatchResult,
} from '../../../media/application/contracts/media-catalog-binding.contracts';
import {
  type CatalogMediaBindingCaptureAttempt,
  type CatalogMediaBindingSealContext,
  type SealCatalogSnapshotForAcquisitionInput,
} from '../contracts/catalog-media-binding.contracts';
import type {
  CatalogMediaBindingCapturePort,
  CatalogMediaBindingLockedRevisionBridgePort,
  CatalogMediaBindingObservationMapper,
  CatalogMediaBindingSealPort,
  CatalogMediaBindingSnapshotPort,
} from '../interfaces/catalog-media-binding.ports';
import { CatalogMediaBindingRollbackSentinel } from './catalog-media-binding-rollback';

/** Captures one coherent immutable snapshot under the caller's retained locks. */
export class CatalogMediaBindingSealApplicationService implements CatalogMediaBindingCapturePort {
  public constructor(
    private readonly snapshotPort: CatalogMediaBindingSnapshotPort,
    private readonly sealPort: CatalogMediaBindingSealPort,
    private readonly mapper: CatalogMediaBindingObservationMapper,
    private readonly provider: CatalogMediaBindingLockedRevisionBridgePort,
  ) {}

  public async sealForAcquisition(
    input: SealCatalogSnapshotForAcquisitionInput,
  ): Promise<CatalogMediaBindingCaptureAttempt> {
    const { context, isSealed } = await this.snapshotPort.lockDescribeForSeal(input);
    if (isSealed) return { kind: 'ALREADY_SEALED', catalogSnapshotId: context.catalogSnapshotId };

    const constructed = await this.constructBridge(context.catalogSnapshotId);
    if (constructed?.kind !== 'CONSTRUCTED') this.mediaUnavailable();

    return this.sealLockedContext(context, constructed.bridge);
  }

  private async sealLockedContext(
    context: CatalogMediaBindingSealContext,
    bridge: MediaCatalogBindingBridge,
  ): Promise<CatalogMediaBindingCaptureAttempt> {
    const request = this.mapper.mapRequest(context);
    let result: MediaCatalogBindingBatchResult;
    try {
      result = await bridge.resolveBatch(request);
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
    return this.sealPort.seal({ context, ...observations.facts });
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
