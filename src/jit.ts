import { _hexToUint8Array, _normHex, _uint8ArrayToHex } from './utils.ts';

export const DEC_ADDR = '0x00000000000000000000000000000000000000e0';

export type ForwardMode = 'call' | 'delegatecall' | 'staticcall' | 'none';

type Decompressor = {
  bytecode: string;
  calldata: string;
  to: string;
  from?: string;
};

// How many earlier candidates are tried per position when searching for repeats.
const MAX_CHAIN = 32;

// The compressed stream is the request calldata; the code is a small decoder loop compiled
// for this payload, which rebuilds the original calldata from memory offset 0.
// Control byte c:
//   c <  32 * mk : MCOPY c + 3 bytes from the 2-byte memory offset that follows
//   c >= 32 * mk : skip c & 31 bytes, then copy T[c >> 5] literal bytes from the stream
// mk (how much of the control space goes to repeats) and the literal length table T are
// chosen per payload. Output is byte-granular, so nested ABI data that drifts off the
// 32-byte grid costs nothing extra.

const hx = (v: number, bytes = 1) => v.toString(16).padStart(2 * bytes, '0');
const push = (v: number) =>
  v === 0 ? '5f' : v < 256 ? '60' + hx(v) : v < 65536 ? '61' + hx(v, 2) : '62' + hx(v, 3);

type Token = { p: number; n: number; l: number }; // l < 0: repeat of n bytes

// Optimal parse into tokens. skip[i]: byte i is already correct in memory.
const tokenize = (
  skip: Uint8Array,
  last: number,
  lens: number[],
  matchLen: Uint8Array,
  cap: number,
  endCost: number,
): { toks: Token[]; exact: boolean } => {
  const N = skip.length;
  const cost = new Float64Array(N + 1).fill(Infinity);
  const prev = new Int32Array(N + 1);
  const tok = new Int32Array(N + 1);
  cost[0] = 0;
  for (let p = 0; p < N; ++p) {
    const c = cost[p]!;
    if (c === Infinity) continue;
    let run = 0;
    while (run < 31 && p + run < N && skip[p + run]) ++run;
    // a literal starts either right here or after the whole skippable run
    for (let z = 0; z <= run; z += run || 1)
      for (const l of lens) {
        const e = p + z + l;
        if (e <= N && e > p && c + 1 + l < cost[e]!)
          (cost[e] = c + 1 + l), (prev[e] = p), (tok[e] = (z << 8) | l);
      }
    for (let l = Math.min(matchLen[p]!, cap); l >= 3; --l)
      if (c + 3 <= cost[p + l]!) (cost[p + l] = c + 3), (prev[p + l] = p), (tok[p + l] = -1);
  }
  // Ending exactly at N lets the tail reuse the output pointer as the calldata length.
  let e = N,
    best = cost[N]! + 1;
  for (let k = last; k < N; ++k)
    if (cost[k]! + endCost < best) (best = cost[k]! + endCost), (e = k);
  const exact = e === N;
  const toks: Token[] = [];
  for (; e > 0; e = prev[e]!) {
    const p = prev[e]!;
    toks.push(tok[e]! < 0 ? { p, n: e - p, l: -1 } : { p, n: tok[e]! >> 8, l: tok[e]! & 0xff });
  }
  return { toks: toks.reverse(), exact };
};

