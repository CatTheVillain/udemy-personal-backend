import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

import { PublicProblemException } from '#shared/http/public-problem.exception';
import { AuthenticatedCsrfGuard } from '../../../../identity/presentation/http/guards/authenticated-csrf.guard';
import { AuthenticatedReadGuard } from '../../../../identity/presentation/http/guards/authenticated-read.guard';

@Injectable()
export class LearningAuthenticatedReadGuard implements CanActivate {
  public constructor(private readonly identityGuard: AuthenticatedReadGuard) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      return await this.identityGuard.canActivate(context);
    } catch (error: unknown) {
      if (error instanceof PublicProblemException && error.code === 'authentication_required') {
        throw new UnauthorizedException();
      }
      throw error;
    }
  }
}

@Injectable()
export class LearningAuthenticatedCsrfGuard implements CanActivate {
  public constructor(private readonly identityGuard: AuthenticatedCsrfGuard) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      return await this.identityGuard.canActivate(context);
    } catch (error: unknown) {
      // Identity uses the default forbidden exception for an untrusted Origin.
      if (error instanceof ForbiddenException && error.message === 'Forbidden') {
        throw new PublicProblemException(HttpStatus.FORBIDDEN, 'CSRF_INVALID');
      }
      throw error;
    }
  }
}
