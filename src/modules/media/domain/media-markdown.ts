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

const LIST_ITEM = /^\s{0,3}([-+*]|\d{1,9}[.)])\s+(.+)$/u;
const HEADING = /^\s{0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$/u;
const FENCE = /^\s{0,3}(\x60{3,}|~{3,})([^~\x60]*)$/u;
const UNSUPPORTED_BLOCK = /^\s*(?::::|\{[%{]|!include\b|\[[^\]]+\]:)/u;
const UNSUPPORTED_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF]/u;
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
      const trimmed = line.trim();
      if (trimmed.length >= fence.length && [...trimmed].every((marker) => marker === fence?.[0])) {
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
    const heading = HEADING.exec(line);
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
    } else if (heading?.[1] !== undefined && heading[2] !== undefined) {
      const children = parseInline(heading[2]);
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

/** Checks the closed document and its nonblank content for authoring and persisted readiness. */
export function isSanitizedMediaMarkdown(document: unknown, sourceByteLimit: number): boolean {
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
  let literal = '';

  const flushLiteral = (): void => {
    if (literal === '') return;
    result.push({ kind: 'text', value: literal });
    literal = '';
  };

  for (let index = 0; index < source.length;) {
    const character = source.charAt(index);
    if (character === '\\' && /[!#*[\]()_\\\x60<>]/u.test(source.charAt(index + 1))) {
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
      let endOfDelimiter = index + 1;
      while (source.charAt(endOfDelimiter) === '\x60') endOfDelimiter += 1;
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
      const endLabel = nextUnescaped(source, ']', index + 1);
      if (endLabel !== -1 && source.charAt(endLabel + 1) === '[') return null;
      if (endLabel !== -1 && source.charAt(endLabel + 1) === '(') {
        const endLink = nextUnescaped(source, ')', endLabel + 2);
        if (insideLink || endLink === -1) return null;
        const url = safeLink(source.slice(endLabel + 2, endLink));
        const children = parseInline(source.slice(index + 1, endLabel), depth + 1, true);
        if (url === null || children === null || children.length === 0) return null;
        flushLiteral();
        result.push({ kind: 'link', href: url, children });
        index = endLink + 1;
        continue;
      }
    }

    if (character === '*' || character === '_') {
      const delimiter = source.charAt(index + 1) === character ? character.repeat(2) : character;
      const start = index + delimiter.length;
      const close = nextUnescaped(source, delimiter, start);
      if (
        close > start &&
        !/\s/u.test(source.charAt(start)) &&
        !/\s/u.test(source.charAt(close - 1))
      ) {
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

function nextUnescaped(source: string, delimiter: string, start: number): number {
  let position = source.indexOf(delimiter, start);
  while (position !== -1) {
    let escapes = 0;
    while (source.charAt(position - escapes - 1) === '\\') escapes += 1;
    if (escapes % 2 === 0) return position;
    position = source.indexOf(delimiter, position + delimiter.length);
  }
  return -1;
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
    /[\s\\<>\u0000-\u001F]/u.test(destination)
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
