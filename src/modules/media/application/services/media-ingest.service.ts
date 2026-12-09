import type { Readable } from 'node:stream';

import { Inject, Injectable } from '@nestjs/common';

import type {
  MediaAdmitFileCommand,
  MediaAuthorScope,
  MediaAuthorSource,
  MediaIngestResult,
  MediaReadyFile,
  MediaValidatedFile,
} from '../contracts/media-ingest.contracts';
import {
  MEDIA_INGEST_PERSISTENCE_PORT,
  type MediaAuthorizedEffect,
  type MediaFileAdmission,
  type MediaIngestDeadline,
  type MediaIngestPersistencePort,
} from '../interfaces/media-ingest-persistence.port';
import {
  MEDIA_SOURCE_INGRESS_PORT,
  type MediaSourceIngressPort,
  type MediaSpoolReservation,
} from '../interfaces/media-source-ingress.port';
import { MEDIA_STORAGE_PORT, type MediaStoragePort } from '../interfaces/media-storage.port';
import type { Nullable, Optional } from '#shared/types/absence.types';

const INGRESS_TIMEOUT_MS = 180_000;
const STORAGE_REQUEST_TIMEOUT_MS = 20_000;
const FOREGROUND_TIMEOUT_MS = 270_000;
const UNAVAILABLE = { kind: 'refused', reason: 'UNAVAILABLE' } as const;

@Injectable()
export class MediaIngestService {
  public constructor(
    @Inject(MEDIA_INGEST_PERSISTENCE_PORT) private readonly persistence: MediaIngestPersistencePort,
    @Inject(MEDIA_SOURCE_INGRESS_PORT) private readonly ingress: MediaSourceIngressPort,
    @Inject(MEDIA_STORAGE_PORT) private readonly storage: Nullable<MediaStoragePort>,
  ) {}

  public async list(
    scope: MediaAuthorScope,
  ): Promise<MediaIngestResult<readonly MediaAuthorSource[]>> {
    try {
      return await this.persistence.list(scope);
    } catch {
      return UNAVAILABLE;
    }
  }

  public async upload(
    command: MediaAdmitFileCommand,
    body: Readable,
    disconnected: AbortSignal,
  ): Promise<MediaIngestResult<MediaReadyFile>> {
    const startedAt = performance.now();
    const requestDeadline = new UploadDeadline(disconnected, startedAt + FOREGROUND_TIMEOUT_MS);
    const ingressTime = requestDeadline.limit(startedAt + INGRESS_TIMEOUT_MS);
    const ready: MediaReadyFile = {
      stableLessonId: command.stableLessonId,
      kind: command.contentKind,
      state: 'READY',
    };

    try {
      const admissionStarted = performance.now();
      const admitted = await ingressTime.run(
        () => this.persistence.admit(command, ingressTime),
        (late) => {
          if (late.kind === 'ok') void this.releaseAdmission(late.value);
        },
      );
      if (admitted.kind === 'refused') return admitted;
      // Start the DB validity interval before its round trip to include lock waits and commit.
      const validFor = admitted.value.validForMs;
      const foreground = requestDeadline.limit(
        admissionStarted + (Number.isSafeInteger(validFor) ? Math.max(0, validFor) : 0),
      );
      const ingressDeadline = foreground.limit(startedAt + INGRESS_TIMEOUT_MS);
      try {
        if (admitted.value.state !== 'READY' && this.storage === null) return UNAVAILABLE;
        const reservation = await ingressDeadline.run(
          () => this.ingress.reserve(command.contentKind, command.byteLength),
          (late) => void late?.release().catch(() => undefined),
        );
        if (reservation === null) return UNAVAILABLE;
        let validation: Optional<Promise<MediaIngestResult<MediaValidatedFile>>>;
        try {
          const validated = await ingressDeadline.run(() => {
            validation = reservation.validate(
              body,
              {
                kind: command.contentKind,
                byteLength: command.byteLength,
                sha256: admitted.value.expectedSha256,
              },
              ingressDeadline.signal,
            );
            return validation;
          });
          if (validated.kind === 'refused') return validated;
          const prepared = await ingressDeadline.run(() =>
            this.persistence.prepare(admitted.value, validated.value, ingressDeadline),
          );
          if (prepared.kind === 'refused') return prepared;
          if (prepared.value.kind === 'effect') {
            if (this.storage === null) return UNAVAILABLE;
            const completion = await this.runEffects(
              prepared.value.effect,
              reservation,
              this.storage,
              foreground,
            );
            if (completion.kind === 'refused') return completion;
          }
          return { kind: 'ok', value: ready };
        } finally {
          // A late validation may still own a file opening. Let it settle before unlinking.
          const cleanup = Promise.resolve(validation)
            .catch(() => undefined)
            .then(() => reservation.release())
            .catch(() => undefined);
          await foreground.run(() => cleanup).catch(() => undefined);
        }
      } finally {
        // Start cleanup even when foreground work has already been cancelled.
        const cleanup = this.releaseAdmission(admitted.value);
        await foreground.run(() => cleanup).catch(() => undefined);
      }
    } catch {
      return UNAVAILABLE;
    }
  }

