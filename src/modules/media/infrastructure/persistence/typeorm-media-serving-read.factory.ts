import type { EntityManager } from 'typeorm';

import type {
  MediaServingReadPort,
  MediaServingTrustedTuple,
} from '../../application/contracts/media-serving-read.contracts';
import { TypeOrmMediaImmutableContentRepository } from './repositories/typeorm-media-immutable-content.repository';
import { TypeOrmMediaSourceAssociationRepository } from './repositories/typeorm-media-source-association.repository';

/**
 * Reads an already-attested immutable content generation through the caller's active
 * authorization transaction. It deliberately has no DataSource constructor, so it
 * cannot accidentally fall back to the global manager.
 */
export class TypeOrmMediaServingReadFactory {
  public static withManager(manager: EntityManager): MediaServingReadPort {
    if (!manager.queryRunner?.isTransactionActive) {
      throw new Error('Media serving read requires an active transaction manager.');
    }
    const repository = new TypeOrmMediaImmutableContentRepository(manager);
    const legacyAssociations = new TypeOrmMediaSourceAssociationRepository(manager);
    return {
      readExactForServing: (input: MediaServingTrustedTuple) => {
        if (!manager.queryRunner?.isTransactionActive || manager.queryRunner.isReleased) {
          throw new Error('Media serving read requires an active transaction manager.');
        }
        return repository.readExactForServing(input).then(async (result) => {
          if (result.kind !== 'ABSENT') return result;
          return legacyAssociations.findExactServingText(input);
        });
      },
    };
  }
}
