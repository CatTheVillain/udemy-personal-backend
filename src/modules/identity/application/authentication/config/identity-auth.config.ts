import { AppConfig } from '#shared/config/app-config';
import type { Optional } from '#shared/types/absence.types';
import { canonicalizeIdentityEmail } from '#shared/validation/identity-input.validation';

const MINIMUM_HMAC_SECRET_BYTES = 32;
const MAXIMUM_RESEND_API_KEY_LENGTH = 256;
const RESEND_STAGING_DELIVERY_MODE = 'resend-staging';
const STAGING_DEPLOYMENT_STAGE = 'staging';

export interface PasswordResetDeliveryConfiguration {
  readonly apiKey: string;
  readonly from: string;
  readonly allowedRecipient: string;
}

export class IdentityAuthConfig {
  public readonly throttleHmacSecret: Buffer;
  public readonly corsAllowedOrigins: readonly string[];
  public readonly passwordResetDelivery: Optional<PasswordResetDeliveryConfiguration>;

  private constructor(
    throttleHmacSecret: Buffer,
    corsAllowedOrigins: readonly string[],
    passwordResetDelivery: Optional<PasswordResetDeliveryConfiguration>,
  ) {
    this.throttleHmacSecret = throttleHmacSecret;
    this.corsAllowedOrigins = corsAllowedOrigins;
    this.passwordResetDelivery = passwordResetDelivery;
  }

  public static from(environment: NodeJS.ProcessEnv): IdentityAuthConfig {
    const value = environment.IDENTITY_THROTTLE_HMAC_SECRET;
    if (value === undefined || !/^[A-Za-z0-9_-]+$/.test(value)) {
      throw new Error('Invalid identity authentication configuration.');
    }

    const secret = Buffer.from(value, 'base64url');
    if (secret.length < MINIMUM_HMAC_SECRET_BYTES || secret.toString('base64url') !== value) {
      throw new Error('Invalid identity authentication configuration.');
    }
    return new IdentityAuthConfig(
      secret,
      AppConfig.from(environment).corsAllowedOrigins,
      parsePasswordResetDelivery(environment),
    );
  }
}

function parsePasswordResetDelivery(
  environment: NodeJS.ProcessEnv,
): Optional<PasswordResetDeliveryConfiguration> {
  if (environment.PASSWORD_RESET_DELIVERY_MODE !== RESEND_STAGING_DELIVERY_MODE) {
    return undefined;
  }
  if (environment.DEPLOYMENT_STAGE !== STAGING_DEPLOYMENT_STAGE) return undefined;

  const apiKey = environment.RESEND_API_KEY;
  const from = parseBareEmail(environment.PASSWORD_RESET_DELIVERY_FROM);
  const allowedRecipient = parseBareEmail(environment.PASSWORD_RESET_DELIVERY_ALLOWED_RECIPIENT);
  if (!isResendApiKey(apiKey) || from === undefined || allowedRecipient === undefined) {
    return undefined;
  }
  return { apiKey, from, allowedRecipient };
}

function parseBareEmail(value: Optional<string>): Optional<string> {
  if (value === undefined) return undefined;
  const canonical = canonicalizeIdentityEmail(value);
  if (canonical !== value || !isBareEmail(canonical)) return undefined;
  return canonical;
}

function isBareEmail(value: string): boolean {
  if (value.length === 0 || value.length > 254) return false;
  const separator = value.indexOf('@');
  if (separator <= 0 || separator !== value.lastIndexOf('@')) return false;

  const local = value.slice(0, separator);
  const domain = value.slice(separator + 1);
  if (
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)
  ) {
    return false;
  }

  const labels = domain.split('.');
  return (
    labels.length >= 2 &&
    labels.every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label))
  );
}

function isResendApiKey(value: Optional<string>): value is string {
  return (
    value !== undefined &&
    value.length > 're_'.length &&
    value.length <= MAXIMUM_RESEND_API_KEY_LENGTH &&
    /^re_[A-Za-z0-9_-]+$/.test(value)
  );
}
