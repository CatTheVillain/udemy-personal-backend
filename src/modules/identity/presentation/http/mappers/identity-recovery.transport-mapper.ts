import {
  PasswordResetCompletion,
  PasswordResetRequest,
} from '../../../application/recovery/contracts/identity-recovery.contracts';
import { PasswordResetCompleteDto, PasswordResetRequestDto } from '../dto/password-recovery.dto';
import { IdentityHttpRequest } from '../interfaces/identity-http-request';

export class IdentityRecoveryTransportMapper {
  public static toRequest(
    body: PasswordResetRequestDto,
    request: IdentityHttpRequest,
  ): PasswordResetRequest {
    return {
      email: body.email,
      origin: request.headers.origin,
      remoteAddress: request.socket.remoteAddress,
    };
  }

  public static toCompletion(
    body: PasswordResetCompleteDto,
    request: IdentityHttpRequest,
  ): PasswordResetCompletion {
    return { token: body.token, newPassword: body.newPassword, origin: request.headers.origin };
  }
}
