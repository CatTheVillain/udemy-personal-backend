import {
  BadRequestException,
  HttpStatus,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import {
  MAX_MEDIA_FILE_BYTES,
  type MediaAdmitFileCommand,
  type MediaAuthorSource,
  type MediaFileKind,
  type MediaIngestResult,
  type MediaReadyFile,
} from '../../../application/contracts/media-ingest.contracts';
import {
  CatalogMediaSourceDto,
  CatalogReadyFileDto,
} from '../dto/catalog-media-sources.response.dto';
import { PublicProblemException } from '#shared/http/public-problem.exception';
import type { Optional } from '#shared/types/absence.types';

export const MEDIA_UPLOAD_OPERATION_HEADER = 'x-media-upload-operation';
const OPERATION_LOCATOR = /^[A-Za-z0-9_-]{1,128}$/u;

interface MediaUploadPath {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
  readonly stableLessonId: string;
}

export class CatalogMediaSourcesHttpMapper {
  public static toAdmission(request: Request, path: MediaUploadPath): MediaAdmitFileCommand {
    const headers = request.headersDistinct;
    const encoding = headers['content-encoding'];
    if (
      headers['transfer-encoding'] !== undefined ||
      headers.trailer !== undefined ||
      (encoding !== undefined &&
        (encoding.length !== 1 || encoding[0]?.toLowerCase() !== 'identity'))
    ) {
      throw new UnsupportedMediaTypeException();
    }
    const mediaType = singleHeader(
      headers['content-type'],
      () => new UnsupportedMediaTypeException(),
    );
    const kind = contentKind(mediaType);
    const length = singleHeader(headers['content-length'], () => new BadRequestException());
    if (!/^[1-9][0-9]*$/u.test(length)) throw new BadRequestException();
    const byteLength = Number(length);
    if (byteLength > MAX_MEDIA_FILE_BYTES[kind]) throw new PayloadTooLargeException();
    const operationLocator = singleHeader(
      headers[MEDIA_UPLOAD_OPERATION_HEADER],
      () => new BadRequestException(),
    );
    if (!OPERATION_LOCATOR.test(operationLocator)) throw new BadRequestException();
    return { ...path, contentKind: kind, byteLength, operationLocator };
  }

  public static toSourceDto(source: MediaAuthorSource): CatalogMediaSourceDto {
    return new CatalogMediaSourceDto(
      source.stableLessonId,
      source.kind,
      source.state,
      source.kind === 'TEXT' ? undefined : source.operationLocator,
    );
  }

  public static toReadyDto(source: MediaReadyFile): CatalogReadyFileDto {
    return new CatalogReadyFileDto(source.stableLessonId, source.kind);
  }

  public static unwrap<Value>(result: MediaIngestResult<Value>, response: Response): Value {
    if (result.kind === 'ok') return result.value;
    switch (result.reason) {
      case 'INSTRUCTOR_REQUIRED':
        throw new PublicProblemException(HttpStatus.FORBIDDEN, 'catalog_instructor_required');
      case 'NOT_FOUND':
        throw new NotFoundException();
      case 'DRAFT_CONFLICT':
        throw new PublicProblemException(HttpStatus.CONFLICT, 'MEDIA_SOURCE_DRAFT_CONFLICT');
      case 'BUSY':
        response.setHeader('Retry-After', '30');
        throw new PublicProblemException(HttpStatus.CONFLICT, 'MEDIA_SOURCE_BUSY');
      case 'INVALID_INPUT':
        throw new BadRequestException();
      case 'TOO_LARGE':
        throw new PayloadTooLargeException();
      case 'UNSUPPORTED_MEDIA':
        throw new UnsupportedMediaTypeException();
      case 'UNAVAILABLE':
        response.setHeader('Retry-After', '30');
        throw new PublicProblemException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'MEDIA_SOURCE_UNAVAILABLE',
        );
    }
  }
}

function contentKind(mediaType: string): MediaFileKind {
  switch (mediaType.toLowerCase()) {
    case 'video/mp4':
      return 'VIDEO';
    case 'application/pdf':
      return 'PDF';
    default:
      throw new UnsupportedMediaTypeException();
  }
}

function singleHeader(values: Optional<readonly string[]>, failure: () => Error): string {
  const first = values?.[0];
  if (values?.length !== 1 || first === undefined) throw failure();
  return first;
}
