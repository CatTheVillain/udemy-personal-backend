import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { Writable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request, { Agent, Response } from 'supertest';

import { AppModule } from '../../../src/app.module';
import {
  IDENTITY_CLOCK,
  IdentityClock,
} from '../../../src/modules/identity/application/authentication/contracts/identity-clock.contracts';
import { PASSWORD_RESET_DELIVERY_PORT } from '../../../src/modules/identity/application/recovery/contracts/password-reset-delivery.contracts';
import { createIdentityDataSource } from '../../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { ApplicationOptions, configureApplication } from '../../../src/main';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresRun,
  startIsolatedPostgres,
} from '../../support/isolated-postgres-harness';

import { holdRecoveryWork, RecoveryDatabase } from './password-recovery.database';
import { RecoveryDeliveryProbe, ResetHandoff } from './password-recovery.delivery';

const ORIGIN = 'http://localhost:4200';
const DENIED_ORIGIN = 'http://invalid-origin.example.test';
const REQUEST_PATH = '/api/v1/auth/password-reset-requests';
const COMPLETE_PATH = '/api/v1/auth/password-resets';
const UNKNOWN_EMAIL = 'unknown-recovery@example.test';
const OLD_PASSWORD = 'synthetic recovery original password';
const NEW_PASSWORD = 'synthetic recovery replacement password';