export const _jitDecompressor = (
  calldata: string,
  to: string,
  from?: string,
  forward: ForwardMode = 'call',
  revert = false,
  clean_env = false,
): Decompressor => {
  const b = _hexToUint8Array(calldata);
  const N = b.length;
  const hex = _uint8ArrayToHex(b);
  const toHex = _normHex(to).padStart(40, '0');
  const fromHex = from ? _normHex(from).padStart(40, '0') : '';
  const skip = new Uint8Array(N);
  for (let i = 0; i < N; ++i) skip[i] = b[i] === 0 ? 1 : 0;

  // Prelude: words that are cheaper to MSTORE up front than to carry as literals.
  // Each write equals the final content of its 32-byte window, so the decoder skips over it.
  let prelude = '';
  const seen = new Set<string>();
  const word = (p: number, value: string) => {
    const key = hex.substr(p * 2, 64);
    if (p > 0xffff || seen.has(key) || prelude.length > 200) return false;
    seen.add(key);
    prelude += value + push(p) + '52';
    skip.fill(1, p, p + 32);
    return true;
  };
  const addressWord = (addr: string, op: string) => {
    for (let at = -1; (at = hex.indexOf('0'.repeat(24) + addr, at + 1)) >= 0; )
      if (at % 2 === 0) return word(at / 2, op);
    return false;
  };
  if (fromHex && !clean_env && forward !== 'none') addressWord(fromHex, '33'); // CALLER
  // the target is pushed once up front and DUPed here and for the forwarding call
  const dupTo = forward !== 'none' && addressWord(toHex, '80');
  for (let p = 0; p + 32 <= N; ++p) {
    if (b[p] !== 0xff || (p && b[p - 1] === 0xff)) continue;
    let ff = 1;
    while (ff < 32 && b[p + ff] === 0xff) ++ff;
    if (ff < 12) continue;
    let inv = '';
    for (let i = p + ff; i < p + 32; ++i) inv += hx(b[i]! ^ 0xff);
    word(p, (ff === 32 ? '5f' : hx(0x5f + 32 - ff) + inv) + '19'); // PUSH ~x NOT
  }
  let last = N;
  while (last > 0 && skip[last - 1]) --last;

  // Longest earlier, non-overlapping repeat at every position (sources within 2 bytes)
  const matchLen = new Uint8Array(N);
  const matchSrc = new Int32Array(N);
  const chains = new Map<number, number[]>();
  for (let p = 0; p + 3 <= N; ++p) {
    const key = b[p]! | (b[p + 1]! << 8) | (b[p + 2]! << 16);
    const chain = chains.get(key);
    if (!chain) {
      if (p < 65536) chains.set(key, [p]);
      continue;
    }
    for (let i = chain.length - 1; i >= 0 && i >= chain.length - MAX_CHAIN; --i) {
      const s = chain[i]!;
      let l = 0;
      while (l < 66 && s + l < p && p + l < N && b[s + l] === b[p + l]) ++l;
      if (l > matchLen[p]!) (matchLen[p] = l), (matchSrc[p] = s);
    }
    if (key && p < 65536) chain.push(p);
  }

  // Unconstrained parse to learn which literal lengths this payload wants
  const endCost = push(N).length / 2;
  const any = Array.from({ length: 33 }, (_, i) => i);
  const hist = new Map<number, number>();
  let repeats = false;
  for (const t of tokenize(skip, last, any, matchLen, 66, endCost).toks) {
    if (t.l < 0) repeats = true;
    else if (t.l > 1) hist.set(t.l, (hist.get(t.l) || 0) + 1);
  }
  const ranked = [...hist].sort((x, y) => y[1] - x[1]).map((x) => x[0]);

  const head = (dupTo ? '73' + toHex : '') + prelude + '5f'; // stack: [to] o
  let best = '',
    bestData = '';
  for (const mk of repeats ? [0, 1, 2] : [0]) {
    // literal lengths, looked up by the decoder from the first bytes of the stream
    const T = [0, 1, ...ranked.slice(0, 6 - mk)];
    const base = 32 * (8 - mk); // control bytes from here up are repeats
    const { toks, exact } = tokenize(skip, last, T, matchLen, mk && 32 * mk + 2, endCost);
    let data = T.map((x) => hx(x)).join('');
    for (const { p, n, l } of toks) {
      if (l < 0) data += hx(base + n - 3) + hx(matchSrc[p]!, 2);
      else data += hx((T.indexOf(l) << 5) | n) + hex.substr((p + n) * 2, l * 2);
    }
    // only the literal path checks for the end of the stream
    if (toks.length && toks[toks.length - 1]!.l < 0) data += '00';

    const loop = head.length / 2 + 2;
    // i = T.length; JUMPDEST; c = byte at i; ++i                           -> i o c
    let code = head + push(T.length) + '5b80355f1a906001019190';
    if (mk)
      code +=
        // c < base: literal
        '8060' +
        hx(base) +
        '1160' +
        hx(code.length / 2 + 27) +
        '57' +
        // MCOPY(o, src, c - base + 3); o += len; i += 2; next token
        ('60' + hx(base - 3) + '900380833560f01c835e0190600201' + '60' + hx(loop) + '565b');
    code +=
      // n = c & 31; l = stream[c >> 5]                                     -> i o n l
      '80601f169060051c355f1a' +
      // o += n; CALLDATACOPY(o, i, l); o += l; i += l; loop while i < CALLDATASIZE -> o i
      ('9101818382378101910136811060' + hx(loop) + '57');
    if (forward === 'none') code += (exact ? '81' : push(N)) + '5f' + (revert ? 'fd' : 'f3');
    else
      code +=
        // retSize, retOffset, argsSize, argsOffset, [value], to, gas
        '5f5f' +
        (exact ? '83' : push(N)) +
        '5f' +
        (forward === 'call' ? '34' : '') +
        (dupTo ? (forward === 'call' ? '87' : '86') : '73' + toHex) +
        ('5a' + (forward === 'call' ? 'f1' : forward === 'delegatecall' ? 'f4' : 'fa')) +
        ('3d5f5f3e3d5f' + (revert ? 'fd' : 'f3'));
    if (!best || code.length + data.length < best.length + bestData.length)
      (best = code), (bestData = data);
  }
  return {
    bytecode: '0x' + best,
    calldata: '0x' + bestData,
    to: DEC_ADDR,
    from: fromHex || undefined,
  };
};
