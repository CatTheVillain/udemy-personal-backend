import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  type GetObjectCommandOutput,
  type HeadObjectCommandOutput,
  type PutObjectCommandOutput,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type {
  MediaStoragePort,
  MediaStoragePutOutcome,
  MediaStorageReceipt,
  MediaStorageVerification,
} from '../../application/interfaces/media-storage.port';
import {
  normalizeQualifiedS3Request,
  QUALIFIED_S3_BUCKET,
  QUALIFIED_S3_HOST,
  QUALIFIED_S3_MARKER,
  QualifiedS3Transport,
} from './qualified-s3-transport';

const REQUEST_TIMEOUT_MS = 20_000;

export interface QualifiedS3MediaStorageConfig {
  readonly port: number;
  readonly ca: Buffer;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

interface S3FinalizeRequestArgs {
  readonly request: unknown;
}

function normalizeBeforeSigning<TArgs extends S3FinalizeRequestArgs, TResult>(
  next: (args: TArgs) => TResult,
): (args: TArgs) => TResult {
  return (args) => {
    normalizeQualifiedS3Request(args.request);
    return next(args);
  };
}

function requestSignal(deadline: AbortSignal): AbortSignal {
  return AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
}

function assessHead(
  head: HeadObjectCommandOutput,
  source: MediaStorageReceipt,
): MediaStorageVerification {
  const marker = head.Metadata?.[QUALIFIED_S3_MARKER];
  if (
    head.$metadata.httpStatusCode !== 200 ||
    head.ContentLength === undefined ||
    !Number.isSafeInteger(head.ContentLength) ||
    head.ContentLength < 0 ||
    !head.ChecksumSHA256 ||
    !marker ||
    !head.ServerSideEncryption ||
    (head.ChecksumType !== undefined && head.ChecksumType !== 'FULL_OBJECT')
  ) {
    return 'UNAVAILABLE';
  }
  const digest = Buffer.from(head.ChecksumSHA256, 'base64');
  if (digest.length !== 32 || digest.toString('base64') !== head.ChecksumSHA256) {
    return 'UNAVAILABLE';
  }
  if (
    head.ContentLength !== source.byteLength ||
    digest.toString('hex') !== source.sha256 ||
    marker !== source.marker ||
    head.ServerSideEncryption !== 'AES256'
  ) {
    return 'MISMATCH';
  }
  return 'VERIFIED';
}

/** Media's storage adapter for the qualified private loopback HTTPS gateway. */
export class QualifiedS3MediaStorage implements MediaStoragePort {
  private readonly client: S3Client;

  constructor(config: QualifiedS3MediaStorageConfig) {
    if (
      !Number.isInteger(config.port) ||
      config.port < 1 ||
      config.port > 65535 ||
      !config.ca.length ||
      !config.accessKeyId ||
      !config.secretAccessKey
    ) {
      throw new Error('Invalid qualified Media storage configuration');
    }
    this.client = new S3Client({
      endpoint: `https://${QUALIFIED_S3_HOST}:${config.port}`,
      region: 'us-east-1',
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      forcePathStyle: true,
      maxAttempts: 1,
      followRegionRedirects: false,
      disableHostPrefix: true,
      expectContinueHeader: false,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      requestHandler: new QualifiedS3Transport(config.port, config.ca),
    });
    this.client.middlewareStack.addRelativeTo(normalizeBeforeSigning, {
      name: 'qualifiedMediaS3Profile',
      relation: 'before',
      toMiddleware: 'httpSigningMiddleware',
    });
  }

  /** A provider PUT response only guides reconciliation. Readiness requires a separate proof. */
  public async putOnce(
    source: MediaStorageReceipt,
    body: Readable,
    signal: AbortSignal,
  ): Promise<MediaStoragePutOutcome> {
    try {
      const response: PutObjectCommandOutput = await this.client.send(
        new PutObjectCommand({
          Bucket: QUALIFIED_S3_BUCKET,
          Key: source.key,
          Body: body,
          ContentLength: source.byteLength,
          IfNoneMatch: '*',
          ChecksumSHA256: Buffer.from(source.sha256, 'hex').toString('base64'),
          Metadata: { [QUALIFIED_S3_MARKER]: source.marker },
          ServerSideEncryption: 'AES256',
        }),
        { abortSignal: requestSignal(signal) },
      );
      return response.$metadata.httpStatusCode === 200 ? 'REPORTED_SUCCESS' : 'UNCERTAIN';
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412) {
        return 'CONDITIONAL_REFUSAL';
      }
      return 'UNCERTAIN';
    }
  }

  /** Proves the same key and receipt via matching metadata followed by a fresh complete hash. */
  public async verify(
    source: MediaStorageReceipt,
    signal: AbortSignal,
    authorizeGet: () => Promise<boolean>,
  ): Promise<MediaStorageVerification> {
    let head: HeadObjectCommandOutput;
    try {
      head = await this.client.send(
        new HeadObjectCommand({
          Bucket: QUALIFIED_S3_BUCKET,
          Key: source.key,
          ChecksumMode: 'ENABLED',
        }),
        { abortSignal: requestSignal(signal) },
      );
    } catch (error) {
      return !signal.aborted &&
        error instanceof S3ServiceException &&
        error.$metadata.httpStatusCode === 404
        ? 'ABSENT'
        : 'UNAVAILABLE';
    }
    const assessment = assessHead(head, source);
    if (assessment !== 'VERIFIED') return assessment;

    try {
      if (signal.aborted || !(await authorizeGet()) || signal.aborted) return 'UNAVAILABLE';
      return await this.verifyCompleteGet(source, signal);
    } catch {
      return 'UNAVAILABLE';
    }
  }

  private async verifyCompleteGet(
    source: MediaStorageReceipt,
    signal: AbortSignal,
  ): Promise<MediaStorageVerification> {
    const abortSignal = requestSignal(signal);
    const object: GetObjectCommandOutput = await this.client.send(
      new GetObjectCommand({ Bucket: QUALIFIED_S3_BUCKET, Key: source.key }),
      { abortSignal },
    );
    const body = object.Body;
    if (!(body instanceof Readable)) return 'UNAVAILABLE';
    try {
      const marker = object.Metadata?.[QUALIFIED_S3_MARKER];
      if (
        object.$metadata.httpStatusCode !== 200 ||
        object.ContentRange !== undefined ||
        (object.ContentEncoding !== undefined && object.ContentEncoding !== 'identity') ||
        object.ContentLength === undefined ||
        !Number.isSafeInteger(object.ContentLength) ||
        object.ContentLength < 0 ||
        !marker
      ) {
        return 'UNAVAILABLE';
      }
      if (object.ContentLength !== source.byteLength || marker !== source.marker) {
        return 'MISMATCH';
      }

      const hasher = createHash('sha256');
      let bytes = 0;
      for await (const chunk of body) {
        abortSignal.throwIfAborted();
        if (!Buffer.isBuffer(chunk) || (bytes += chunk.length) > source.byteLength) {
          return 'UNAVAILABLE';
        }
        hasher.update(chunk);
      }
      if (abortSignal.aborted || bytes !== source.byteLength) return 'UNAVAILABLE';
      return hasher.digest('hex') === source.sha256 ? 'VERIFIED' : 'MISMATCH';
    } finally {
      body.destroy();
    }
  }
}
