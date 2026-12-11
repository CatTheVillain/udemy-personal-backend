import { randomUUID } from 'node:crypto';

import { DataSource, EntityManager } from 'typeorm';

import type { Nullable, Optional } from '#shared/types/absence.types';

import type {
  MediaAdmitFileCommand,
  MediaAuthorScope,
  MediaAuthorSource,
  MediaIngestFailure,
  MediaIngestResult,
  MediaValidatedFile,
} from '../../application/contracts/media-ingest.contracts';
import type {
  MediaAuthorizedEffect,
  MediaCompletionProof,
  MediaFileAdmission,
  MediaIngestDeadline,
  MediaIngestPersistencePort,
  MediaPreparedUpload,
} from '../../application/interfaces/media-ingest-persistence.port';
import type { MediaStorageReceipt } from '../../application/interfaces/media-storage.port';
import type {
  MediaEffectAction,
  MediaFileOperationEntity,
} from './entities/media-file-operation.entity';
import { TypeOrmMediaFileOperationRepository } from './repositories/typeorm-media-file-operation.repository';
import { TypeOrmMediaOwnerIngestLeaseRepository } from './repositories/typeorm-media-owner-ingest-lease.repository';

const ADMISSION_LIMIT = 6;
const PUT_LIMIT = 3;
const HEAD_LIMIT = 6;
const OPERATION_WINDOW_MS = 86_400_000;
const LOCK_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 15_000;
const RELEASE_TIMEOUT_MS = 5_000;
const RELEASE_RECOVERY_TIMEOUT_MS = 10_000;

const TRANSACTION_TIMEOUTS = `SELECT set_config('lock_timeout', $1, true),
  set_config('statement_timeout', $2, true),
  (CASE WHEN current_setting('transaction_timeout', true) IS NOT NULL
    THEN set_config('transaction_timeout', $3, true)
  END) IS NOT NULL AS "transactionTimeoutApplied"`;

interface TransactionTimeoutRow {
  readonly transactionTimeoutApplied: boolean;
}

type MediaAuthorDraftLock = (
  manager: EntityManager,
  scope: MediaAuthorScope,
) => Promise<Nullable<MediaIngestFailure>>;

interface LockedAdmission {
  readonly operation: MediaFileOperationEntity;
  readonly operations: TypeOrmMediaFileOperationRepository;
  readonly now: Date;
}

interface CurrentEffect extends LockedAdmission {
  readonly receipt: MediaStorageReceipt;
}

type TransactionWork<Result> = (manager: EntityManager) => Promise<Result>;
type AdmissionWork<Result> = (locked: LockedAdmission) => Promise<MediaIngestResult<Result>>;
type EffectWork<Result> = (current: CurrentEffect) => Promise<MediaIngestResult<Result>>;

function ok<Value>(value: Value): MediaIngestResult<Value> {
  return { kind: 'ok', value };
}

function refused(reason: MediaIngestFailure): MediaIngestResult<never> {
  return { kind: 'refused', reason };
}

function remainingTime(deadline: MediaIngestDeadline): number {
  const milliseconds = deadline.remainingMs();
  if (deadline.signal.aborted || !Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
    throw new Error('Media ingest deadline elapsed.');
  }
  return milliseconds;
}

function releaseDeadline(startedAt: number, timeoutMs: number): MediaIngestDeadline {
  const expiresAt = startedAt + timeoutMs;
  return {
    signal: AbortSignal.timeout(timeoutMs),
    remainingMs: () => Math.max(0, Math.floor(expiresAt - performance.now())),
  };
}

function operationRemainingMs(operation: MediaFileOperationEntity, now: Date): number {
  return operation.createdAt.getTime() + OPERATION_WINDOW_MS - now.getTime();
}

function readReceipt(operation: MediaFileOperationEntity): Nullable<MediaStorageReceipt> {
  if (
    operation.putCount === 0 ||
    operation.receiptAcceptedAt === null ||
    operation.receiptKind !== operation.contentKind ||
    operation.receiptByteLength !== operation.expectedByteLength ||
    operation.receiptSha256 !== operation.expectedSha256 ||
    operation.receiptMarker !== operation.storageMarker
  ) {
    return null;
  }
  return {
    key: `protected/${operation.objectKeySuffix}`,
    marker: operation.receiptMarker,
    byteLength: operation.receiptByteLength,
    sha256: operation.receiptSha256,
  };
}

/** All provider authorization and publication pass through same-manager draft and operation locks. */
export class TypeOrmMediaIngestPersistence implements MediaIngestPersistencePort {
  public constructor(
    private readonly dataSource: DataSource,
    private readonly lockAuthorDraft: MediaAuthorDraftLock,
  ) {}

