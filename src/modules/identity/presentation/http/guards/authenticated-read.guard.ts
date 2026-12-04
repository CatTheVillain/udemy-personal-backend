import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';

import { IdentityAccessFactsUnavailableFailure } from '../../../application/authentication/contracts/identity-authentication.contracts';
import { IdentityAuthenticationService } from '../../../application/authentication/services/identity-authentication.service';
import { readIdentitySessionCookie } from '../cookies/identity-session-cookie';
import { AuthenticatedIdentityHttpRequest } from '../interfaces/identity-http-request';
import { PublicProblemException } from '#shared/http/public-problem.exception';

/** Authenticates safe reads without CSRF validation or session mutation. */
@Injectable()
export class AuthenticatedReadGuard implements CanActivate {
  public constructor(private readonly authentication: IdentityAuthenticationService) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedIdentityHttpRequest>();
    let identity;
    try {
      identity = await this.authentication.getAuthenticatedIdentity(
        readIdentitySessionCookie(request.headers.cookie),
      );
    } catch (error: unknown) {
      if (error instanceof IdentityAccessFactsUnavailableFailure) {
        throw new ServiceUnavailableException();
      }
      throw error;
    }
    if (identity === null) {
      throw new PublicProblemException(HttpStatus.UNAUTHORIZED, 'authentication_required');
    }
    request.authenticatedReadUserId = identity.id;
    return true;
  }
}
