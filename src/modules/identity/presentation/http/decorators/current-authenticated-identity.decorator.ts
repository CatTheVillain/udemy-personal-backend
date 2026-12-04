import { createParamDecorator, ExecutionContext, UnauthorizedException } from '@nestjs/common';

import { AuthenticatedIdentityHttpRequest } from '../interfaces/identity-http-request';

export const CurrentAuthenticatedIdentity = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string => {
    const request = context.switchToHttp().getRequest<AuthenticatedIdentityHttpRequest>();
    if (request.authenticatedReadUserId === undefined) throw new UnauthorizedException();
    return request.authenticatedReadUserId;
  },
);