  private async releaseAdmission(admission: MediaFileAdmission): Promise<void> {
    try {
      await this.persistence.release(admission);
    } catch {
      // If cleanup fails, the durable lease still expires.
    }
  }

  private async runEffects(
    initial: MediaAuthorizedEffect,
    reservation: MediaSpoolReservation,
    storage: MediaStoragePort,
    foreground: UploadDeadline,
  ): Promise<MediaIngestResult<void>> {
    if (initial.action === 'HEAD') {
      const observation = await this.observe(initial, storage, foreground);
      if (observation !== 'ABSENT') return observation;
      const resend = await foreground.run(() => this.persistence.authorizePut(initial, foreground));
      if (resend.kind === 'refused') return resend;
      return this.putThenObserve(resend.value, reservation, storage, foreground);
    }
    return this.putThenObserve(initial, reservation, storage, foreground);
  }

  private async putThenObserve(
    effect: MediaAuthorizedEffect,
    reservation: MediaSpoolReservation,
    storage: MediaStoragePort,
    foreground: UploadDeadline,
  ): Promise<MediaIngestResult<void>> {
    const putDeadline = foreground.limit(performance.now() + STORAGE_REQUEST_TIMEOUT_MS);
    let body: Optional<Readable>;
    try {
      await putDeadline
        .run(() => {
          body = reservation.openReadStream();
          // Even reported success and a conditional refusal require independent observation.
          return storage.putOnce(effect.receipt, body, putDeadline.signal);
        })
        .catch((error: unknown) => {
          if (putDeadline.remainingMs() > 0) throw error;
        });
    } finally {
      body?.destroy();
    }
    const next = await foreground.run(() => this.persistence.authorizeHead(effect, foreground));
    if (next.kind === 'refused') return next;
    const observation = await this.observe(next.value, storage, foreground);
    return observation === 'ABSENT' ? UNAVAILABLE : observation;
  }

  private async observe(
    effect: MediaAuthorizedEffect,
    storage: MediaStoragePort,
    foreground: UploadDeadline,
  ): Promise<MediaIngestResult<void> | 'ABSENT'> {
    let getAuthorization: Optional<MediaIngestResult<void>>;
    const observation = await foreground.run(() =>
      storage.verify(effect.receipt, foreground.signal, async () => {
        if (foreground.remainingMs() === 0 || getAuthorization !== undefined) return false;
        getAuthorization = UNAVAILABLE;
        getAuthorization = await foreground.run(() =>
          this.persistence.authorizeGet(effect, foreground),
        );
        return getAuthorization.kind === 'ok' && foreground.remainingMs() > 0;
      }),
    );
    if (getAuthorization?.kind === 'refused') return getAuthorization;
    switch (observation) {
      case 'ABSENT':
        return getAuthorization === undefined ? 'ABSENT' : UNAVAILABLE;
      case 'UNAVAILABLE':
        return UNAVAILABLE;
      case 'MISMATCH': {
        const termination = await foreground.run(() =>
          this.persistence.complete(effect, 'MISMATCH', foreground),
        );
        return termination.kind === 'refused'
          ? termination
          : { kind: 'refused', reason: 'DRAFT_CONFLICT' };
      }
      case 'VERIFIED':
        return getAuthorization?.kind === 'ok'
          ? foreground.run(() => this.persistence.complete(effect, 'VERIFIED', foreground))
          : UNAVAILABLE;
    }
  }
}

/** Bounds the upload's own awaits even when the underlying operation is still unwinding. */
class UploadDeadline implements MediaIngestDeadline {
  public readonly signal: AbortSignal;

  public constructor(
    parent: AbortSignal,
    private readonly expiresAt: number,
  ) {
    this.signal = AbortSignal.any([
      parent,
      AbortSignal.timeout(Math.max(0, Math.floor(expiresAt - performance.now()))),
    ]);
  }

  public remainingMs(): number {
    return this.signal.aborted ? 0 : Math.max(0, Math.floor(this.expiresAt - performance.now()));
  }

  public limit(expiresAt: number): UploadDeadline {
    return new UploadDeadline(this.signal, Math.min(expiresAt, this.expiresAt));
  }

  public async run<Value>(
    work: () => Promise<Value>,
    onLateValue?: (value: Value) => void,
  ): Promise<Value> {
    return new Promise((resolve, reject) => {
      const expire = (): void => reject(new Error('Media upload deadline elapsed'));
      if (this.remainingMs() === 0) {
        expire();
        return;
      }
      this.signal.addEventListener('abort', expire, { once: true });
      void Promise.resolve()
        .then(() => {
          if (this.remainingMs() === 0) throw new Error('Media upload deadline elapsed');
          return work();
        })
        .then((value) => {
          if (this.remainingMs() > 0) {
            resolve(value);
          } else {
            onLateValue?.(value);
            expire();
          }
        })
        .catch(reject)
        .finally(() => this.signal.removeEventListener('abort', expire));
    });
  }
}
