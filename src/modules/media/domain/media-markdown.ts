import type { Nullable, Optional } from '#shared/types/absence.types';

export interface MarkdownText {
  readonly kind: 'text' | 'code';
  readonly value: string;
}

export interface MarkdownEmphasis {
  readonly kind: 'emphasis' | 'strong';
  readonly children: readonly MarkdownInline[];
}

export interface MarkdownLink {
  readonly kind: 'link';
  readonly href: string;
  readonly children: readonly MarkdownInline[];
}

export type MarkdownInline = MarkdownText | MarkdownEmphasis | MarkdownLink;

export interface MarkdownParagraph {
  readonly kind: 'paragraph';
  readonly children: readonly MarkdownInline[];
}

export interface MarkdownHeading {
  readonly kind: 'heading';
  readonly level: number;
  readonly children: readonly MarkdownInline[];
}

export interface MarkdownList {
  readonly kind: 'list';
  readonly ordered: boolean;
  readonly items: readonly (readonly MarkdownInline[])[];
}

export interface MarkdownCode {
  readonly kind: 'code_block';
  readonly value: string;
}

export interface SanitizedMarkdown {
  readonly blocks: readonly (MarkdownParagraph | MarkdownHeading | MarkdownList | MarkdownCode)[];
}

type MarkdownBlock = MarkdownParagraph | MarkdownHeading | MarkdownList | MarkdownCode;

interface MutableMarkdownList {
  readonly kind: 'list';
  readonly ordered: boolean;
  readonly items: (readonly MarkdownInline[])[];
}

interface InlineLinkMatch {
  readonly endLabel: number;
  readonly endLink: number;
}

type InlineLinkReader = (openingIndex: number) => Optional<Nullable<InlineLinkMatch>>;

