import type { DataSource } from 'typeorm';

import { CatalogMediaStartContextReaderFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-media-start-context-reader.factory';
import { IdentityMediaStartGrantReaderFactory } from '../../../identity/infrastructure/persistence/typeorm-identity-media-start-grant-reader.factory';
import type {
  StartInstructorLessonContentCommand,
  StartInstructorLessonContentResult,
} from '../../application/contracts/media-start-admission.contracts';
import type {
  MediaStartAdmissionTransactionPort,
  MediaStartAdmissionWork,
} from '../../application/interfaces/media-start-admission-transaction.port';
import { StartInstructorLessonContent } from '../../application/services/start-instructor-lesson-content';
import { lockMediaPresentationLesson } from '../persistence/lock-media-presentation-lesson';
import { TypeOrmMediaImmutableContentFactory } from '../persistence/typeorm-media-immutable-content.factory';

/** Private START composition with no ingress authority or storage dependency. */
export class TypeOrmMediaStartAdmissionFactory {
  private readonly handler: StartInstructorLessonContent;

  public constructor(
    dataSource: DataSource,
    catalog = new CatalogMediaStartContextReaderFactory(),
    identity = new IdentityMediaStartGrantReaderFactory(),
  ) {
    this.handler = new StartInstructorLessonContent(
      new TypeOrmMediaStartAdmissionTransaction(dataSource, catalog, identity),
    );
  }

  public start(
    command: StartInstructorLessonContentCommand,
  ): Promise<StartInstructorLessonContentResult> {
    return this.handler.start(command);
  }
}

class TypeOrmMediaStartAdmissionTransaction implements MediaStartAdmissionTransactionPort {
  public constructor(
    private readonly dataSource: DataSource,
    private readonly catalog: CatalogMediaStartContextReaderFactory,
    private readonly identity: IdentityMediaStartGrantReaderFactory,
  ) {}

  public run(work: MediaStartAdmissionWork): Promise<StartInstructorLessonContentResult> {
    return this.dataSource.transaction('READ COMMITTED', (manager) => {
      const grant = this.identity.forManager(manager);
      return work({
        catalog: this.catalog.forManager(manager),
        lockLesson: (key) => lockMediaPresentationLesson(manager, key),
        hasCurrentInstructorGrant: async (actorId) =>
          (await grant.lockAndReadCurrentInstructorGrant(actorId)).kind === 'GRANTED',
        reservationFor: (lesson) =>
          TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(manager, lesson),
      });
    });
  }
}
