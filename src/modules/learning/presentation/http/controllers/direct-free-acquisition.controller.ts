import {
  Body,
  Controller,
  HttpStatus,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { IdentityAccessFactsUnavailableFailure } from '../../../../identity/application/authentication/contracts/identity-authentication.contracts';
import { IdentityAuthenticationService } from '../../../../identity/application/authentication/services/identity-authentication.service';
import {
  clearIdentitySessionCookie,
  readIdentitySessionCookie,
} from '../../../../identity/presentation/http/cookies/identity-session-cookie';
import { AcquireDirectFreeCourse } from '../../../application/services/acquire-direct-free-course';
import { AcquireDirectFreeCourseRequestDto } from '../dto/direct-free-acquisition.request.dto';
import type { AcquireDirectFreeCourseResponseDto } from '../dto/direct-free-acquisition.response.dto';
import { LearningAuthenticatedCsrfGuard } from '../guards/learning-authentication.guard';
import { DirectFreeAcquisitionBodyFieldsInterceptor } from '../interceptors/direct-free-acquisition-body-fields.interceptor';
import { DirectFreeAcquisitionErrorMapper } from '../mappers/direct-free-acquisition-error.mapper';
import { DirectFreeAcquisitionTransportMapper } from '../mappers/direct-free-acquisition-transport.mapper';
import { ApiAcquireDirectFreeCourse } from '../metadata/direct-free-acquisition.openapi';

@ApiTags('learning')
@Controller('learning/direct-free-acquisitions')
export class DirectFreeAcquisitionController {
  public constructor(
    private readonly authentication: IdentityAuthenticationService,
    private readonly acquisition: AcquireDirectFreeCourse,
  ) {}

  @Post()
  @UseGuards(LearningAuthenticatedCsrfGuard)
  @UseInterceptors(DirectFreeAcquisitionBodyFieldsInterceptor)
  @ApiAcquireDirectFreeCourse()
  public async acquire(
    @Body() body: AcquireDirectFreeCourseRequestDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AcquireDirectFreeCourseResponseDto> {
    const key = DirectFreeAcquisitionTransportMapper.readIdempotencyKey(request);
    const learnerId = await this.readCurrentLearner(request, response);
    const result = await this.acquisition.execute(
      DirectFreeAcquisitionTransportMapper.toInput(learnerId, body, key),
    );
    if (result.kind !== 'SUCCESS') DirectFreeAcquisitionErrorMapper.throwFailure(result);
    response.status(
      !result.replay && result.terminal.outcome === 'CREATED' ? HttpStatus.CREATED : HttpStatus.OK,
    );
    return DirectFreeAcquisitionTransportMapper.toResponse(result.terminal);
  }

  private async readCurrentLearner(request: Request, response: Response): Promise<string> {
    let identity;
    try {
      identity = await this.authentication.getAuthenticatedIdentity(
        readIdentitySessionCookie(request.headers.cookie),
      );
    } catch (error: unknown) {
      if (error instanceof IdentityAccessFactsUnavailableFailure)
        throw new ServiceUnavailableException();
      throw error;
    }
    if (identity === null) {
      clearIdentitySessionCookie(response);
      throw new UnauthorizedException();
    }
    return identity.id;
  }
}
