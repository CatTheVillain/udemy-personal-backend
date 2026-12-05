import { Inject, Injectable } from '@nestjs/common';

import {
  EffectiveMinorRevision,
  EffectiveMinorRevisionQuery,
} from '../contracts/catalog-effective-minor.contracts';
import {
  EFFECTIVE_MINOR_REVISION_PORT,
  EffectiveMinorRevisionPort,
} from '../interfaces/catalog-effective-minor.port';

/** Resolves only the active, same-course MINOR correction branch for an acquired revision. */
@Injectable()
export class AcquiredRevisionMinorResolver {
  public constructor(
    @Inject(EFFECTIVE_MINOR_REVISION_PORT) private readonly revisions: EffectiveMinorRevisionPort,
  ) {}

  public resolve(query: EffectiveMinorRevisionQuery): Promise<EffectiveMinorRevision> {
    return this.revisions.resolve(query);
  }
}
