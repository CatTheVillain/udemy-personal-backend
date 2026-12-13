import type {
  CatalogMediaBindingPreparationFingerprint,
  CatalogMediaBindingPreparationIdentity,
} from '../contracts/catalog-media-binding-preparation.contracts';
import { CatalogMediaBindingInvariantError } from '../contracts/catalog-media-binding.contracts';
import type { CatalogMediaBindingPreparationSourcePort } from '../interfaces/catalog-media-binding-preparation.ports';
import type { CatalogMediaBindingSealPort } from '../interfaces/catalog-media-binding.ports';
import { CatalogMediaBindingLockedFacts } from './catalog-media-binding-locked-facts';
import { fingerprintCatalogMediaBindingPreparation } from './catalog-media-binding-preparation-fingerprint';

/** Reconstructs this exact E even if an acquisition has already sealed it. */
export class CatalogMediaBindingPreparationApplicationService {
  public constructor(
    private readonly source: CatalogMediaBindingPreparationSourcePort,
    private readonly seal: CatalogMediaBindingSealPort,
    private readonly lockedFacts: CatalogMediaBindingLockedFacts,
  ) {}

  /** The caller must commit these facts with the receipt promotion in the same transaction. */
  public async prepare(
    identity: CatalogMediaBindingPreparationIdentity,
  ): Promise<CatalogMediaBindingPreparationFingerprint> {
    const { context, members, existing } = await this.source.lockPreparationContext(identity);
    const facts = await this.lockedFacts.resolve(context);
    const prepared = fingerprintCatalogMediaBindingPreparation({
      catalogSnapshotId: identity.catalogSnapshotId,
      members,
      bindings: facts.readyBindings,
    });
    if (existing === null) {
      await this.seal.seal({ context, ...facts });
    } else {
      const stored = fingerprintCatalogMediaBindingPreparation({
        catalogSnapshotId: identity.catalogSnapshotId,
        members,
        bindings: existing.bindings,
      });
      if (
        existing.seal.membershipCount !== prepared.membershipCount ||
        existing.seal.bindingCount !== prepared.bindingCount ||
        existing.seal.absenceCount !== prepared.absenceCount ||
        stored.factsDigest !== prepared.factsDigest ||
        !stored.frame.equals(prepared.frame)
      )
        throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
    }

    return {
      abiVersion: prepared.abiVersion,
      factsDigest: prepared.factsDigest,
      membershipCount: prepared.membershipCount,
      bindingCount: prepared.bindingCount,
      absenceCount: prepared.absenceCount,
    };
  }
}
