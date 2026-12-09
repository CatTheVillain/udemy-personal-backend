import { EntityManager } from 'typeorm';

import type { MediaAttachment } from '../../application/contracts/media-source.contracts';
import { MediaSourceAssociationPersistenceMapper } from './mappers/media-source-association.persistence-mapper';
import { TypeOrmMediaFileOperationRepository } from './repositories/typeorm-media-file-operation.repository';
import { TypeOrmMediaSourceAssociationRepository } from './repositories/typeorm-media-source-association.repository';

/** Bound to the existing Catalog transaction after the course is serialized. */
export class TypeOrmMediaAuthoringAttachment {
  private readonly associations: TypeOrmMediaSourceAssociationRepository;
  private readonly operations: TypeOrmMediaFileOperationRepository;

  public constructor(manager: EntityManager) {
    if (!manager.queryRunner?.isTransactionActive)
      throw new Error('Media attachment requires an active transaction.');
    this.associations = new TypeOrmMediaSourceAssociationRepository(manager);
    this.operations = new TypeOrmMediaFileOperationRepository(manager);
  }

  public async attach(input: MediaAttachment): Promise<void> {
    const version = await this.associations.nextBindingVersion(
      input.courseId,
      input.stableLessonId,
    );
    const record = MediaSourceAssociationPersistenceMapper.toAssociation(input, version);
    await this.associations.insert(record);
    if (input.source.kind === 'NEW_FILE') {
      await this.operations.insert(
        MediaSourceAssociationPersistenceMapper.toFileOperation(record.id, input.source),
      );
    }
  }
}
