export const MAX_128_BIT = (1n << 128n) - 1n;
export const MAX_256_BIT = (1n << 256n) - 1n;

export const _normHex = (hex: string): string =>
  (hex.charCodeAt(0) === 48 && (hex.charCodeAt(1) | 32) === 120 ? hex.slice(2) : hex).toLowerCase();

const _hexes = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0')),
  _nibbles = (() => {
    const t = new Int8Array(103).fill(-1);
    for (let i = 0; i < 10; i++) t[48 + i] = i;
    for (let i = 0; i < 6; i++) t[97 + i] = 10 + i;
    return t;
  })();

export const _hexToUint8Array = (hex: string): Uint8Array => {
  const normalized = _normHex(hex);
  const len = normalized.length;
  const bytes = new Uint8Array(len / 2);
  for (let i = 0, j = 0; i < len; i += 2) {
    bytes[j++] = (_nibbles[normalized.charCodeAt(i)] << 4) | _nibbles[normalized.charCodeAt(i + 1)];
  }
  return bytes;
};

export const _uint8ArrayToHex = (bytes: ArrayLike<number>): string => {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += _hexes[bytes[i]]!;
  return hex;
};

export type MemorySegment = number; // (s << 8) | e, both in [0..31]

export type WordStats = [freq: number, firstWordIndex: number, lastWordIndex: number];

export interface MemoryView {
  /** Length of the original (unpadded) payload in bytes. */
  readonly dataLength: number;
  /** Number of 32-byte words in the padded payload. */
  readonly wordCount: number;
  /** Hex string (without 0x) for each 32-byte word. */
  readonly wordHexes: readonly string[];
  readonly wordStats: ReadonlyMap<string, WordStats>;
  /** Non-zero byte runs (packed as (s<<8)|e) of each 32-byte word. */
  readonly segments: readonly MemorySegment[][];
  /** Return the nth 32-byte word (zero-padded on the right if incomplete). */
  getWord(wordIndex: number): Uint8Array;
}

export const initMemoryView = (calldata: string, padding: number): MemoryView => {
  const originalBuf = _hexToUint8Array(calldata);
  const wordCount = Math.ceil((padding + originalBuf.length) / 32);
  const buffer = new Uint8Array(wordCount * 32);
  buffer.set(originalBuf, padding);

  const segments: MemorySegment[][] = new Array(wordCount);
  const wordHexes: string[] = new Array(wordCount);
  const wordStats = new Map<string, WordStats>();

  const getWord = (wordIndex: number) => buffer.subarray(wordIndex << 5, (wordIndex + 1) << 5);

  for (let wordIndex = 0; wordIndex < wordCount; wordIndex++) {
    const word = getWord(wordIndex);

    const wordHex = _uint8ArrayToHex(word);
    wordHexes[wordIndex] = wordHex;
    const existing = wordStats.get(wordHex);
    if (!existing) wordStats.set(wordHex, [1, wordIndex, wordIndex]);
    else existing[0]++, (existing[2] = wordIndex);

    const seg: MemorySegment[] = [];
    for (let i = 0; i < 32; ) {
      while (i < 32 && word[i] === 0) ++i;
      if (i >= 32) break;
      const s = i;
      while (i < 32 && word[i] !== 0) ++i;
      seg.push((s << 8) | (i - 1));
    }
    segments[wordIndex] = seg;
  }

  return { dataLength: originalBuf.length, wordCount, wordHexes, wordStats, segments, getWord };
};
