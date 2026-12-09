import type { IncomingMessage } from 'node:http';
import { Agent, request } from 'node:https';
import { pipeline, Readable } from 'node:stream';

export const QUALIFIED_S3_HOST = '127.0.0.1';
export const QUALIFIED_S3_BUCKET = 'mdi005-local';
export const QUALIFIED_S3_MARKER = 'probe-id';
const MAX_OBJECT_BYTES = 256 * 1024 * 1024;
const MAX_CONTROL_RESPONSE_BYTES = 16 * 1024;
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const OBJECT_PATH = /^\/mdi005-local\/protected\/[a-f0-9]{32}$/;
const SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/;
const STRIPPED_HEADERS = [
  'host',
  'user-agent',
  'x-amz-user-agent',
  'amz-sdk-invocation-id',
  'amz-sdk-request',
];
const SIGNED_COMMON_HEADERS = ['host', 'x-amz-date', 'x-amz-content-sha256'];
const SIGNED_PUT_HEADERS = [
  'content-length',
  'if-none-match',
  'x-amz-checksum-sha256',
  'x-amz-meta-probe-id',
  'x-amz-server-side-encryption',
];
const RESPONSE_PROOF_HEADERS = [
  'content-length',
  'content-range',
  'content-encoding',
  'x-amz-checksum-sha256',
  'x-amz-checksum-type',
  'x-amz-meta-probe-id',
  'x-amz-server-side-encryption',
];

interface S3WireRequest {
  protocol: string;
  hostname: string;
  port?: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  query?: Record<string, unknown>;
  body?: unknown;
}

interface S3WireOptions {
  abortSignal?: unknown;
}

interface S3WireResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Readable | Buffer;
}

interface S3WireResult {
  response: S3WireResponse;
}

/** Normalizes the SDK's request before SigV4 to the qualified gateway's canonical wire profile. */
export function normalizeQualifiedS3Request(request: unknown): void {
  if (
    typeof request !== 'object' ||
    request === null ||
    !('method' in request) ||
    !('headers' in request) ||
    typeof request.headers !== 'object' ||
    request.headers === null
  ) {
    throw new Error('Unexpected Media storage request');
  }

  const headers: Record<string, unknown> = { ...request.headers };
  for (const name of Object.keys(headers)) {
    if (STRIPPED_HEADERS.includes(name.toLowerCase())) delete headers[name];
  }
  headers.host = QUALIFIED_S3_HOST;
  request.headers = headers;
  if ('query' in request && typeof request.query === 'object' && request.query !== null) {
    Reflect.deleteProperty(request.query, 'x-id');
  }
  if (request.method === 'PUT') {
    const checksum = headers['x-amz-checksum-sha256'];
    if (typeof checksum !== 'string' || !SHA256_BASE64.test(checksum)) {
      throw new Error('Missing Media storage checksum');
    }
    // The checksum comes from the committed pre-PUT receipt. Signing the stream directly
    // would select the SDK's alternate payload framing.
    headers['x-amz-content-sha256'] = Buffer.from(checksum, 'base64').toString('hex');
  }
}

