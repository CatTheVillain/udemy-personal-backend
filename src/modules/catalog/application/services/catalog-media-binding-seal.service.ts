import type {
  CatalogMediaBindingCaptureAttempt,
  SealCatalogSnapshotForAcquisitionInput,
} from '../contracts/catalog-media-binding.contracts';
import type {
  CatalogMediaBindingCapturePort,
  CatalogMediaBindingLockedRevisionBridgePort,
  CatalogMediaBindingObservationMapper,
  CatalogMediaBindingSealPort,
  CatalogMediaBindingSnapshotPort,
} from '../interfaces/catalog-media-binding.ports';
import { CatalogMediaBindingLockedFacts } from './catalog-media-binding-locked-facts';

/** Captures one coherent immutable snapshot under the caller's retained locks. */
export class CatalogMediaBindingSealApplicationService implements CatalogMediaBindingCapturePort {
  private readonly lockedFacts: CatalogMediaBindingLockedFacts;

  public constructor(
    private readonly snapshotPort: CatalogMediaBindingSnapshotPort,
    private readonly sealPort: CatalogMediaBindingSealPort,
    mapper: CatalogMediaBindingObservationMapper,
    provider: CatalogMediaBindingLockedRevisionBridgePort,
  ) {
    this.lockedFacts = new CatalogMediaBindingLockedFacts(mapper, provider);
  }

  public async sealForAcquisition(
    input: SealCatalogSnapshotForAcquisitionInput,
  ): Promise<CatalogMediaBindingCaptureAttempt> {
    const { context, isSealed } = await this.snapshotPort.lockDescribeForSeal(input);
    if (isSealed) return { kind: 'ALREADY_SEALED', catalogSnapshotId: context.catalogSnapshotId };

    const facts = await this.lockedFacts.resolve(context);
    return this.sealPort.seal({ context, ...facts });
  }
}
