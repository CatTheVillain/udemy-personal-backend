import { createHash } from 'node:crypto';

import type { RequestFingerprint, Uuid } from '../../domain/commerce-receipt.types';

/** The same actor's full-Cart request keeps its meaning even when the Cart changes. */
export function reserveRequestFingerprint(actorId: Uuid): RequestFingerprint {
  return createHash('sha256')
    .update(JSON.stringify({ operation: 'RESERVE', actorId: actorId.toLowerCase() }))
    .digest('hex');
}
