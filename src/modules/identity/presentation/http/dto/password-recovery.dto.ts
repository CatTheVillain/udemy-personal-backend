import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';

import {
  IDENTITY_OPAQUE_TOKEN_PATTERN,
  IsIdentityAsciiEmail,
  IsIdentityRawPassword,
} from '#shared/validation/identity-input.validation';

export class PasswordResetRequestDto {
  @ApiProperty({ example: 'student@example.test', minLength: 1, maxLength: 254 })
  @IsString()
  @IsIdentityAsciiEmail()
  public readonly email!: string;
}

export class PasswordResetCompleteDto {
  @ApiProperty({ pattern: IDENTITY_OPAQUE_TOKEN_PATTERN.source, minLength: 43, maxLength: 43 })
  @IsString()
  @Matches(IDENTITY_OPAQUE_TOKEN_PATTERN)
  public readonly token!: string;

  @ApiProperty({ example: 'not-a-real-password' })
  @IsString()
  @IsIdentityRawPassword()
  public readonly newPassword!: string;
}

export class PasswordResetAcceptedDto {
  @ApiProperty({ type: Boolean, example: true })
  public readonly accepted: true = true;
}

export class PasswordResetAcceptedApiResponseDto {
  @ApiProperty({ type: () => PasswordResetAcceptedDto })
  public readonly data!: PasswordResetAcceptedDto;
}
