import type { PasswordResetDeliveryConfiguration } from '../../application/authentication/config/identity-auth.config';
import type { Nullable, Optional } from '#shared/types/absence.types';
import {
  PasswordResetDelivery,
  PasswordResetDeliveryPort,
  PasswordResetDeliveryResult,
} from '../../application/recovery/contracts/password-reset-delivery.contracts';

const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
const REQUEST_DEADLINE_MS = 4_000;
const MAXIMUM_RESPONSE_BYTES = 16_384;

interface ResendAcceptedResponse {
  readonly id: string;
}

/** Sends one staging recovery instruction after issuance has committed. */
export class ResendPasswordResetDeliveryAdapter implements PasswordResetDeliveryPort {
  public constructor(private readonly configuration: PasswordResetDeliveryConfiguration) {}

  public async deliver(delivery: PasswordResetDelivery): Promise<PasswordResetDeliveryResult> {
    if (delivery.recipient !== this.configuration.allowedRecipient) return 'unavailable';

    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), REQUEST_DEADLINE_MS);
    try {
      const response = await globalThis.fetch(RESEND_EMAILS_URL, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.configuration.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': delivery.intentId,
        },
        body: JSON.stringify({
          from: this.configuration.from,
          to: [delivery.recipient],
          subject: 'Password reset',
          text: createRecoveryInstruction(delivery.rawToken, delivery.expiresAt),
        }),
      });
      return await this.mapResponse(response);
    } catch {
      return 'unknown';
    } finally {
      clearTimeout(deadline);
    }
  }

  private async mapResponse(response: Response): Promise<PasswordResetDeliveryResult> {
    if (isDefinitiveRejection(response.status)) {
      discardResponse(response);
      return 'unavailable';
    }
    if (response.status !== 200 || !isJsonContentType(response.headers.get('content-type'))) {
      discardResponse(response);
      return 'unknown';
    }

    const text = await readBoundedResponseText(response);
    if (text === undefined) return 'unknown';
    return isAcceptedResponse(text) ? 'acknowledged' : 'unknown';
  }
}

function createRecoveryInstruction(token: string, expiresAt: Date): string {
  return [
    'Udemy Personal staging password reset',
    `This token expires at ${expiresAt.toISOString()}.`,
    'Submit it as the token field to POST /api/v1/auth/password-resets.',
    '',
    token,
  ].join('\n');
}

function isDefinitiveRejection(status: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 422;
}

function isJsonContentType(value: Nullable<string>): boolean {
  return value !== null && value.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
}

function discardResponse(response: Response): void {
  const body = response.body;
  if (body !== null) void body.cancel().catch(ignoreCancellationFailure);
}

async function readBoundedResponseText(response: Response): Promise<Optional<string>> {
  const body = response.body;
  if (body === null) return undefined;

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let byteCount = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      byteCount += next.value.byteLength;
      if (byteCount > MAXIMUM_RESPONSE_BYTES) {
        void reader.cancel().catch(ignoreCancellationFailure);
        return undefined;
      }
      chunks.push(next.value);
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(byteCount);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function ignoreCancellationFailure(): void {
  // An aborted or errored stream may reject cancellation after the outcome is known.
}

function isAcceptedResponse(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecordWithNonEmptyId(parsed);
  } catch {
    return false;
  }
}

function isRecordWithNonEmptyId(value: unknown): value is ResendAcceptedResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    value.id.length > 0
  );
}
