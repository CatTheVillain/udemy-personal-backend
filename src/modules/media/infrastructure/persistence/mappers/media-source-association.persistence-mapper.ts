import { randomUUID } from 'node:crypto';

import type {
  MediaAttachment,
  MediaNewFile,
} from '../../../application/contracts/media-source.contracts';
import { MediaSourceAssociationEntity } from '../entities/media-source-association.entity';
import { MediaFileOperationEntity } from '../entities/media-file-operation.entity';

export class MediaSourceAssociationPersistenceMapper {
  public static toAssociation(
    input: MediaAttachment,
    bindingVersion: string,
  ): MediaSourceAssociationEntity {
    const row = new MediaSourceAssociationEntity();
    row.id = randomUUID();
    row.courseId = input.courseId;
    row.courseRevisionId = input.courseRevisionId;
    row.stableLessonId = input.stableLessonId;
    row.contentProvenanceId = input.contentProvenanceId;
    row.contentKind = input.contentKind;
    row.contentRef = randomUUID();
    row.bindingVersion = bindingVersion;
    row.textDocument = input.source.kind === 'NEW_TEXT' ? input.source.document : null;
    return row;
  }

  public static toFileOperation(
    associationId: string,
    source: MediaNewFile,
  ): MediaFileOperationEntity {
    const row = new MediaFileOperationEntity();
    row.id = randomUUID();
    row.associationId = associationId;
    row.contentKind = source.contentKind;
    row.locator = randomUUID();
    row.generationId = randomUUID();
    row.objectKeySuffix = randomUUID().replaceAll('-', '');
    row.storageMarker = randomUUID().replaceAll('-', '');
    row.expectedSha256 = source.expectedSha256;
    row.expectedByteLength = source.expectedByteLength;
    row.state = 'PENDING';
    row.verifiedAt = null;
    return row;
  }
}
