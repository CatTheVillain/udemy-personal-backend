import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createSecureContext } from 'node:tls';

import type { Nullable } from '#shared/types/absence.types';
import type { MediaSourceIngressPort } from '../application/interfaces/media-source-ingress.port';
import type { MediaStoragePort } from '../application/interfaces/media-storage.port';
import { PrivateMediaSpool } from './ingress/private-media-spool';
import { QpdfStructureValidator } from './ingress/qpdf-structure-validator';
import { QualifiedS3MediaStorage } from './storage/qualified-s3-media-storage';

export interface MediaQualifiedLocalProviders {
  readonly ingress: MediaSourceIngressPort;
  readonly storage: Nullable<MediaStoragePort>;
}

const QUALIFIED_NODE_VERSIONS: readonly string[] = ['22.23.5', '24.18.0'];

const UNAVAILABLE: MediaQualifiedLocalProviders = {
  ingress: { reserve: async () => null },
  storage: null,
};

function loadStorage(): Nullable<MediaStoragePort> {
  const {
    MEDIA_LOCAL_S3_PORT: portText,
    MEDIA_LOCAL_S3_CA_FILE: caFile,
    MEDIA_LOCAL_S3_ACCESS_KEY_ID: accessKeyId,
    MEDIA_LOCAL_S3_SECRET_ACCESS_KEY: secretAccessKey,
  } = process.env;
  if (
    !portText ||
    !/^[1-9][0-9]{0,4}$/u.test(portText) ||
    !caFile ||
    !isAbsolute(caFile) ||
    !accessKeyId ||
    !secretAccessKey
  ) {
    return null;
  }

  try {
    const stat = statSync(caFile);
    if (!stat.isFile() || stat.size === 0 || stat.size > 65_536) return null;
    const ca = readFileSync(caFile);
    createSecureContext({ ca });
    return new QualifiedS3MediaStorage({
      port: Number(portText),
      ca,
      accessKeyId,
      secretAccessKey,
    });
  } catch {
    return null;
  }
}

/** Capabilities remain inert unless the qualified local runtime is explicitly selected. */
export function loadMediaQualifiedLocalProviders(): MediaQualifiedLocalProviders {
  const { MEDIA_LOCAL_PROFILE: profile, MEDIA_LOCAL_SPOOL_DIR: spoolDirectory } = process.env;
  if (
    profile !== 'mdi005-qualified-local' ||
    !QUALIFIED_NODE_VERSIONS.includes(process.versions.node) ||
    process.platform !== 'linux' ||
    !spoolDirectory ||
    !isAbsolute(spoolDirectory)
  ) {
    return UNAVAILABLE;
  }
  return {
    ingress: new PrivateMediaSpool(spoolDirectory, new QpdfStructureValidator()),
    storage: loadStorage(),
  };
}