const LIST_ITEM = /^\s{0,3}([-+*]|\d{1,9}[.)])\s+(.+)$/u;
const HEADING_PREFIX = /^\s{0,3}(#{1,6})[ \t]+(?=.)/u;
const FENCE = /^\s{0,3}(\x60{3,}|~{3,})([^~\x60]*)$/u;
const CLOSING_FENCE = /^ {0,3}(\x60{3,}|~{3,})\s*$/u;
const UNSUPPORTED_BLOCK = /^\s*(?::::|\{[%{]|!include\b|\[[^\]]+\]:)/u;
const UNSUPPORTED_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF]/u;
const INLINE_ESCAPE = /[!#*[\]()_\\\x60<>]/u;
const HTTPS_PREFIX_LENGTH = 'https://'.length;
const FORBIDDEN_LINK_CHARACTER = /[\s\\<>\u0000-\u001F]/u;
const MAX_INLINE_DEPTH = 8;

/** Parses the authored subset into a closed document. Raw HTML stays literal text. */
export function parseMediaMarkdown(source: string): Nullable<SanitizedMarkdown> {
  if (source.trim() === '' || UNSUPPORTED_CONTROL.test(source)) {
    return null;
  }
  const lines = source.replace(/\r\n?/gu, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  let list: Optional<MutableMarkdownList>;
  let fence: Optional<string>;
  let code: string[] = [];

  const flushParagraph = (): boolean => {
    if (paragraph.length === 0) return true;
    const children = parseInline(paragraph.join('\n'));
    paragraph = [];
    if (children === null) return false;
    blocks.push({ kind: 'paragraph', children });
    return true;
  };

  for (const line of lines) {
    if (fence !== undefined) {
      const closingFence = CLOSING_FENCE.exec(line)?.[1];
      if (closingFence?.startsWith(fence)) {
        blocks.push({ kind: 'code_block', value: code.join('\n') });
        fence = undefined;
        code = [];
      } else {
        code.push(line);
      }
      continue;
    }

    if (UNSUPPORTED_BLOCK.test(line)) return null;
    const openingFence = FENCE.exec(line)?.[1];
    const heading = HEADING_PREFIX.exec(line);
    const item = LIST_ITEM.exec(line);
    if (openingFence !== undefined || heading !== null || item !== null || line.trim() === '') {
      if (!flushParagraph()) return null;
    }
    if (item?.[1] !== undefined && item[2] !== undefined) {
      const ordered = /^\d/u.test(item[1]);
      const children = parseInline(item[2]);
      if (children === null) return null;
      if (list?.ordered !== ordered) {
        list = { kind: 'list', ordered, items: [] };
        blocks.push(list);
      }
      list.items.push(children);
      continue;
    }
    list = undefined;

    if (openingFence !== undefined) {
      fence = openingFence;
    } else if (heading?.[1] !== undefined) {
      const children = parseInline(headingContent(line.slice(heading[0].length)));
      if (children === null) return null;
      blocks.push({ kind: 'heading', level: heading[1].length, children });
    } else if (line.trim() !== '') {
      paragraph.push(line);
    }
  }
  if (fence !== undefined || !flushParagraph()) return null;
  const document: SanitizedMarkdown = { blocks };
  return isSanitizedMediaMarkdown(document, Buffer.byteLength(source)) ? document : null;
}

function headingContent(source: string): string {
  const content = source.trimEnd();
  let closingStart = content.length;
  while (content.charAt(closingStart - 1) === '#') closingStart -= 1;
  if (closingStart < content.length && /\s/u.test(content.charAt(closingStart - 1))) {
    return content.slice(0, closingStart).trimEnd();
  }
  return content || source;
}

/** Checks the closed document and its nonblank content for authoring and persisted readiness. */
export function isSanitizedMediaMarkdown(
  document: unknown,
  sourceByteLimit: number,
): document is SanitizedMarkdown {
  if (!isMarkdownRecord(document) || !hasKeys(document, 'blocks')) return false;

  let remainingTextBytes = sourceByteLimit;
  // Parsed nodes add containers, and canonical HTTPS URLs can expand through escaping.
  let remainingNodes = 2 * sourceByteLimit;
  let remainingLinkBytes = 4 * sourceByteLimit;
  let hasContent = false;

  function takeText(value: unknown): value is string {
    if (typeof value !== 'string' || value.includes('\r') || UNSUPPORTED_CONTROL.test(value))
      return false;
    remainingTextBytes -= Buffer.byteLength(value);
    hasContent ||= value.trim() !== '';
    return remainingTextBytes >= 0;
  }

  function acceptInline(value: unknown, depth: number, insideLink: boolean): boolean {
    if (--remainingNodes < 0 || !isMarkdownRecord(value)) return false;
    switch (value.kind) {
      case 'text':
      case 'code':
        return hasKeys(value, 'kind', 'value') && takeText(value.value) && value.value !== '';
      case 'emphasis':
      case 'strong':
        return (
          hasKeys(value, 'kind', 'children') &&
          acceptChildren(value.children, depth + 1, insideLink)
        );
      case 'link': {
        if (
          insideLink ||
          !hasKeys(value, 'kind', 'href', 'children') ||
          typeof value.href !== 'string'
        )
          return false;
        remainingLinkBytes -= Buffer.byteLength(value.href);
        return (
          remainingLinkBytes >= 0 &&
          safeLink(value.href) === value.href &&
          acceptChildren(value.children, depth + 1, true)
        );
      }
      default:
        return false;
    }
  }

  function acceptChildren(value: unknown, depth: number, insideLink = false): boolean {
    return (
      depth <= MAX_INLINE_DEPTH &&
      isNonemptyArray(value) &&
      value.every((node) => acceptInline(node, depth, insideLink))
    );
  }

  function acceptBlock(value: unknown): boolean {
    if (--remainingNodes < 0 || !isMarkdownRecord(value)) return false;
    switch (value.kind) {
      case 'paragraph':
        return hasKeys(value, 'kind', 'children') && acceptChildren(value.children, 0);
      case 'heading':
        return (
          hasKeys(value, 'kind', 'level', 'children') &&
          typeof value.level === 'number' &&
          Number.isInteger(value.level) &&
          value.level >= 1 &&
          value.level <= 6 &&
          acceptChildren(value.children, 0)
        );
      case 'list':
        return (
          hasKeys(value, 'kind', 'ordered', 'items') &&
          typeof value.ordered === 'boolean' &&
          isNonemptyArray(value.items) &&
          value.items.every((item) => acceptChildren(item, 0))
        );
      case 'code_block':
        return hasKeys(value, 'kind', 'value') && takeText(value.value);
      default:
        return false;
    }
  }

  return isNonemptyArray(document.blocks) && document.blocks.every(acceptBlock) && hasContent;
}

function isMarkdownRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonemptyArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && value.length > 0;
}

function hasKeys(node: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(node).length === keys.length && keys.every((key) => Object.hasOwn(node, key));
}

function parseInline(
  source: string,
  depth = 0,
  insideLink = false,
): Nullable<readonly MarkdownInline[]> {
  if (depth > MAX_INLINE_DEPTH) return null;
  const result: MarkdownInline[] = [];
  const readLink = createInlineLinkReader(source, insideLink);
  let literal = '';

  const flushLiteral = (): void => {
    if (literal === '') return;
    result.push({ kind: 'text', value: literal });
    literal = '';
  };

  for (let index = 0; index < source.length;) {
    const character = source.charAt(index);
    if (character === '\\' && INLINE_ESCAPE.test(source.charAt(index + 1))) {
      literal += source.charAt(index + 1);
      index += 2;
      continue;
    }
    if (
      source.startsWith('![', index) ||
      source.startsWith('@[', index) ||
      source.startsWith('{{', index) ||
      source.startsWith('{%', index)
    )
      return null;

    if (character === '\x60') {
      const endOfDelimiter = endOfCodeDelimiter(source, index);
      const delimiter = source.slice(index, endOfDelimiter);
      const close = closeCodeSpan(source, delimiter, endOfDelimiter);
      if (close !== -1) {
        flushLiteral();
        result.push({ kind: 'code', value: source.slice(endOfDelimiter, close) });
        index = close + delimiter.length;
        continue;
      }
      literal += delimiter;
      index = endOfDelimiter;
      continue;
    }

    if (character === '[') {
      const link = readLink(index);
      if (link === null) return null;
      if (link !== undefined) {
        const href = safeLink(source.slice(link.endLabel + 2, link.endLink));
        if (href === null) return null;
        const children = parseInline(source.slice(index + 1, link.endLabel), depth + 1, true);
        if (children === null || children.length === 0) return null;
        flushLiteral();
        result.push({ kind: 'link', href, children });
        index = link.endLink + 1;
        continue;
      }
    }

    if (character === '*' || character === '_') {
      const delimiter = source.charAt(index + 1) === character ? character.repeat(2) : character;
      const start = index + delimiter.length;
      const close = /\s/u.test(source.charAt(start))
        ? -1
        : closeEmphasis(source, delimiter, start, readLink);
      if (close > start && !/\s/u.test(source.charAt(close - 1))) {
        const children = parseInline(source.slice(start, close), depth + 1, insideLink);
        if (children === null) return null;
        flushLiteral();
        result.push({ kind: delimiter.length === 2 ? 'strong' : 'emphasis', children });
        index = close + delimiter.length;
        continue;
      }
    }

    literal += character;
    index += 1;
  }
  flushLiteral();
  return result;
}

function createInlineLinkReader(source: string, insideLink: boolean): InlineLinkReader {
  let closingBrackets: Optional<Int32Array>;
  let closingDestinations: Optional<Int32Array>;
  const matches = new Map<number, Nullable<InlineLinkMatch>>();

  return (openingIndex) => {
    closingBrackets ??= indexClosingBrackets(source);
    const endLabel = closingBrackets[openingIndex + 1] ?? -1;
    if (endLabel === -1) return undefined;
    const next = source.charAt(endLabel + 1);
    if (next === '[') return null;
    if (next !== '(') return undefined;
    if (insideLink) return null;

    const known = matches.get(endLabel);
    if (known !== undefined) return known;
    closingDestinations ??= indexClosingLinkDestinations(source);
    const endLink = closingDestinations[endLabel + 1] ?? 0;
    const match =
      endLink !== 0 && hasSafeLinkAuthority(source, endLabel + 2, endLink)
        ? { endLabel, endLink }
        : null;
    matches.set(endLabel, match);
    return match;
  };
}

function hasSafeLinkAuthority(source: string, start: number, end: number): boolean {
  const authorityStart = start + HTTPS_PREFIX_LENGTH;
  if (authorityStart >= end || !/^https:\/\/$/i.test(source.slice(start, authorityStart))) {
    return false;
  }

  let authorityEnd = authorityStart;
  while (authorityEnd < end && !/[/?#]/u.test(source.charAt(authorityEnd))) authorityEnd += 1;
  // The destination index already screened the suffix. Leave its normalization to the parser.
  return safeLink(source.slice(start, authorityEnd)) !== null;
}

function indexClosingBrackets(source: string): Int32Array {
  const closingBrackets = new Int32Array(source.length);
  let start = 0;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source.charAt(index);
    if (character === '\\') {
      escaped = !escaped;
      continue;
    }
    if (character === ']' && !escaped) {
      closingBrackets.fill(index, start, index + 1);
      start = index + 1;
    }
    escaped = false;
  }
  closingBrackets.fill(-1, start);
  return closingBrackets;
}

function indexClosingLinkDestinations(source: string): Int32Array {
  const closingDestinations = new Int32Array(source.length);
  const openingParentheses: number[] = [];
  let lastForbidden = -1;
  for (let index = 0; index < source.length; index += 1) {
    const character = source.charAt(index);
    if (character === '(') {
      openingParentheses.push(index);
    } else if (character === ')') {
      const opening = openingParentheses.pop();
      // A closing index of zero represents an unmatched or already-invalid destination.
      if (opening !== undefined && lastForbidden < opening) closingDestinations[opening] = index;
    } else if (FORBIDDEN_LINK_CHARACTER.test(character)) {
      lastForbidden = index;
    }
  }
  return closingDestinations;
}

function closeEmphasis(
  source: string,
  delimiter: string,
  start: number,
  readLink: InlineLinkReader,
): number {
  for (let index = start; index < source.length;) {
    const character = source.charAt(index);
    if (character === '\\') {
      if (source.startsWith(delimiter, index + 1)) {
        index += delimiter.length + 1;
        continue;
      }
      if (INLINE_ESCAPE.test(source.charAt(index + 1))) {
        index += 2;
        continue;
      }
    }
    if (character === '[') {
      const link = readLink(index);
      if (link !== undefined && link !== null) {
        index = link.endLink + 1;
        continue;
      }
    }
    if (character === '\x60') {
      const end = endOfCodeDelimiter(source, index);
      const codeDelimiter = source.slice(index, end);
      const close = closeCodeSpan(source, codeDelimiter, end);
      index = close === -1 ? end : close + codeDelimiter.length;
      continue;
    }
    if (source.startsWith(delimiter, index)) return index;
    index += 1;
  }
  return -1;
}

function endOfCodeDelimiter(source: string, start: number): number {
  let end = start + 1;
  while (source.charAt(end) === '\x60') end += 1;
  return end;
}

function closeCodeSpan(source: string, delimiter: string, start: number): number {
  let position = source.indexOf(delimiter, start);
  while (position !== -1) {
    if (
      source.charAt(position - 1) !== '\x60' &&
      source.charAt(position + delimiter.length) !== '\x60'
    )
      return position;
    position = source.indexOf(delimiter, position + 1);
  }
  return -1;
}

function safeLink(destination: string): Nullable<string> {
  const authority = /^https:\/\/([^/?#]+)/iu.exec(destination)?.[1];
  if (
    authority === undefined ||
    authority.includes('@') ||
    FORBIDDEN_LINK_CHARACTER.test(destination)
  ) {
    return null;
  }
  try {
    const parsed = new URL(destination);
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === ''
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}
