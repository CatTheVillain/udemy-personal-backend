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

/** Private BYTEA finalization and the legacy local path share this qualified ingress selector. */
export const MEDIA_QUALIFIED_LOCAL_INGRESS = Symbol('MediaQualifiedLocalIngress');

const QUALIFIED_NODE_VERSIONS: readonly string[] = ['22.23.5', '24.18.0'];

const UNAVAILABLE_INGRESS: MediaSourceIngressPort = { reserve: async () => null };

interface QualifiedIngressSelection {
  readonly key: string;
  readonly ingress: MediaSourceIngressPort;
}

// Nest composes the legacy and private paths separately. Keep their qualified spool slot quota shared.
let selectedIngress: Nullable<QualifiedIngressSelection> = null;

const UNAVAILABLE: MediaQualifiedLocalProviders = {
  ingress: UNAVAILABLE_INGRESS,
  storage: null,
};

function qualifiedSpoolDirectory(): Nullable<string> {
  const { MEDIA_LOCAL_PROFILE: profile, MEDIA_LOCAL_SPOOL_DIR: spoolDirectory } = process.env;
  return profile === 'mdi005-qualified-local' &&
    QUALIFIED_NODE_VERSIONS.includes(process.versions.node) &&
    process.platform === 'linux' &&
    spoolDirectory !== undefined &&
    isAbsolute(spoolDirectory)
    ? spoolDirectory
    : null;
}

function ingressSelectionKey(spoolDirectory: Nullable<string>): string {
  return [
    process.env.MEDIA_LOCAL_PROFILE ?? '',
    spoolDirectory ?? '',
    process.versions.node,
    process.platform,
  ].join('\u0000');
}

function loadStorage(spoolDirectory: Nullable<string>): Nullable<MediaStoragePort> {
  if (spoolDirectory === null) return null;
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

/** Selects only the existing qualified local ingress capability, never a storage provider. */
export function loadMediaQualifiedLocalIngress(): MediaSourceIngressPort {
  const spoolDirectory = qualifiedSpoolDirectory();
  const key = ingressSelectionKey(spoolDirectory);
  if (selectedIngress?.key === key) return selectedIngress.ingress;
  const ingress =
    spoolDirectory === null
      ? UNAVAILABLE_INGRESS
      : new PrivateMediaSpool(spoolDirectory, new QpdfStructureValidator());
  selectedIngress = { key, ingress };
  return ingress;
}

/** Capabilities remain inert unless the qualified local runtime is explicitly selected. */
export function loadMediaQualifiedLocalProviders(): MediaQualifiedLocalProviders {
  const spoolDirectory = qualifiedSpoolDirectory();
  if (spoolDirectory === null) return UNAVAILABLE;
  return {
    ingress: loadMediaQualifiedLocalIngress(),
    storage: loadStorage(spoolDirectory),
  };
}
