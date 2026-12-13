import { HttpStatus, NotFoundException } from '@nestjs/common';
import { PublicProblemException } from '#shared/http/public-problem.exception';
import type { DirectFreeAcquisitionFailure } from '../../../application/contracts/direct-free-acquisition.contracts';

export class DirectFreeAcquisitionErrorMapper {
  public static throwFailure(result: DirectFreeAcquisitionFailure): never {
    switch (result.kind) {
      case 'NO_OFFER':
        throw new NotFoundException();
      case 'IDEMPOTENCY_CONFLICT':
        throw new PublicProblemException(HttpStatus.CONFLICT, 'direct_free_idempotency_conflict');
      case 'TARGET_REVOKED':
        throw new PublicProblemException(HttpStatus.CONFLICT, 'direct_free_acquisition_revoked');
      case 'UNAVAILABLE':
        throw new PublicProblemException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'direct_free_temporarily_unavailable',
        );
    }
  }
}
