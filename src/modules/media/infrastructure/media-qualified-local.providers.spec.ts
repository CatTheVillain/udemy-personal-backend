import fs from 'node:fs';
import { resolve } from 'node:path';
import { rootCertificates } from 'node:tls';

import { S3Client } from '@aws-sdk/client-s3';

import { PrivateMediaSpool } from './ingress/private-media-spool';
import { loadMediaQualifiedLocalProviders } from './media-qualified-local.providers';
import { QualifiedS3MediaStorage } from './storage/qualified-s3-media-storage';

jest.mock('@aws-sdk/client-s3', () => {
  const sdk = jest.requireActual<typeof import('@aws-sdk/client-s3')>('@aws-sdk/client-s3');
  return {
    ...sdk,
    S3Client: jest.fn(() => ({
      middlewareStack: { addRelativeTo: jest.fn() },
      send: jest.fn(() => {
        throw new Error('Provider construction must never send a request.');
      }),
    })),
  };
});

const createS3Client = jest.mocked(S3Client);
const PORT = 'MEDIA_LOCAL_S3_PORT';
const CA_FILE = 'MEDIA_LOCAL_S3_CA_FILE';
const KEY_ID = 'MEDIA_LOCAL_S3_ACCESS_KEY_ID';
const SECRET_KEY = 'MEDIA_LOCAL_S3_SECRET_ACCESS_KEY';
const PROFILE = 'MEDIA_LOCAL_PROFILE';
const SPOOL = 'MEDIA_LOCAL_SPOOL_DIR';
const QUALIFIED_ENV: NodeJS.ProcessEnv = {
  [PROFILE]: 'mdi005-qualified-local',
  [SPOOL]: resolve('qualified-media-spool'),
  [PORT]: '8080',
  [CA_FILE]: resolve('private-ca.pem'),
  [KEY_ID]: 'local-test-access-key',
  [SECRET_KEY]: 'local-test-secret',
};
const FILE_STAT = fs.statSync(__filename);
const TEST_CERTIFICATE = rootCertificates[0];

function setNodeVersion(value: string): void {
  Object.defineProperty(process.versions, 'node', { value });
}

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value });
}

describe('Qualified local Media providers', () => {
  const version = Object.getOwnPropertyDescriptor(process.versions, 'node');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');

  beforeEach(() => {
    if (version === undefined || platform === undefined || TEST_CERTIFICATE === undefined) {
      throw new Error('Expected standard Node runtime descriptors and bundled certificates.');
    }
    jest.replaceProperty(process, 'env', { ...process.env, ...QUALIFIED_ENV });
    setNodeVersion('24.18.0');
    setPlatform('linux');
    createS3Client.mockClear();
    jest.spyOn(fs, 'statSync').mockReturnValue(FILE_STAT);
    jest.spyOn(fs, 'readFileSync').mockReturnValue(Buffer.from(TEST_CERTIFICATE));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (version !== undefined) Object.defineProperty(process.versions, 'node', version);
    if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
  });

  it.each(['22.23.5', '24.18.0'])(
    'admits exact Linux Node %s only through the named local profile',
    (node) => {
      setNodeVersion(node);
      const providers = loadMediaQualifiedLocalProviders();

      expect(providers.ingress).toBeInstanceOf(PrivateMediaSpool);
      expect(providers.storage).toBeInstanceOf(QualifiedS3MediaStorage);
      expect(createS3Client).toHaveBeenCalledTimes(1);
      expect(createS3Client.mock.results[0]?.value.send).not.toHaveBeenCalled();
    },
  );

  async function expectInertProfile(): Promise<void> {
    const providers = loadMediaQualifiedLocalProviders();
    expect(providers.storage).toBeNull();
    expect(providers.ingress).not.toBeInstanceOf(PrivateMediaSpool);
    await expect(providers.ingress.reserve('VIDEO', 1024)).resolves.toBeNull();
    expect(createS3Client).not.toHaveBeenCalled();
    expect(fs.statSync).not.toHaveBeenCalledWith(QUALIFIED_ENV[CA_FILE]);
  }

  it.each([
    '22.23.4',
    '22.23.6',
    '24.17.0',
    '24.18.1',
    '22.23',
    'v22.23.5',
    '22.23.5-pre',
    '24.18.0 ',
    '',
  ])('keeps adjacent and malformed Node versions inert (%j)', async (node) => {
    setNodeVersion(node);
    await expectInertProfile();
  });

  it.each(['win32', 'darwin'] as const)('keeps %s inert even on an exact version', async (os) => {
    setNodeVersion('22.23.5');
    setPlatform(os);
    await expectInertProfile();
  });

  it('requires an explicit local profile', async () => {
    delete process.env[PROFILE];
    await expectInertProfile();
  });

  it('rejects any other local profile name', async () => {
    process.env[PROFILE] = 'qualified-local';
    await expectInertProfile();
  });

  it('requires an explicitly configured spool path', async () => {
    delete process.env[SPOOL];
    await expectInertProfile();
  });

  it('rejects a relative spool path', async () => {
    process.env[SPOOL] = 'relative-spool';
    await expectInertProfile();
  });

  it('refuses reservations on an absolute path that is not a private directory', async () => {
    process.env[SPOOL] = __filename;
    const providers = loadMediaQualifiedLocalProviders();

    await expect(providers.ingress.reserve('VIDEO', 1024)).resolves.toBeNull();
    expect(createS3Client.mock.results[0]?.value.send).not.toHaveBeenCalled();
  });

  it.each([PORT, CA_FILE, KEY_ID, SECRET_KEY])(
    'does not construct an S3 client when the private setting %s is absent',
    (setting) => {
      delete process.env[setting];
      expect(loadMediaQualifiedLocalProviders().storage).toBeNull();
      expect(createS3Client).not.toHaveBeenCalled();
    },
  );

  it.each(['0', '65536', '8000/private'])('rejects invalid private S3 ports (%s)', (port) => {
    process.env[PORT] = port;
    expect(loadMediaQualifiedLocalProviders().storage).toBeNull();
    expect(createS3Client).not.toHaveBeenCalled();
  });

  it('does not construct an S3 client when the private CA cannot be read', () => {
    jest.mocked(fs.readFileSync).mockImplementationOnce(() => {
      throw new Error('Synthetic certificate read failure');
    });
    expect(loadMediaQualifiedLocalProviders().storage).toBeNull();
    expect(createS3Client).not.toHaveBeenCalled();
  });
});