describe('Identity password recovery', () => {
  let app: INestApplication | undefined;
  let run: IsolatedPostgresRun | undefined;
  let database: RecoveryDatabase;
  let delivery: RecoveryDeliveryProbe;
  let frozenTime: Date | undefined;
  let logOutput = '';
  const previousEnvironment = new Map<string, string | undefined>();

  beforeAll(async () => {
    const plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    run = await startIsolatedPostgres(plan);
    await run.migrate({ createDataSource: createIdentityDataSource });
    const environment = {
      NODE_ENV: 'test',
      CORS_ALLOWED_ORIGINS: ORIGIN,
      IDENTITY_THROTTLE_HMAC_SECRET: randomBytes(32).toString('base64url'),
      DATABASE_HOST: plan.environment.IDENTITY_TEST_POSTGRES_HOST,
      DATABASE_PORT: plan.environment.IDENTITY_TEST_POSTGRES_PORT,
      DATABASE_USERNAME: plan.environment.IDENTITY_TEST_DATABASE_USER,
      DATABASE_PASSWORD: plan.environment.IDENTITY_TEST_DATABASE_PASSWORD,
      DATABASE_NAME: plan.databaseName,
      DATABASE_SCHEMA: plan.schemaName,
    };
    for (const [key, value] of Object.entries(environment)) {
      previousEnvironment.set(key, process.env[key]);
      process.env[key] = value;
    }
    const source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    database = new RecoveryDatabase(source, plan.schemaName, plan.databaseName);
    await source.initialize();
    delivery = new RecoveryDeliveryProbe(database);
  });

  beforeEach(async () => {
    const clock: IdentityClock = { now: (): Date => frozenTime ?? new Date() };
    const composition = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(IDENTITY_CLOCK)
      .useValue(clock)
      .overrideProvider(PASSWORD_RESET_DELIVERY_PORT)
      .useValue(delivery)
      .compile();
    app = composition.createNestApplication({ logger: false });
    const logSink = new Writable({
      write(chunk: Buffer, _encoding, callback): void {
        logOutput += chunk.toString();
        callback();
      },
    });
    configureApplication(app, new ApplicationOptions(undefined, logSink));
    await app.init();
  });

  afterEach(async () => {
    try {
      await closeApplication();
    } finally {
      frozenTime = undefined;
      logOutput = '';
      delivery?.clear();
    }
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (database?.source.isInitialized) await database.source.destroy();
      } finally {
        for (const [key, value] of previousEnvironment) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        await run?.cleanup();
      }
    }
  });

  it('REC-AC-01 accepts an ordinary request with no Origin', async () => {
    await http().get('/api/v1/auth/csrf').expect(200);
    const response = await http().post(REQUEST_PATH).send({ email: UNKNOWN_EMAIL }).expect(202);
    expectAccepted(response);
  });

  it('REC-AC-01 accepts the configured Origin and rejects invalid request input or Origin', async () => {
    const allowed = await http()
      .post(REQUEST_PATH)
      .set('Origin', ORIGIN)
      .send({ email: UNKNOWN_EMAIL })
      .expect(202);
    expectAccepted(allowed);

    const forbidden = await http()
      .post(REQUEST_PATH)
      .set('Origin', DENIED_ORIGIN)
      .send({ email: UNKNOWN_EMAIL })
      .expect(403);
    expectProblem(forbidden, 403);

    const invalid = await http().post(REQUEST_PATH).send({ email: '   ' }).expect(400);
    expectProblem(invalid, 400);
    expect(invalid.body.code).toBe('REQUEST_INVALID');
  });

  it('REC-AC-02 uses existing validation and Origin errors and a dedicated invalid-token problem', async () => {
    const unknownToken = randomBytes(32).toString('base64url');
    const forbidden = await http()
      .post(COMPLETE_PATH)
      .set('Origin', DENIED_ORIGIN)
      .send({ token: unknownToken, newPassword: NEW_PASSWORD })
      .expect(403);
    expectProblem(forbidden, 403);

    for (const input of [
      { token: 'malformed', newPassword: NEW_PASSWORD },
      { token: unknownToken, newPassword: 'short' },
    ]) {
      const malformed = await http().post(COMPLETE_PATH).send(input).expect(400);
      expectProblem(malformed, 400);
      expect(malformed.body.code).toBe('REQUEST_INVALID');
    }

    const unknown = await complete(unknownToken);
    expectInvalidToken(unknown);
  });

  it('REC-AC-01/02 documents both public request bodies and their success and error responses', async () => {
    const document = await http().get('/api/v1/docs-json').expect(200);
    expect(document.body.paths).toMatchObject({
      [REQUEST_PATH]: {
        post: {
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PasswordResetRequestDto' },
              },
            },
          },
          responses: {
            202: {
              headers: { 'Cache-Control': expect.any(Object) },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PasswordResetAcceptedApiResponseDto' },
                },
              },
            },
            400: openApiProblem(),
            403: openApiProblem(),
          },
        },
      },
      [COMPLETE_PATH]: {
        post: {
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PasswordResetCompleteDto' },
              },
            },
          },
          responses: {
            204: { headers: { 'Cache-Control': expect.any(Object) } },
            400: openApiProblem(),
            403: openApiProblem(),
          },
        },
      },
    });
    const issue = document.body.paths[REQUEST_PATH].post;
    const reset = document.body.paths[COMPLETE_PATH].post;
    expect(issue.security ?? []).toEqual([]);
    expect(reset.security ?? []).toEqual([]);
    expect(reset.responses['204'].content).toBeUndefined();
    expect(document.body.components.schemas.PasswordResetRequestDto.required).toEqual(['email']);
    expect(document.body.components.schemas.PasswordResetCompleteDto.required).toEqual(
      expect.arrayContaining(['token', 'newPassword']),
    );
    expect(document.body.components.schemas).toMatchObject({
      PasswordResetAcceptedApiResponseDto: {
        properties: { data: { $ref: '#/components/schemas/PasswordResetAcceptedDto' } },
        required: ['data'],
      },
      PasswordResetAcceptedDto: {
        properties: { accepted: { type: 'boolean', example: true } },
        required: ['accepted'],
      },
    });
  });

  it('REC-AC-01/06 sends 202 before a held database issue and adapter acknowledgement', async () => {
    const account = await register();
    const holder = database.source.createQueryRunner();
    await holder.startTransaction();
    const delayed = delivery.holdNext();
    let response: Promise<Response> | undefined;
    try {
      await database.holdUser(holder, account.userId);
      const holderPid = await database.pid(holder);
      response = issue(account.email);
      void response.catch(() => undefined);

      // The database holder still prevents the worker from issuing a token.
      const [accepted] = await beforeDeadline(
        Promise.all([response, database.waitForContention(holderPid, 'identity_users', 1)]),
        'HTTP 202 while the issue is blocked',
      );
      expectAccepted(accepted);
      expect(await database.tokens(account.userId)).toHaveLength(0);
      expect(delivery.count()).toBe(0);
      await holder.commitTransaction();

      const handoff = await reachedDelivery(delayed.reached);
      expect((await takeHandoff()).tokenHash === handoff.tokenHash).toBe(true);
      expect(handoff.committedIntentState).toBe('pending');
      expect((await database.intent(handoff.input.intentId)).state).toBe('pending');

      delayed.release('acknowledged');
      await database.waitForIntentState(handoff.input.intentId, 'delivered');
      expectCompleted(await complete(handoff.input.rawToken));
      const unknown = await issue(UNKNOWN_EMAIL);
      expectAccepted(unknown);
      expect(accepted.body).toEqual(unknown.body);
    } finally {
      delayed.release('unknown');
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      if (response !== undefined) await Promise.allSettled([response]);
      await holder.release();
    }
  });

  it('REC-AC-01 bounds locally admitted recovery work and accepts fresh work after a slot settles', async () => {
    const slots = 8;
    const overflow = await register();
    const fresh = await register();
    const work = holdRecoveryWork(slots);
    try {
      for (let slot = 0; slot < slots; slot += 1) {
        const email = `recovery-slot-${randomBytes(8).toString('hex')}@example.test`;
        expectAccepted(await issue(email));
        await beforeDeadline(work.waitUntilEntered(slot), 'the admitted recovery work');
      }

      expectAccepted(await issue(overflow.email));
      expect(work.observed()).toBe(slots);

      work.release(0);
      await beforeDeadline(work.waitUntilSettled(0), 'the first recovery transaction to settle');
      await nextTurn();
      await issueHandoff(fresh);

      work.releaseAll();
      await closeApplication();
      expect(work.observed()).toBe(slots + 2);
      expect(await database.tokens(overflow.userId)).toHaveLength(0);
      expect(await database.tokens(fresh.userId)).toHaveLength(1);
      expect(delivery.count()).toBe(0);
    } finally {
      work.releaseAll();
      try {
        await closeApplication();
      } finally {
        work.restore();
      }
    }
  });

  it('REC-AC-01/06 gives known, unknown, throttled and failed handoffs the same accepted response', async () => {
    const account = await register();
    const known = await issue(account.email);
    const accepted = await takeHandoff();
    expect(accepted.input.userId).toBe(account.userId);
    await database.waitForIntentState(accepted.input.intentId, 'delivered');

    const adapterError = 'synthetic-recovery-adapter-error-check';
    delivery.failNext(adapterError);
    const unavailable = await issue(account.email.toUpperCase());
    const failed = await takeHandoff();
    await database.waitForIntentState(failed.input.intentId, 'unavailable');

    delivery.setNextOutcome('unknown');
    const unacknowledged = await issue(account.email);
    const uncertain = await takeHandoff();
    await database.waitForIntentState(uncertain.input.intentId, 'unknown');
    const issuedBeforeThrottle = await database.tokens(account.userId);
    expect(issuedBeforeThrottle).toHaveLength(3);

    const throttled = await issue(account.email);
    const unknown = await issue(UNKNOWN_EMAIL);
    const responses = [unknown, known, unavailable, unacknowledged, throttled];
    for (const result of responses) expectAccepted(result);
    // Drain background requests before checking durable absence for the throttled and unknown paths.
    await closeApplication();
    expect(await database.tokens(account.userId)).toEqual(issuedBeforeThrottle);
    expect(delivery.count()).toBe(0);

    for (const handoff of [accepted, failed, uncertain]) {
      expect(handoff.committedIntentState).toBe('pending');
      expectSecretFree(
        JSON.stringify(await database.intent(handoff.input.intentId)),
        handoff.input.rawToken,
      );
    }
    for (const result of responses) {
      const requestId = result.headers['x-request-id'];
      expect(typeof requestId).toBe('string');
      const completion = logOutput
        .split('\n')
        .find(
          (line) =>
            line.includes(`"requestId":"${requestId}"`) &&
            line.includes('"msg":"http_request_completed"'),
        );
      expect(completion).toContain('"res":{"statusCode":202}');
    }
    const publicOutput = logOutput + responses.map((result) => result.text).join('');
    for (const marker of [
      account.email,
      adapterError,
      accepted.input.rawToken,
      accepted.tokenHash,
      failed.input.rawToken,
      failed.tokenHash,
      uncertain.input.rawToken,
      uncertain.tokenHash,
    ]) {
      expectSecretFree(publicOutput, marker);
    }
  });

  it('REC-AC-02/03 verifies reissue, PostgreSQL expiry, hash-only persistence and one-use completion', async () => {
    const account = await register();
    const first = await issueHandoff(account);
    const firstRow = await database.tokenByHash(first.tokenHash);
    expect(Buffer.from(first.input.rawToken, 'base64url').length).toBe(32);
    expect(first.input.rawToken.length).toBe(43);
    expect(firstRow.token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(firstRow.expires_at.getTime() - firstRow.issued_at.getTime()).toBe(30 * 60 * 1000);
    expect(first.input.expiresAt.getTime()).toBe(firstRow.expires_at.getTime());
    expectSecretFree(JSON.stringify(firstRow), first.input.rawToken);
    await database.verifyTokenConstraints(firstRow);

    const second = await issueHandoff(account);
    expect(second.tokenHash === first.tokenHash).toBe(false);
    expect((await database.tokenByHash(first.tokenHash)).revoked_at).toEqual(expect.any(Date));
    expectInvalidToken(await complete(first.input.rawToken));
    const secondRow = await database.tokenByHash(second.tokenHash);
    const expired = await database.expireToken(secondRow.id);
    frozenTime = expired.issued_at;
    expect(frozenTime.getTime()).toBeLessThan(expired.expires_at.getTime());
    expectInvalidToken(await complete(second.input.rawToken));
    expect((await database.tokenByHash(second.tokenHash)).consumed_at).toBeNull();
    frozenTime = undefined;

    const valid = await issueHandoff(account);
    const succeeded = await complete(valid.input.rawToken, ORIGIN);
    expectCompleted(succeeded);
    expect((await database.tokenByHash(valid.tokenHash)).consumed_at).toEqual(expect.any(Date));
    const replayed = await complete(valid.input.rawToken);
    expectInvalidToken(replayed);
    for (const marker of [NEW_PASSWORD, valid.input.rawToken, valid.tokenHash]) {
      expectSecretFree(logOutput + succeeded.text + replayed.text, marker);
    }
    expect(delivery.count()).toBe(0);
  });

  it('REC-AC-04 rolls back all changes on a late database failure, then atomically revokes every active session', async () => {
    const account = await register();
    const anotherAccount = await register();
    const firstSession = await signIn(account.email, OLD_PASSWORD);
    const secondSession = await signIn(account.email, OLD_PASSWORD);
    const anotherSession = await signIn(anotherAccount.email, OLD_PASSWORD);
    const handoff = await issueHandoff(account);
    const beforeUser = await database.user(account.email);
    const beforeSessions = await database.sessions(account.userId);
    const beforeToken = await database.tokenByHash(handoff.tokenHash);
    expect(beforeSessions.filter(({ state }) => state === 'authenticated')).toHaveLength(2);

    const failed = await database.withSessionWriteFailure(() => complete(handoff.input.rawToken));
    expectProblem(failed, 500);
    expect(await database.user(account.email)).toEqual(beforeUser);
    expect(await database.sessions(account.userId)).toEqual(beforeSessions);
    expect(await database.tokenByHash(handoff.tokenHash)).toEqual(beforeToken);

    expectCompleted(await complete(handoff.input.rawToken));
    expect((await database.user(account.email)).passwordHash === beforeUser.passwordHash).toBe(
      false,
    );
    expect((await database.tokenByHash(handoff.tokenHash)).consumed_at).toEqual(expect.any(Date));
    const afterSessions = await database.sessions(account.userId);
    expect(afterSessions.map(({ id }) => id)).toEqual(beforeSessions.map(({ id }) => id));
    expect(afterSessions).toEqual([
      expect.objectContaining({ state: 'revoked', revokedAt: expect.any(Date) }),
      expect.objectContaining({ state: 'revoked', revokedAt: expect.any(Date) }),
    ]);
    await http().get('/api/v1/auth/me').set('Cookie', firstSession).expect(401);
    await http().get('/api/v1/auth/me').set('Cookie', secondSession).expect(401);
    await http().get('/api/v1/auth/me').set('Cookie', anotherSession).expect(200);
    const stalePassword = await loginRequest(account.email, OLD_PASSWORD);
    expectProblem(stalePassword, 401);
    expect(stalePassword.body.code).toBe('credentials_invalid');
    await signIn(account.email, NEW_PASSWORD);
  });

  it('REC-AC-05 observes two independent PostgreSQL writers in a neutral lock control', async () => {
    await database.verifyContentionControl();
  });

  it('REC-AC-05 serializes two ordinary completions at the same user and consumes once', async () => {
    const account = await register();
    await signIn(account.email, OLD_PASSWORD);
    await signIn(account.email, OLD_PASSWORD);
    const handoff = await issueHandoff(account);
    const before = await database.sessions(account.userId);
    expect(before.filter(({ state }) => state === 'authenticated')).toHaveLength(2);

    const holder = database.source.createQueryRunner();
    const completions: Promise<Response>[] = [];
    await holder.startTransaction();
    try {
      await database.holdUser(holder, account.userId);
      completions.push(complete(handoff.input.rawToken), complete(handoff.input.rawToken));
      for (const pending of completions) void pending.catch(() => undefined);
      await database.waitForContention(await database.pid(holder), 'identity_users', 2);
      await holder.commitTransaction();

      const outcomes = (await Promise.all(completions)).sort((a, b) => a.status - b.status);
      const [success, refusal] = outcomes;
      if (success === undefined || refusal === undefined) {
        throw new Error('Both public reset outcomes are required.');
      }
      expectCompleted(success);
      expectInvalidToken(refusal);
    } finally {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      await Promise.allSettled(completions);
      await holder.release();
    }

    const tokens = await database.tokens(account.userId);
    expect(tokens).toEqual([
      expect.objectContaining({ token_hash: handoff.tokenHash, consumed_at: expect.any(Date) }),
    ]);
    const after = await database.sessions(account.userId);
    expect(after.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
    expect(after.every(({ state, revokedAt }) => state === 'revoked' && revokedAt !== null)).toBe(
      true,
    );
  });

  it('REC-AC-05 checks the committed password when old-password login waits behind reset', async () => {
    const account = await register();
    await signIn(account.email, OLD_PASSWORD);
    const handoff = await issueHandoff(account);
    const before = await database.sessions(account.userId);
    expect(before).toHaveLength(1);
    const preLogin = await preAuth();

    const holder = database.source.createQueryRunner();
    const requests: Promise<Response>[] = [];
    await holder.startTransaction();
    try {
      await database.holdUser(holder, account.userId);
      const holderPid = await database.pid(holder);
      const reset = complete(handoff.input.rawToken);
      requests.push(reset);
      void reset.catch(() => undefined);
      const [waitingReset] = await database.waitForContention(holderPid, 'identity_users', 1);
      if (waitingReset === undefined) throw new Error('The reset did not reach the user lock.');

      const racingLogin = loginRequest(account.email, OLD_PASSWORD, preLogin);
      requests.push(racingLogin);
      void racingLogin.catch(() => undefined);
      const queued = await database.waitForContention(waitingReset.pid, 'identity_users', 2);
      expect(queued.find(({ pid }) => pid !== waitingReset.pid)?.blockers).toContain(
        waitingReset.pid,
      );
      await holder.commitTransaction();

      expectCompleted(await reset);
      const refused = await racingLogin;
      expectProblem(refused, 401);
      expect(refused.body.code).toBe('credentials_invalid');
      expect(refused.headers['set-cookie']).toBeUndefined();
    } finally {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      await Promise.allSettled(requests);
      await holder.release();
    }

    const after = await database.sessions(account.userId);
    expect(after).toEqual([
      expect.objectContaining({ id: before[0]?.id, state: 'revoked', revokedAt: expect.any(Date) }),
    ]);
    expect((await database.tokenByHash(handoff.tokenHash)).consumed_at).toEqual(expect.any(Date));
    await signIn(account.email, NEW_PASSWORD);
    expect(
      (await database.sessions(account.userId)).filter(({ state }) => state === 'authenticated'),
    ).toHaveLength(1);
  });

  it('REC-AC-06 supersedes a delayed acknowledgement after ordinary reissue', async () => {
    const account = await register();
    const delayed = delivery.holdNext();
    const firstRequest = issue(account.email);
    try {
      const first = await reachedDelivery(delayed.reached);
      expect((await database.intent(first.input.intentId)).state).toBe('pending');
      expect(first.committedIntentState).toBe('pending');
      expect((await takeHandoff()).tokenHash === first.tokenHash).toBe(true);
      const fresh = await issueHandoff(account);

      delayed.release('acknowledged');
      expectAccepted(await firstRequest);
      expectInvalidToken(await complete(first.input.rawToken));
      expectCompleted(await complete(fresh.input.rawToken));
      await closeApplication();
      expect((await database.intent(first.input.intentId)).state).toBe('superseded');
      expect((await database.intent(fresh.input.intentId)).state).toBe('delivered');
      expect(delivery.count()).toBe(0);
    } finally {
      delayed.release('unknown');
      await Promise.allSettled([firstRequest]);
    }
  });

  it('REC-AC-06 supersedes an unknown intent after ordinary reissue and ignores a late acknowledgement', async () => {
    const account = await register();
    const delayed = delivery.holdNext();
    const pending = issue(account.email);
    try {
      const first = await reachedDelivery(delayed.reached);
      expect((await takeHandoff()).tokenHash === first.tokenHash).toBe(true);
      expectAccepted(await pending);
      await database.waitForIntentState(first.input.intentId, 'unknown');
      expect((await database.intent(first.input.intentId)).state).toBe('unknown');

      const fresh = await issueHandoff(account);
      const superseded = await database.intent(first.input.intentId);
      expect(superseded.state).toBe('superseded');
      expect((await database.tokenByHash(first.tokenHash)).revoked_at).toEqual(expect.any(Date));

      delayed.release('acknowledged');
      expectInvalidToken(await complete(first.input.rawToken));
      expectCompleted(await complete(fresh.input.rawToken));
      await closeApplication();
      expect(await database.intent(first.input.intentId)).toEqual(superseded);
      expect((await database.intent(fresh.input.intentId)).state).toBe('delivered');
      expect(delivery.count()).toBe(0);
    } finally {
      delayed.release('unknown');
      await Promise.allSettled([pending]);
    }
  });

  function http(): Agent {
    if (app === undefined) throw new Error('The Nest application did not start.');
    return request(app.getHttpServer());
  }

  async function closeApplication(): Promise<void> {
    await app?.close();
    app = undefined;
  }

  async function complete(token: string, origin?: string): Promise<Response> {
    const pending = http().post(COMPLETE_PATH).send({ token, newPassword: NEW_PASSWORD });
    if (origin !== undefined) pending.set('Origin', origin);
    return pending;
  }

  async function issue(email: string): Promise<Response> {
    return http().post(REQUEST_PATH).set('Origin', ORIGIN).send({ email });
  }

  async function issueHandoff(account: RecoveryAccount): Promise<ResetHandoff> {
    expectAccepted(await issue(account.email));
    const handoff = await takeHandoff();
    expect(handoff.input.userId).toBe(account.userId);
    await database.waitForIntentState(handoff.input.intentId, 'delivered');
    return handoff;
  }

  async function takeHandoff(): Promise<ResetHandoff> {
    return reachedDelivery(delivery.take());
  }

  async function register(): Promise<RecoveryAccount> {
    const email = `recovery-${randomBytes(8).toString('hex')}@example.test`;
    const proof = await preAuth();
    await http()
      .post('/api/v1/auth/register')
      .set('Origin', ORIGIN)
      .set('Cookie', proof.cookie)
      .set('X-CSRF-Token', proof.csrf)
      .send({ email, password: OLD_PASSWORD })
      .expect(201);
    return { email, userId: (await database.user(email)).id };
  }

  async function preAuth(): Promise<PreAuthReceipt> {
    const response = await http().get('/api/v1/auth/csrf').expect(200);
    const csrf: unknown = response.body.data?.csrfToken;
    if (typeof csrf !== 'string') throw new Error('Expected a CSRF bootstrap proof.');
    return { cookie: sessionCookie(response), csrf };
  }

  async function loginRequest(
    email: string,
    password: string,
    suppliedProof?: PreAuthReceipt,
  ): Promise<Response> {
    const proof = suppliedProof ?? (await preAuth());
    return http()
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .set('Cookie', proof.cookie)
      .set('X-CSRF-Token', proof.csrf)
      .send({ email, password });
  }

  async function signIn(email: string, password: string): Promise<string> {
    const response = await loginRequest(email, password);
    expect(response.status).toBe(200);
    return sessionCookie(response);
  }
});

