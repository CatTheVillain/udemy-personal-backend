import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiExtraModels, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { AuthenticatedSessionContext } from '../../../../identity/application/authentication/contracts/identity-authentication.contracts';
import { CurrentAuthenticatedSession } from '../../../../identity/presentation/http/decorators/current-authenticated-session.decorator';
import { CaptureOrderUseCase } from '../../../application/services/capture-order';
import { ReleaseOrderUseCase } from '../../../application/services/release-order';
import { EmptyCommerceCommandBodyDto, OrderIdParamDto } from '../dto/order-terminal.request.dto';
import type { OrderTerminalResponseDto } from '../dto/order-terminal.response.dto';
import { CommerceAuthenticatedCsrfGuard } from '../guards/commerce-authentication.guard';
import { CommerceProblemMapper } from '../mappers/commerce-problem.mapper';
import { OrderTerminalRequestMapper } from '../mappers/order-terminal.request-mapper';
import { OrderTerminalResponseMapper } from '../mappers/order-terminal.response-mapper';
import { ApiOrderTerminal } from '../metadata/order-terminal.openapi';

/** Owner-only operations on the actor's persisted reservation. */
@ApiTags('commerce')
@ApiExtraModels(ProblemDetailsDto, EmptyCommerceCommandBodyDto)
@UseGuards(CommerceAuthenticatedCsrfGuard)
@Controller('orders')
export class OrderTerminalController {
  public constructor(
    private readonly captureOrder: CaptureOrderUseCase,
    private readonly releaseOrder: ReleaseOrderUseCase,
  ) {}

  /** Captures an eligible reservation, or returns the outcome already frozen for this command. */
  @Post(':orderId/capture')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOrderTerminal('Capture an owner reservation or replay its terminal receipt')
  public async capture(
    @Param() params: OrderIdParamDto,
    @Body() body: unknown,
    @Req() request: Request,
    @CurrentAuthenticatedSession() session: AuthenticatedSessionContext,
  ): Promise<OrderTerminalResponseDto> {
    const input = OrderTerminalRequestMapper.toInput(session.userId, params, body, request);
    const result = await this.captureOrder.execute(input);
    if (result.kind === 'PROBLEM') throw CommerceProblemMapper.terminal(result.payload);
    return OrderTerminalResponseMapper.toDto(result.payload);
  }

  /** Releases an owner reservation, or returns the outcome already frozen for this command. */
  @Post(':orderId/release')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOrderTerminal('Release an owner reservation or replay its terminal receipt')
  public async release(
    @Param() params: OrderIdParamDto,
    @Body() body: unknown,
    @Req() request: Request,
    @CurrentAuthenticatedSession() session: AuthenticatedSessionContext,
  ): Promise<OrderTerminalResponseDto> {
    const input = OrderTerminalRequestMapper.toInput(session.userId, params, body, request);
    const result = await this.releaseOrder.execute(input);
    if (result.kind === 'PROBLEM') throw CommerceProblemMapper.terminal(result.payload);
    return OrderTerminalResponseMapper.toDto(result.payload);
  }
}
