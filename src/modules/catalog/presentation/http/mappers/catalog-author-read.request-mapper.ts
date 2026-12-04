import { BadRequestException } from '@nestjs/common';

import { CatalogAuthorListQuery } from '../../../application/contracts/catalog-author-read.contracts';
import { CatalogRevisionLifecycle } from '../../../domain/catalog.types';
import type { Optional } from '#shared/types/absence.types';

const SAFE_POSITIVE_DECIMAL = /^[1-9]\d*$/;
const AUTHOR_SELECT =
  'courseId,currentInitialCandidateId,currentPublishedRevisionId,courseVersion,updatedAt';
const AUTHOR_SORT = 'updatedAt:DESC';

interface AuthorQueryValues {
  readonly limit: Optional<string>;
  readonly page: Optional<string>;
  readonly search: Optional<string>;
  readonly select: Optional<string>;
  readonly sort: Optional<string>;
  readonly state: Optional<string>;
}

export class CatalogAuthorReadRequestMapper {
  public static toListQuery(rawQuery: string): CatalogAuthorListQuery {
    const values = readQuery(parseQuery(rawQuery));
    const search = values.search;
    if (search !== undefined && (codePointLength(search) < 1 || codePointLength(search) > 200)) {
      throw new BadRequestException();
    }
    if (values.sort !== undefined && values.sort !== AUTHOR_SORT) throw new BadRequestException();
    if (values.select !== undefined && values.select !== AUTHOR_SELECT)
      throw new BadRequestException();
    const state = toLifecycle(values.state);
    return {
      page: parseDecimal(values.page, 1, Number.MAX_SAFE_INTEGER),
      limit: parseDecimal(values.limit, 20, 50),
      search,
      state,
      sort: values.sort,
      select: values.select,
    };
  }
}

function parseQuery(rawQuery: string): URLSearchParams {
  for (const part of rawQuery.split('&')) {
    const separator = part.indexOf('=');
    const rawKey = separator === -1 ? part : part.slice(0, separator);
    const rawValue = separator === -1 ? '' : part.slice(separator + 1);
    try {
      decodeURIComponent(rawKey.replaceAll('+', '%20'));
      decodeURIComponent(rawValue.replaceAll('+', '%20'));
    } catch {
      throw new BadRequestException();
    }
  }
  return new URLSearchParams(rawQuery);
}

function readQuery(params: URLSearchParams): AuthorQueryValues {
  const values: Record<string, string> = {};
  const accepted = new Set(['page', 'limit', 'search', 'state', 'sort', 'select']);
  for (const [key, value] of params.entries()) {
    if (!accepted.has(key) || Object.hasOwn(values, key)) throw new BadRequestException();
    values[key] = value;
  }
  return {
    page: values.page,
    limit: values.limit,
    search: values.search,
    state: values.state,
    sort: values.sort,
    select: values.select,
  };
}

function parseDecimal(value: Optional<string>, fallback: number, maximum: number): number {
  const candidate = value ?? String(fallback);
  if (!SAFE_POSITIVE_DECIMAL.test(candidate)) throw new BadRequestException();
  const parsed = Number(candidate);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) throw new BadRequestException();
  return parsed;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function toLifecycle(value: Optional<string>): Optional<CatalogRevisionLifecycle> {
  if (value === undefined) return undefined;
  if (!isCatalogRevisionLifecycle(value)) throw new BadRequestException();
  return value;
}

function isCatalogRevisionLifecycle(value: string): value is CatalogRevisionLifecycle {
  return (
    value === 'DRAFT' ||
    value === 'SUBMITTED' ||
    value === 'ACCEPTED' ||
    value === 'RETURNED' ||
    value === 'SUPERSEDED'
  );
}