interface RecoveryAccount {
  readonly email: string;
  readonly userId: string;
}

interface PreAuthReceipt {
  readonly cookie: string;
  readonly csrf: string;
}

function sessionCookie(response: Response): string {
  const cookies: unknown = response.headers['set-cookie'];
  if (!Array.isArray(cookies) || typeof cookies[0] !== 'string') {
    throw new Error('Expected the ordinary Identity session cookie.');
  }
  const cookie = cookies[0].split(';')[0];
  if (cookie === undefined) throw new Error('Expected a session cookie value.');
  return cookie;
}

async function reachedDelivery(delivery: Promise<ResetHandoff>): Promise<ResetHandoff> {
  return beforeDeadline(delivery, 'the post-commit delivery adapter');
}

async function beforeDeadline<T>(operation: Promise<T>, expected: string): Promise<T> {
  let deadline: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => reject(new Error(`Timed out waiting for ${expected}.`)), 5000);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

function expectSecretFree(output: string, syntheticSecret: string): void {
  expect(output.includes(syntheticSecret)).toBe(false);
}

function expectCompleted(response: Response): void {
  expect(response.status).toBe(204);
  expect(response.text).toBe('');
  expect(response.headers['cache-control']).toBe('no-store');
  expectPrivateHeaders(response);
}