  public async list(
    scope: MediaAuthorScope,
  ): Promise<MediaIngestResult<readonly MediaAuthorSource[]>> {
    return this.dataSource.transaction(async (manager) => {
      const reason = await this.lockAuthorDraft(manager, scope);
      if (reason !== null) return refused(reason);
      const sources = await new TypeOrmMediaFileOperationRepository(manager).listSources(scope);
      return sources === null ? refused('UNAVAILABLE') : ok(sources);
    });
  }

  public async admit(
    command: MediaAdmitFileCommand,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<MediaFileAdmission>> {
    const admit = async (
      manager: EntityManager,
    ): Promise<MediaIngestResult<MediaFileAdmission>> => {
      const reason = await this.lockAuthorDraft(manager, command);
      remainingTime(deadline);
      if (reason !== null) return refused(reason);
      const operations = new TypeOrmMediaFileOperationRepository(manager);
      const operation = await operations.lockExact(command);
      remainingTime(deadline);
      if (operation === null) return refused('NOT_FOUND');
      if (command.contentKind !== operation.contentKind) return refused('UNSUPPORTED_MEDIA');
      if (command.byteLength !== operation.expectedByteLength) return refused('INVALID_INPUT');
      if (operation.state === 'FAILED') return refused('DRAFT_CONFLICT');

      const leases = new TypeOrmMediaOwnerIngestLeaseRepository(manager);
      const previous = await leases.lock(command.actorId);
      remainingTime(deadline);
      const now = await leases.databaseNow();
      remainingTime(deadline);
      if (previous !== null && previous.expiresAt > now) return refused('BUSY');
      const operationWorkRemaining = operationRemainingMs(operation, now);
      if (operationWorkRemaining <= 0 || operation.admissionCount >= ADMISSION_LIMIT) {
        return refused('UNAVAILABLE');
      }

      const admissionToken = randomUUID();
      const workEndsAt = await leases.reserve(command.actorId, operation.id, admissionToken, now);
      remainingTime(deadline);
      operation.admissionCount += 1;
      await operations.save(operation);
      if (operationRemainingMs(operation, await leases.databaseNow()) <= 0) {
        throw new Error('Media operation expired before admission commit.');
      }
      return ok({
        command,
        admissionToken,
        expectedSha256: operation.expectedSha256,
        state: operation.state,
        validForMs: Math.min(operationWorkRemaining, workEndsAt.getTime() - now.getTime()),
      });
    };
    return this.beforeDeadline(deadline, admit, (discarded) =>
      discarded.kind === 'ok' ? this.release(discarded.value) : undefined,
    );
  }

  public async prepare(
    admission: MediaFileAdmission,
    file: MediaValidatedFile,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<MediaPreparedUpload>> {
    return this.withAdmission<MediaPreparedUpload>(
      admission,
      deadline,
      async ({ operation, operations, now }) => {
        if (
          file.kind !== operation.contentKind ||
          file.byteLength !== operation.expectedByteLength ||
          file.sha256 !== operation.expectedSha256
        ) {
          return refused('INVALID_INPUT');
        }
        if (operation.state === 'READY') {
          return readReceipt(operation) === null
            ? refused('UNAVAILABLE')
            : ok({ kind: 'already_ready' });
        }
        if (
          operation.effectAdmissionToken === admission.admissionToken ||
          operation.headCount >= HEAD_LIMIT
        ) {
          return refused('UNAVAILABLE');
        }

        if (operation.putCount > 0) {
          const receipt = readReceipt(operation);
          if (receipt === null) return refused('UNAVAILABLE');
          const effect = await this.authorize(
            admission,
            operation,
            operations,
            'HEAD',
            receipt,
            randomUUID(),
          );
          return ok({ kind: 'effect', effect });
        }

        // The first conditional PUT can only act on an immutable receipt in the committed row.
        operation.receiptKind = file.kind;
        operation.receiptByteLength = file.byteLength;
        operation.receiptSha256 = file.sha256;
        operation.receiptMarker = operation.storageMarker;
        operation.receiptAcceptedAt = now;
        const receipt: MediaStorageReceipt = {
          key: `protected/${operation.objectKeySuffix}`,
          marker: operation.storageMarker,
          byteLength: file.byteLength,
          sha256: file.sha256,
        };
        const effect = await this.authorize(
          admission,
          operation,
          operations,
          'PUT',
          receipt,
          randomUUID(),
        );
        return ok({ kind: 'effect', effect });
      },
    );
  }

  public async authorizeHead(
    afterPut: MediaAuthorizedEffect,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<MediaAuthorizedEffect>> {
    return this.withEffect(
      afterPut,
      'PUT',
      deadline,
      async ({ operation, operations, receipt }) => {
        if (operation.headCount >= HEAD_LIMIT) return refused('UNAVAILABLE');
        return ok(
          await this.authorize(
            afterPut.admission,
            operation,
            operations,
            'HEAD',
            receipt,
            afterPut.fence,
          ),
        );
      },
    );
  }

  public async authorizePut(
    afterAbsent: MediaAuthorizedEffect,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<MediaAuthorizedEffect>> {
    return this.withEffect(
      afterAbsent,
      'HEAD',
      deadline,
      async ({ operation, operations, receipt }) => {
        if (
          operation.getAuthorized ||
          operation.putCount >= PUT_LIMIT ||
          operation.headCount >= HEAD_LIMIT
        ) {
          return refused('UNAVAILABLE');
        }
        // A previous conditional request can still win after 404. Both use the original key and marker.
        return ok(
          await this.authorize(
            afterAbsent.admission,
            operation,
            operations,
            'PUT',
            receipt,
            randomUUID(),
          ),
        );
      },
    );
  }

  public async authorizeGet(
    afterMatchingHead: MediaAuthorizedEffect,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<void>> {
    return this.withEffect(
      afterMatchingHead,
      'HEAD',
      deadline,
      async ({ operation, operations }) => {
        if (operation.getAuthorized) return refused('UNAVAILABLE');
        operation.getAuthorized = true;
        await operations.save(operation);
        return ok(undefined);
      },
    );
  }

  public async complete(
    effect: MediaAuthorizedEffect,
    proof: MediaCompletionProof,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<void>> {
    return this.withEffect(effect, 'HEAD', deadline, async ({ operation, operations, now }) => {
      if (proof === 'VERIFIED' && !operation.getAuthorized) return refused('UNAVAILABLE');
      operation.state = proof === 'VERIFIED' ? 'READY' : 'FAILED';
      operation.verifiedAt = proof === 'VERIFIED' ? now : null;
      await operations.save(operation);
      return ok(undefined);
    });
  }

  public async release(admission: MediaFileAdmission): Promise<void> {
    const startedAt = performance.now();
    await this.beforeDeadline(
      releaseDeadline(startedAt, RELEASE_TIMEOUT_MS),
      async (manager) => {
        const leases = new TypeOrmMediaOwnerIngestLeaseRepository(manager);
        await leases.release(admission.command.actorId, admission.admissionToken);
      },
      undefined,
      releaseDeadline(startedAt, RELEASE_RECOVERY_TIMEOUT_MS),
    );
  }

  private async beforeDeadline<Result>(
    deadline: MediaIngestDeadline,
    work: TransactionWork<Result>,
    onDiscardedCommit?: (result: Result) => void | Promise<void>,
    lateCheckoutDeadline?: MediaIngestDeadline,
  ): Promise<Result> {
    remainingTime(deadline);
    let abort: VoidFunction = () => undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new Error('Media ingest deadline elapsed.'));
      deadline.signal.addEventListener('abort', abort, { once: true });
    });
    let discardCommit: Optional<() => void | Promise<void>>;
    const transaction = this.runTransaction(
      deadline,
      work,
      (result) => {
        if (onDiscardedCommit !== undefined) discardCommit = () => onDiscardedCommit(result);
      },
      lateCheckoutDeadline,
    );
    try {
      return await Promise.race([transaction, cancelled]);
    } catch (error) {
      if (onDiscardedCommit !== undefined) {
        // Let COMMIT and runner cleanup settle before attempting to remove the exact lease.
        void transaction
          .catch(() => undefined)
          .then(() => discardCommit?.())
          .catch(() => undefined);
      }
      throw error;
    } finally {
      deadline.signal.removeEventListener('abort', abort);
    }
  }

  private async runTransaction<Result>(
    deadline: MediaIngestDeadline,
    work: TransactionWork<Result>,
    beforeCommit: (result: Result) => void,
    lateCheckoutDeadline?: MediaIngestDeadline,
  ): Promise<Result> {
    const runner = this.dataSource.createQueryRunner();
    try {
      await runner.connect();
      let transactionDeadline = deadline;
      // Only release can use the original pool checkout after its caller-facing timeout.
      if (
        lateCheckoutDeadline !== undefined &&
        (deadline.signal.aborted || deadline.remainingMs() <= 0)
      ) {
        transactionDeadline = lateCheckoutDeadline;
      }
      remainingTime(transactionDeadline);
      await runner.startTransaction();
      const remaining = remainingTime(transactionDeadline);
      const rows: TransactionTimeoutRow[] = await runner.query(TRANSACTION_TIMEOUTS, [
        String(Math.min(remaining, LOCK_TIMEOUT_MS)),
        String(Math.min(remaining, STATEMENT_TIMEOUT_MS)),
        String(remaining),
      ]);
      if (rows[0]?.transactionTimeoutApplied !== true) {
        throw new Error('Media ingest requires a database transaction timeout.');
      }
      remainingTime(transactionDeadline);
      const result = await work(runner.manager);
      remainingTime(transactionDeadline);
      beforeCommit(result);
      await runner.commitTransaction();
      return result;
    } finally {
      try {
        if (runner.isTransactionActive) await runner.rollbackTransaction();
      } finally {
        await runner.release();
      }
    }
  }

  private async withAdmission<Result>(
    admission: MediaFileAdmission,
    deadline: MediaIngestDeadline,
    work: AdmissionWork<Result>,
  ): Promise<MediaIngestResult<Result>> {
    const { command, admissionToken, expectedSha256 } = admission;
    return this.beforeDeadline(deadline, async (manager) => {
      const reason = await this.lockAuthorDraft(manager, command);
      remainingTime(deadline);
      if (reason !== null) return refused(reason);
      const operations = new TypeOrmMediaFileOperationRepository(manager);
      const operation = await operations.lockExact(command);
      remainingTime(deadline);
      if (operation === null) return refused('NOT_FOUND');
      if (
        operation.state === 'FAILED' ||
        command.contentKind !== operation.contentKind ||
        command.byteLength !== operation.expectedByteLength ||
        expectedSha256 !== operation.expectedSha256
      ) {
        return refused('DRAFT_CONFLICT');
      }

      const leases = new TypeOrmMediaOwnerIngestLeaseRepository(manager);
      const lease = await leases.lock(command.actorId);
      remainingTime(deadline);
      const now = await leases.databaseNow();
      remainingTime(deadline);
      if (
        lease === null ||
        lease.operationId !== operation.id ||
        lease.admissionToken !== admissionToken ||
        lease.workEndsAt <= now ||
        operationRemainingMs(operation, now) <= 0
      ) {
        return refused('UNAVAILABLE');
      }
      const result = await work({ operation, operations, now });
      if (result.kind === 'ok') {
        const beforeCommit = await leases.databaseNow();
        if (
          lease.workEndsAt <= beforeCommit ||
          operationRemainingMs(operation, beforeCommit) <= 0
        ) {
          throw new Error('Media operation expired before commit.');
        }
      }
      return result;
    });
  }

  private withEffect<Result>(
    effect: MediaAuthorizedEffect,
    action: MediaEffectAction,
    deadline: MediaIngestDeadline,
    work: EffectWork<Result>,
  ): Promise<MediaIngestResult<Result>> {
    return this.withAdmission(effect.admission, deadline, async (locked) => {
      const { operation } = locked;
      const receipt = readReceipt(operation);
      if (
        operation.state !== 'PENDING' ||
        operation.fence !== effect.fence ||
        operation.effectAdmissionToken !== effect.admission.admissionToken ||
        operation.effectToken !== effect.authorizationToken ||
        operation.effectAction !== action ||
        effect.action !== action ||
        receipt === null ||
        receipt.key !== effect.receipt.key ||
        receipt.marker !== effect.receipt.marker ||
        receipt.byteLength !== effect.receipt.byteLength ||
        receipt.sha256 !== effect.receipt.sha256
      ) {
        return refused('UNAVAILABLE');
      }
      return work({ ...locked, receipt });
    });
  }

  private async authorize(
    admission: MediaFileAdmission,
    operation: MediaFileOperationEntity,
    operations: TypeOrmMediaFileOperationRepository,
    action: MediaEffectAction,
    receipt: MediaStorageReceipt,
    fence: string,
  ): Promise<MediaAuthorizedEffect> {
    if (action === 'PUT') operation.putCount += 1;
    else operation.headCount += 1;
    operation.fence = fence;
    operation.effectAdmissionToken = admission.admissionToken;
    operation.effectToken = randomUUID();
    operation.effectAction = action;
    operation.getAuthorized = false;
    await operations.save(operation);
    return { admission, fence, authorizationToken: operation.effectToken, action, receipt };
  }
}
