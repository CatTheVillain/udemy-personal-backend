import { BadRequestException } from '@nestjs/common';

import { PublicCatalogListQuery } from '../../../application/contracts/catalog-public-read.contracts';
import type { Nullable, Optional } from '#shared/types/absence.types';

const SELECT = 'courseId,title,summary,price,publishedAt,curriculum';
const SAFE_DECIMAL = /^(0|[1-9]\d*)$/;
const POSITIVE_DECIMAL = /^[1-9]\d*$/;

export class CatalogPublicRequestMapper {
  public static toListQuery(rawQuery: string): PublicCatalogListQuery {
    const values = readQuery(parseQuery(rawQuery));
    const page = parseRequiredDecimal(values.page, 1, true);
    const limit = parseRequiredDecimal(values.limit, 20, true);
    if (limit > 50) throw new BadRequestException();
    if (
      values.search !== undefined &&
      (codePointLength(values.search) < 1 || codePointLength(values.search) > 200)
    ) {
      throw new BadRequestException();
    }
    if (values.sort !== undefined && values.sort !== 'publishedAt:DESC')
      throw new BadRequestException();
    if (values.select !== undefined && values.select !== SELECT) throw new BadRequestException();
    const priceMin = parseOptionalDecimal(values.priceMin, false);
    const priceMax = parseOptionalDecimal(values.priceMax, false);
    if (priceMin !== null && priceMax !== null && priceMin > priceMax) {
      throw new BadRequestException();
    }
    const currency = values.currency ?? null;
    if (currency !== null && !isCurrency(currency)) throw new BadRequestException();
    return {
      page,
      limit,
      search: values.search ?? null,
      priceMin,
      priceMax,
      currency,
      sort: values.sort ?? null,
      select: values.select ?? null,
    };
  }
}

function parseQuery(rawQuery: string): URLSearchParams {
  for (const part of rawQuery.split('&')) {
    const valueSeparator = part.indexOf('=');
    const rawKey = valueSeparator === -1 ? part : part.slice(0, valueSeparator);
    const rawValue = valueSeparator === -1 ? '' : part.slice(valueSeparator + 1);
    try {
      decodeURIComponent(rawKey.replaceAll('+', '%20'));
      decodeURIComponent(rawValue.replaceAll('+', '%20'));
    } catch {
      throw new BadRequestException();
    }
  }
  return new URLSearchParams(rawQuery);
}

function parseRequiredDecimal(
  value: Optional<string>,
  defaultValue: number,
  positive: boolean,
): number {
  return parseDecimal(value ?? String(defaultValue), positive);
}

function parseOptionalDecimal(value: Optional<string>, positive: boolean): Nullable<number> {
  return value === undefined ? null : parseDecimal(value, positive);
}

function parseDecimal(value: string, positive: boolean): number {
  if (
    value.includes('\n') ||
    value.includes('\r') ||
    !(positive ? POSITIVE_DECIMAL : SAFE_DECIMAL).test(value)
  ) {
    throw new BadRequestException();
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new BadRequestException();
  return parsed;
}

interface QueryValues {
  readonly currency: Optional<string>;
  readonly limit: Optional<string>;
  readonly page: Optional<string>;
  readonly priceMax: Optional<string>;
  readonly priceMin: Optional<string>;
  readonly search: Optional<string>;
  readonly select: Optional<string>;
  readonly sort: Optional<string>;
}

function readQuery(search: URLSearchParams): QueryValues {
  const values: Record<string, string> = {};
  const accepted = new Set([
    'page',
    'limit',
    'search',
    'sort',
    'select',
    'filter[priceMin]',
    'filter[priceMax]',
    'filter[currency]',
  ]);
  for (const [key, value] of search.entries()) {
    if (!accepted.has(key) || Object.hasOwn(values, key)) throw new BadRequestException();
    values[key] = value;
  }
  return {
    page: values.page,
    limit: values.limit,
    search: values.search,
    sort: values.sort,
    select: values.select,
    priceMin: values['filter[priceMin]'],
    priceMax: values['filter[priceMax]'],
    currency: values['filter[currency]'],
  };
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function isCurrency(value: string): boolean {
  return (
    value.length === 3 && /^[A-Z]{3}$/.test(value) && !value.includes('\n') && !value.includes('\r')
  );
}