function expectAccepted(response: Response): void {
  expect(response.status).toBe(202);
  expect(response.body).toEqual({ data: { accepted: true } });
  expect(response.headers['cache-control']).toBe('no-store');
  expectPrivateHeaders(response);
}

function expectInvalidToken(response: Response): void {
  expectProblem(response, 400);
  expect(response.body.code).toBe('password_reset_token_invalid');
  expect(response.headers['cache-control']).toBe('no-store');
  expectPrivateHeaders(response);
}

function expectProblem(response: Response, status: number): void {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json\b/);
  expect(response.body).toMatchObject({
    type: expect.any(String),
    title: expect.any(String),
    status,
    code: expect.any(String),
    requestId: expect.any(String),
  });
}

function expectPrivateHeaders(response: Response): void {
  for (const header of ['cookie', 'set-cookie', 'retry-after']) {
    expect(response.headers[header]).toBeUndefined();
  }
}

interface OpenApiProblem {
  readonly content: Readonly<Record<string, unknown>>;
}

function openApiProblem(): OpenApiProblem {
  return {
    content: {
      'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetailsDto' } },
    },
  };
}

function loopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('No loopback port.')));
        return;
      }
      server.close((error) => (error === undefined ? resolve(address.port) : reject(error)));
    });
  });
}
