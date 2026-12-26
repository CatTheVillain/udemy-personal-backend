import type { PasswordResetDeliveryConfiguration } from '../../../src/modules/identity/application/authentication/config/identity-auth.config';
import type { PasswordResetDelivery } from '../../../src/modules/identity/application/recovery/contracts/password-reset-delivery.contracts';
import { ResendPasswordResetDeliveryAdapter } from '../../../src/modules/identity/infrastructure/recovery/resend-password-reset-delivery.adapter';

const RECIPIENT = 'phase-b-adapter-recipient@example.test';
const configuration: PasswordResetDeliveryConfiguration = {
  apiKey: 're_abcdefghijklmnopqrstuvwxyz0123456789',
  from: 'onboarding@resend.dev',
  allowedRecipient: RECIPIENT,
};
const delivery: PasswordResetDelivery = {
  intentId: '99999999-9999-4999-8999-999999999999',
  userId: '88888888-8888-4888-8888-888888888888',
  recipient: RECIPIENT,
  rawToken: 'synthetic-raw-recovery-token',
  expiresAt: new Date('2026-12-25T00:00:00.000Z'),
};

describe('ResendPasswordResetDeliveryAdapter', () => {
  let fetchSpy: jest.SpyInstance;

  afterEach(() => {
    fetchSpy.mockRestore();
    jest.useRealTimers();
  });

  it('accepts only a 200 JSON response with a non-empty provider id', async () => {
    fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(response(200, { id: 'email-123' }));

    await expect(
      new ResendPasswordResetDeliveryAdapter(configuration).deliver(delivery),
    ).resolves.toBe('acknowledged');
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({
          Authorization: `Bearer ${configuration.apiKey}`,
          'Idempotency-Key': delivery.intentId,
        }),
      }),
    );
  });

  it.each([400, 401, 403, 404, 422])('classifies Resend %i as unavailable', async (status) => {
    fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(response(status, { message: 'synthetic' }));

    await expect(
      new ResendPasswordResetDeliveryAdapter(configuration).deliver(delivery),
    ).resolves.toBe('unavailable');
  });

  it.each([
    ['rate limited', response(429, { message: 'synthetic' })],
    ['server failure', response(500, { message: 'synthetic' })],
    ['malformed acceptance', response(200, { id: '' })],
    ['oversized accepted body', response(200, { id: 'x'.repeat(17_000) })],
  ])('classifies %s as unknown', async (_label, result) => {
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(result);

    await expect(
      new ResendPasswordResetDeliveryAdapter(configuration).deliver(delivery),
    ).resolves.toBe('unknown');
  });

  it('classifies a transport failure as unknown', async () => {
    fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('synthetic transport failure'));

    await expect(
      new ResendPasswordResetDeliveryAdapter(configuration).deliver(delivery),
    ).resolves.toBe('unknown');
  });

  it('aborts an unsettled provider request at the four-second adapter deadline', async () => {
    jest.useFakeTimers();
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_input: string | Request | URL, init?: RequestInit): Promise<Response> =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('synthetic abort')));
        }),
    );
    const outcome = new ResendPasswordResetDeliveryAdapter(configuration).deliver(delivery);

    await jest.advanceTimersByTimeAsync(3_999);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toBe('unknown');
  });

  it('aborts a stalled accepted response body at the four-second adapter deadline', async () => {
    jest.useFakeTimers();
    let providerSignal: AbortSignal | undefined;
    fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        (_input: string | Request | URL, init?: RequestInit): Promise<Response> => {
          providerSignal = init?.signal ?? undefined;
          const body = new ReadableStream<Uint8Array>({
            start(controller): void {
              controller.enqueue(new TextEncoder().encode('{"id":"'));
              providerSignal?.addEventListener('abort', () =>
                controller.error(new Error('synthetic response body abort')),
              );
            },
          });
          return Promise.resolve(
            new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
          );
        },
      );
    const outcome = new ResendPasswordResetDeliveryAdapter(configuration).deliver(delivery);

    await jest.advanceTimersByTimeAsync(3_999);
    expect(providerSignal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toBe('unknown');
    expect(providerSignal?.aborted).toBe(true);
  });

  it('performs no egress when the committed recipient is not the configured staging recipient', async () => {
    fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('outbound call was not expected'));
    const unapprovedDelivery: PasswordResetDelivery = {
      ...delivery,
      recipient: 'phase-b-unapproved-recipient@example.test',
    };

    await expect(
      new ResendPasswordResetDeliveryAdapter(configuration).deliver(unapprovedDelivery),
    ).resolves.toBe('unavailable');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

function response(status: number, body: object): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
