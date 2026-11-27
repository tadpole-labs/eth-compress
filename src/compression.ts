import { _hexToUint8Array, _normHex, _uint8ArrayToHex } from './utils.ts';

export function flzCompress(data: unknown) {
  var ib = Array.from(_hexToUint8Array(String(data))),
    b = ib.length - 4;
  var ht: number[] = [],
    ob: number[] = [],
    a = 0,
    i = 2,
    o = 0,
    j: number,
    s: number,
    h: number,
    d: number,
    c: number,
    l: number,
    r: number,
    p: number,
    q: number,
    e: number;

  function u24(i: number) {
    return ib[i]! | (ib[++i]! << 8) | (ib[++i]! << 16);
  }

  function hash(x: number) {
    return ((2654435769 * x) >> 19) & 8191;
  }

  function literals(r: number, s: number) {
    while (r >= 32) for (ob[o++] = 31, j = 32; j--; r--) ob[o++] = ib[s++]!;
    if (r) for (ob[o++] = r - 1; r--; ) ob[o++] = ib[s++]!;
  }

  while (i < b - 9) {
    do {
      r = ht[(h = hash((s = u24(i))))] || 0;
      c = (d = (ht[h] = i) - r) < 8192 ? u24(r) : 0x1000000;
    } while (i < b - 9 && i++ && s != c);
    if (i >= b - 9) break;
    if (--i > a) literals(i - a, a);
    for (l = 0, p = r + 3, q = i + 3, e = b - q; l < e; l++) e *= ib[p + l] === ib[q + l] ? 1 : 0;
    i += l;
    for (--d; l > 262; l -= 262) (ob[o++] = 224 + (d >> 8)), (ob[o++] = 253), (ob[o++] = d & 255);
    if (l < 7) (ob[o++] = (l << 5) + (d >> 8)), (ob[o++] = d & 255);
    else (ob[o++] = 224 + (d >> 8)), (ob[o++] = l - 7), (ob[o++] = d & 255);
    ht[hash(u24(i))] = i++;
    ht[hash(u24(i))] = i++;
    a = i;
  }
  literals(b + 4 - a, a);
  return '0x' + _uint8ArrayToHex(ob);
}

export function cdCompress(data: unknown) {
  const hex = _normHex(String(data));
  if (hex.length % 2 !== 0) throw new Error('Hex string length must be a multiple of 2.');
  const ib = _hexToUint8Array(hex);
  const ob: number[] = [];
  let z = 0,
    y = 0;

  // Solady's cdCompress also negates the first 4 output bytes (selector-dispatch guard);
  // our forwarder doesn't need it, so it is omitted here.
  const rle = (v: number, d: number) => ob.push(0x00, d - 1 + v * 0x80);

  for (const c of ib) {
    if (!c) {
      if (y) rle(1, y), (y = 0);
      if (++z === 0x80) rle(0, 0x80), (z = 0);
      continue;
    }
    if (c === 0xff) {
      if (z) rle(0, z), (z = 0);
      if (++y === 0x20) rle(1, 0x20), (y = 0);
      continue;
    }
    if (y) rle(1, y), (y = 0);
    if (z) rle(0, z), (z = 0);
    ob.push(c);
  }
  if (y) rle(1, y);
  if (z) rle(0, z);
  return '0x' + _uint8ArrayToHex(ob);
}
