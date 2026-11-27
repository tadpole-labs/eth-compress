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
