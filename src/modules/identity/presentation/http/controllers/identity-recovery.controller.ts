import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import { ApiExtraModels, ApiTags } from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { PublicProblemException } from '#shared/http/public-problem.exception';
import { SkipResponseEnvelope } from '#shared/http/skip-response-envelope.decorator';
import { IdentityRecoveryService } from '../../../application/recovery/services/identity-recovery.service';
import {
  PasswordResetAcceptedDto,
  PasswordResetCompleteDto,
  PasswordResetRequestDto,
} from '../dto/password-recovery.dto';
import { IdentityHttpRequest } from '../interfaces/identity-http-request';
import { IdentityRecoveryTransportMapper } from '../mappers/identity-recovery.transport-mapper';
import {
  ApiPasswordResetCompletionDocumentation,
  ApiPasswordResetRequestDocumentation,
} from '../metadata/identity-recovery-openapi.metadata';

@ApiTags('identity')
@ApiExtraModels(ProblemDetailsDto)
@Controller('auth')
export class IdentityRecoveryController {
  public constructor(private readonly recovery: IdentityRecoveryService) {}

  /** Accepts a recovery request without reading browser authentication state. */
  @Post('password-reset-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @Header('Cache-Control', 'no-store')
  @ApiPasswordResetRequestDocumentation()
  public requestReset(
    @Body() body: PasswordResetRequestDto,
    @Req() request: IdentityHttpRequest,
  ): PasswordResetAcceptedDto {
    const outcome = this.recovery.requestReset(
      IdentityRecoveryTransportMapper.toRequest(body, request),
    );
    if (outcome === 'forbidden') throw new ForbiddenException();
    return new PasswordResetAcceptedDto();
  }

  /** Completes recovery using only the one-time token from the request body. */
  @Post('password-resets')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  @SkipResponseEnvelope()
  @ApiPasswordResetCompletionDocumentation()
  public async completeReset(
    @Body() body: PasswordResetCompleteDto,
    @Req() request: IdentityHttpRequest,
  ): Promise<void> {
    const outcome = await this.recovery.completeReset(
      IdentityRecoveryTransportMapper.toCompletion(body, request),
    );
    if (outcome === 'forbidden') throw new ForbiddenException();
    if (outcome === 'invalid_token') {
      throw new PublicProblemException(HttpStatus.BAD_REQUEST, 'password_reset_token_invalid');
    }
  }
}
