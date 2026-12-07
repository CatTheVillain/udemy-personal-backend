import type { FrozenReceiptPayload } from '../../domain/commerce-receipt.types';

/** Serialization boundary for the closed Commerce receipt payload. */
export interface ReceiptCodec {
  encode(input: ReceiptCodecEncodeInput): ReceiptCodecEncodeResult;
  decode(input: ReceiptCodecDecodeInput): ReceiptCodecDecodeResult;
}

export interface ReceiptCodecEncodeInput {
  readonly payload: FrozenReceiptPayload;
}

export interface ReceiptCodecEncodeResult {
  readonly serialized: string;
}

export interface ReceiptCodecDecodeInput {
  readonly serialized: string;
}

export interface ReceiptCodecDecodeResultDecoded {
  readonly kind: 'DECODED';
  readonly payload: FrozenReceiptPayload;
}

export interface ReceiptCodecDecodeResultCorrupt {
  readonly kind: 'CORRUPT';
  readonly reason: ReceiptCodecCorruptionReason;
}

export type ReceiptCodecCorruptionReason =
  | 'INVALID_JSON'
  | 'UNKNOWN_KIND'
  | 'INVALID_FIELD'
  | 'INVALID_INSTANT'
  | 'INVALID_STATUS_CODE_PAIR'
  | 'INVALID_TERMINAL_TIMESTAMPS';

export type ReceiptCodecDecodeResult =
  ReceiptCodecDecodeResultDecoded | ReceiptCodecDecodeResultCorrupt;