function usesSignedProfile(request: S3WireRequest): boolean {
  const headers = request.headers;
  const signed = /, SignedHeaders=([a-z0-9;-]+), Signature=[a-f0-9]{64}$/
    .exec(headers.authorization ?? '')?.[1]
    ?.split(';');
  if (
    !headers.authorization?.startsWith('AWS4-HMAC-SHA256 Credential=') ||
    !signed ||
    new Set(signed).size !== signed.length ||
    !signed.every((header) => Object.hasOwn(headers, header)) ||
    !SIGNED_COMMON_HEADERS.every((header) => signed.includes(header)) ||
    headers.host !== QUALIFIED_S3_HOST
  ) {
    return false;
  }

  const allowed = ['authorization', ...SIGNED_COMMON_HEADERS];
  if (request.method === 'PUT') {
    const length = headers['content-length'] ?? '';
    const checksum = headers['x-amz-checksum-sha256'] ?? '';
    return (
      Object.keys(headers).every((header) =>
        [...allowed, ...SIGNED_PUT_HEADERS, 'content-type'].includes(header),
      ) &&
      SIGNED_PUT_HEADERS.every((header) => signed.includes(header)) &&
      /^[1-9][0-9]{0,8}$/.test(length) &&
      Number(length) <= MAX_OBJECT_BYTES &&
      headers['if-none-match'] === '*' &&
      headers['x-amz-server-side-encryption'] === 'AES256' &&
      /^[a-f0-9]{32}$/.test(headers['x-amz-meta-probe-id'] ?? '') &&
      SHA256_BASE64.test(checksum) &&
      headers['x-amz-content-sha256'] === Buffer.from(checksum, 'base64').toString('hex') &&
      request.body instanceof Readable
    );
  }
  if (request.method === 'HEAD') {
    allowed.push('x-amz-checksum-mode');
    if (headers['x-amz-checksum-mode'] !== 'ENABLED' || !signed.includes('x-amz-checksum-mode')) {
      return false;
    }
  } else if (request.method !== 'GET') {
    return false;
  }
  return (
    request.body === undefined &&
    headers['x-amz-content-sha256'] === EMPTY_SHA256 &&
    Object.keys(headers).every((header) => allowed.includes(header))
  );
}

async function decodeResponse(method: string, res: IncomingMessage): Promise<S3WireResult> {
  const statusCode = res.statusCode;
  if (
    statusCode === undefined ||
    RESPONSE_PROOF_HEADERS.some((header) => (res.headersDistinct[header]?.length ?? 0) > 1)
  ) {
    res.destroy();
    throw new Error('Ambiguous Media storage response');
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(res.headers)) {
    if (typeof value === 'string') headers[name] = value;
  }
  if (method === 'GET' && statusCode === 200) {
    return { response: { statusCode, headers, body: res } };
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of res) {
    if (!Buffer.isBuffer(chunk) || (bytes += chunk.length) > MAX_CONTROL_RESPONSE_BYTES) {
      throw new Error('Oversized Media storage control response');
    }
    chunks.push(chunk);
  }
  return { response: { statusCode, headers, body: Buffer.concat(chunks, bytes) } };
}

/** Executes one already-signed request on the qualified TLS listener without rewriting it. */
export class QualifiedS3Transport {
  private readonly agent: Agent;

  constructor(
    private readonly port: number,
    ca: Buffer,
  ) {
    this.agent = new Agent({
      ca,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      keepAlive: false,
    });
  }

  public async handle(signed: S3WireRequest, options?: S3WireOptions): Promise<S3WireResult> {
    const signal = options?.abortSignal;
    if (
      !(signal instanceof AbortSignal) ||
      signed.protocol !== 'https:' ||
      signed.hostname !== QUALIFIED_S3_HOST ||
      Number(signed.port ?? 443) !== this.port ||
      !OBJECT_PATH.test(signed.path) ||
      Object.keys(signed.query ?? {}).length !== 0 ||
      !usesSignedProfile(signed)
    ) {
      throw new Error('Unqualified Media storage request');
    }
    signal.throwIfAborted();
    return new Promise<S3WireResult>((resolve, reject) => {
      const req = request(
        {
          hostname: QUALIFIED_S3_HOST,
          port: this.port,
          method: signed.method,
          path: signed.path,
          headers: signed.headers,
          agent: this.agent,
          signal,
          setDefaultHeaders: false,
          setHost: false,
        },
        (res) => {
          void decodeResponse(signed.method, res).then(resolve, reject);
        },
      );
      req.once('error', reject);
      if (signed.body instanceof Readable) {
        pipeline(signed.body, req, (error) => {
          if (error) reject(error);
        });
      } else {
        req.end();
      }
    });
  }

  public destroy(): void {
    this.agent.destroy();
  }
}
