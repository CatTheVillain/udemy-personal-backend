import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { Writable } from 'node:stream';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request, { Agent, Response as SupertestResponse } from 'supertest';

import { AppModule } from '../../../src/app.module';
import { createIdentityDataSource } from '../../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { ApplicationOptions, configureApplication } from '../../../src/main';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresRun,
  startIsolatedPostgres,
} from '../../support/isolated-postgres-harness';

const ORIGIN = 'http://localhost:4200';
const REQUEST_PATH = '/api/v1/auth/password-reset-requests';
const STAGING_RECIPIENT = 'phase-b-staging-recipient@example.test';
const INITIAL_PASSWORD = 'phase b initial password';
const SYNTHETIC_KEY = 're_abcdefghijklmnopqrstuvwxyz0123456789';
const RESEND_URL = 'https://api.resend.com/emails';

interface FetchCall {
  readonly input: string | Request | URL;
  readonly init: RequestInit | undefined;
}

describe('Password-reset Resend staging delivery', () => {
  let app: INestApplication | undefined;
  let run: IsolatedPostgresRun | undefined;
  const previousEnvironment = new Map<string, string | undefined>();
  const fetchCalls: FetchCall[] = [];
  let fetchSpy: jest.SpyInstance | undefined;
  let logOutput = '';

  beforeAll(async () => {
    const plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    run = await startIsolatedPostgres(plan);
    await run.migrate({ createDataSource: createIdentityDataSource });
    applyEnvironment({
      NODE_ENV: 'test',
      CORS_ALLOWED_ORIGINS: ORIGIN,
      IDENTITY_THROTTLE_HMAC_SECRET: randomBytes(32).toString('base64url'),
      DATABASE_HOST: plan.environment.IDENTITY_TEST_POSTGRES_HOST,
      DATABASE_PORT: plan.environment.IDENTITY_TEST_POSTGRES_PORT,
      DATABASE_USERNAME: plan.environment.IDENTITY_TEST_DATABASE_USER,
      DATABASE_PASSWORD: plan.environment.IDENTITY_TEST_DATABASE_PASSWORD,
      DATABASE_NAME: plan.databaseName,
      DATABASE_SCHEMA: plan.schemaName,
      DEPLOYMENT_STAGE: 'staging',
      PASSWORD_RESET_DELIVERY_MODE: 'resend-staging',
      RESEND_API_KEY: SYNTHETIC_KEY,
      PASSWORD_RESET_DELIVERY_FROM: 'onboarding@resend.dev',
      PASSWORD_RESET_DELIVERY_ALLOWED_RECIPIENT: STAGING_RECIPIENT,
    });
  });

  beforeEach(async () => {
    applyEnvironment({
      DEPLOYMENT_STAGE: 'staging',
      PASSWORD_RESET_DELIVERY_MODE: 'resend-staging',
      RESEND_API_KEY: SYNTHETIC_KEY,
      PASSWORD_RESET_DELIVERY_FROM: 'onboarding@resend.dev',
      PASSWORD_RESET_DELIVERY_ALLOWED_RECIPIENT: STAGING_RECIPIENT,
    });
    fetchCalls.length = 0;
    logOutput = '';
    fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async (input: string | Request | URL, init?: RequestInit): Promise<globalThis.Response> => {
          fetchCalls.push({ input, init });
          return new globalThis.Response(JSON.stringify({ id: 'synthetic-provider-message-id' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      );
    await startApplication();
  });

  it('PB-AC-05 keeps disabled delivery fail-closed and preserves the neutral request response', async () => {
    const disabledRecipient = 'phase-b-disabled-recipient@example.test';
    await restartApplication({
      PASSWORD_RESET_DELIVERY_MODE: 'disabled',
      PASSWORD_RESET_DELIVERY_ALLOWED_RECIPIENT: disabledRecipient,
    });
    await register(disabledRecipient);

    const accepted = await http()
      .post(REQUEST_PATH)
      .set('Origin', ORIGIN)
      .send({ email: disabledRecipient });

    expectAccepted(accepted);
    await waitForSettledDelivery();
    expect(fetchCalls).toHaveLength(0);
  });

  it('PB-AC-01/02 keeps an allowlist mismatch neutral and performs zero outbound requests', async () => {
    const differentAccount = 'phase-b-unapproved-recipient@example.test';
    await register(differentAccount);

    const accepted = await http()
      .post(REQUEST_PATH)
      .set('Origin', ORIGIN)
      .send({ email: differentAccount });

    expectAccepted(accepted);
    await waitForSettledDelivery();
    expect(fetchCalls).toHaveLength(0);
  });

  it('PB-AC-05 keeps a non-staging deployment fail-closed with zero outbound requests', async () => {
    const nonStagingRecipient = 'phase-b-non-staging-recipient@example.test';
    await restartApplication({
      DEPLOYMENT_STAGE: 'production',
      PASSWORD_RESET_DELIVERY_ALLOWED_RECIPIENT: nonStagingRecipient,
    });
    await register(nonStagingRecipient);

    const accepted = await http()
      .post(REQUEST_PATH)
      .set('Origin', ORIGIN)
      .send({ email: nonStagingRecipient });

    expectAccepted(accepted);
    await waitForSettledDelivery();
    expect(fetchCalls).toHaveLength(0);
  });

  it('PB-AC-05 keeps malformed Resend configuration fail-closed with zero outbound requests', async () => {
    const malformedConfigurationRecipient = 'phase-b-malformed-key-recipient@example.test';
    await restartApplication({
      RESEND_API_KEY: 'malformed-resend-key',
      PASSWORD_RESET_DELIVERY_ALLOWED_RECIPIENT: malformedConfigurationRecipient,
    });
    await register(malformedConfigurationRecipient);

    const accepted = await http()
      .post(REQUEST_PATH)
      .set('Origin', ORIGIN)
      .send({ email: malformedConfigurationRecipient });

    expectAccepted(accepted);
    await waitForSettledDelivery();
    expect(fetchCalls).toHaveLength(0);
  });

  async function restartApplication(overrides: NodeJS.ProcessEnv): Promise<void> {
    await app?.close();
    app = undefined;
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await startApplication();
  }

  async function startApplication(): Promise<void> {
    const composition = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = composition.createNestApplication({ logger: false });
    const logSink = new Writable({
      write(chunk: Buffer, _encoding, callback): void {
        logOutput += chunk.toString();
        callback();
      },
    });
    configureApplication(app, new ApplicationOptions(undefined, logSink));
    await app.init();
  }

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      app = undefined;
      fetchSpy?.mockRestore();
      fetchSpy = undefined;
    }
  });

  afterAll(async () => {
    try {
      await run?.cleanup();
    } finally {
      for (const [key, value] of previousEnvironment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('PB-AC-02/03 sends only the locked canonical recipient through the fixed Resend contract', async () => {
    await register(STAGING_RECIPIENT);

    const accepted = await http().post(REQUEST_PATH).set('Origin', ORIGIN).send({
      email: STAGING_RECIPIENT.toUpperCase(),
    });
    expectAccepted(accepted);

    await waitFor(() => fetchCalls.length === 1, 'the staging Resend request');
    const [call] = fetchCalls;
    if (call === undefined) throw new Error('The staging Resend request was not captured.');
    expect(call.input).toBe(RESEND_URL);
    expect(call.init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(call.init?.headers).toMatchObject({
      Authorization: `Bearer ${SYNTHETIC_KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': expect.any(String),
    });
    expect(call.init?.body).toEqual(expect.any(String));
    const body = JSON.parse(call.init?.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      from: 'onboarding@resend.dev',
      to: [STAGING_RECIPIENT],
      text: expect.any(String),
    });
    expect(body.text).not.toContain('http');
    const rawToken = typeof body.text === 'string' ? body.text.split('\n').pop() : undefined;
    if (rawToken === undefined || rawToken.length === 0) {
      throw new Error('The synthetic recovery instruction did not contain its token.');
    }
    expect(logOutput).toContain('http_request_completed');
    expect(logOutput).not.toContain(SYNTHETIC_KEY);
    expect(logOutput).not.toContain(rawToken);
  });

  function applyEnvironment(environment: NodeJS.ProcessEnv): void {
    for (const [key, value] of Object.entries(environment)) {
      if (!previousEnvironment.has(key)) previousEnvironment.set(key, process.env[key]);
      process.env[key] = value;
    }
  }

  function http(): Agent {
    if (app === undefined) throw new Error('The Nest application was not initialized.');
    return request(app.getHttpServer());
  }

  async function register(email: string): Promise<void> {
    const proof = await http().get('/api/v1/auth/csrf').expect(200);
    const csrf = proof.body.data?.csrfToken;
    const cookies: unknown = proof.headers['set-cookie'];
    if (typeof csrf !== 'string' || !Array.isArray(cookies) || typeof cookies[0] !== 'string') {
      throw new Error('The pre-auth proof was not issued.');
    }
    await http()
      .post('/api/v1/auth/register')
      .set('Origin', ORIGIN)
      .set('Cookie', cookies[0].split(';')[0] ?? '')
      .set('X-CSRF-Token', csrf)
      .send({ email, password: INITIAL_PASSWORD })
      .expect(201);
  }

  async function waitForSettledDelivery(): Promise<void> {
    if (app === undefined) throw new Error('The Nest application was not initialized.');
    await app.close();
    app = undefined;
  }
});

function expectAccepted(response: SupertestResponse): void {
  expect(response.status).toBe(202);
  expect(response.body).toEqual({ data: { accepted: true } });
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['set-cookie']).toBeUndefined();
}

async function waitFor(condition: () => boolean, expected: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${expected}.`);
}

async function loopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('The loopback port did not resolve to a numeric value.');
    }
    return address.port;
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
