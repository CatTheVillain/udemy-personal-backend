import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiExtraModels, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { SkipResponseEnvelope } from '#shared/http/skip-response-envelope.decorator';
import { AuthenticatedSessionContext } from '../../../../identity/application/authentication/contracts/identity-authentication.contracts';
import { CurrentAuthenticatedIdentity } from '../../../../identity/presentation/http/decorators/current-authenticated-identity.decorator';
import { CurrentAuthenticatedSession } from '../../../../identity/presentation/http/decorators/current-authenticated-session.decorator';
import { CurrentCart } from '../../../application/services/current-cart';
import { ReserveCurrentCart } from '../../../application/services/reserve-current-cart';
import { AddCartItemDto, CourseIdParamDto } from '../dto/current-cart.request.dto';
import { CartResponseDto } from '../dto/current-cart.response.dto';
import type { ReserveCartResponseDto } from '../dto/reserve-cart.response.dto';
import {
  CommerceAuthenticatedCsrfGuard,
  CommerceAuthenticatedReadGuard,
} from '../guards/commerce-authentication.guard';
import { RejectErasedCartFieldsInterceptor } from '../interceptors/reject-erased-cart-fields.interceptor';
import { CommerceProblemMapper } from '../mappers/commerce-problem.mapper';
import { CurrentCartRequestMapper } from '../mappers/current-cart.request-mapper';
import { CurrentCartResponseMapper } from '../mappers/current-cart.response-mapper';
import { ReserveCartRequestMapper } from '../mappers/reserve-cart.request-mapper';
import { ReserveCartResponseMapper } from '../mappers/reserve-cart.response-mapper';
import {
  ApiAddCartItem,
  ApiGetCurrentCart,
  ApiRemoveCartItem,
  ApiReserveCurrentCart,
} from '../metadata/current-cart.openapi';

/** The current Cart always belongs to the authenticated actor. */
@ApiTags('commerce')
@ApiExtraModels(ProblemDetailsDto)
@Controller('carts/current')
export class CurrentCartController {
  public constructor(
    private readonly cart: CurrentCart,
    private readonly reservations: ReserveCurrentCart,
  ) {}

  /** Reads existing membership without creating or locking a Cart. */
  @Get()
  @Header('Cache-Control', 'no-store')
  @UseGuards(CommerceAuthenticatedReadGuard)
  @ApiGetCurrentCart()
  public async get(@CurrentAuthenticatedIdentity() actorId: string): Promise<CartResponseDto> {
    const result = await this.cart.get(CurrentCartRequestMapper.toGetInput(actorId));
    if (result.kind === 'CART_NOT_FOUND') throw CommerceProblemMapper.cart('cart_not_found');
    return CurrentCartResponseMapper.toDto(result);
  }

  @Post('items')
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  @UseGuards(CommerceAuthenticatedCsrfGuard)
  @UseInterceptors(RejectErasedCartFieldsInterceptor)
  @ApiAddCartItem()
  public async add(
    @Body() dto: AddCartItemDto,
    @CurrentAuthenticatedSession() session: AuthenticatedSessionContext,
  ): Promise<CartResponseDto> {
    const result = await this.cart.add(CurrentCartRequestMapper.toAddInput(session.userId, dto));
    if (result.kind === 'CART_ITEM_EXISTS') throw CommerceProblemMapper.cart('cart_item_exists');
    return CurrentCartResponseMapper.toDto(result);
  }

  /** Removes one membership with a bodyless success response. */
  @Delete('items/:courseId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @SkipResponseEnvelope()
  @UseGuards(CommerceAuthenticatedCsrfGuard)
  @ApiRemoveCartItem()
  public async remove(
    @Param() params: CourseIdParamDto,
    @CurrentAuthenticatedSession() session: AuthenticatedSessionContext,
  ): Promise<void> {
    const result = await this.cart.remove(
      CurrentCartRequestMapper.toRemoveInput(session.userId, params),
    );
    if (result === 'CART_NOT_FOUND') throw CommerceProblemMapper.cart('cart_not_found');
    if (result === 'CART_ITEM_NOT_FOUND') throw CommerceProblemMapper.cart('cart_item_not_found');
  }

  /** Reserves the actor's entire Cart or returns the original frozen outcome for the key. */
  @Post('reservations')
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  @UseGuards(CommerceAuthenticatedCsrfGuard)
  @ApiReserveCurrentCart()
  public async reserve(
    @Body() body: unknown,
    @Req() request: Request,
    @CurrentAuthenticatedSession() session: AuthenticatedSessionContext,
  ): Promise<ReserveCartResponseDto> {
    const result = await this.reservations.execute(
      ReserveCartRequestMapper.toInput(session.userId, body, request),
    );
    if (result.kind === 'PROBLEM') throw CommerceProblemMapper.reserve(result.payload);
    return ReserveCartResponseMapper.toDto(result.payload);
  }
}
