import { cdCompress, flzCompress } from './compression.ts';
import { flzFwdBytecode, rleFwdBytecode } from './contracts.ts';
import { MIN_BODY_SIZE } from './index.ts';
import { _jitDecompressor, DEC_ADDR, type ForwardMode } from './jit.ts';
import { _normHex } from './utils.ts';

/**
 * Compresses eth_call payload using JIT, FastLZ (FLZ), or calldata RLE (CD) compression.
 * Auto-selects best algorithm if not specified. Only compresses inputs ≥ MIN_BODY_SIZE and when beneficial.
 *
 * Only applies compression to calls that:
 * - have no state overrides
 * - have a target address and calldata
 * - have no other properties (nonce, gas, etc.)
 *
 * @param payload - eth_call RPC payload
 * @param alg - 'jit' | 'flz' | 'cd' | undefined (auto)
 * @returns (un)compressed eth_call payload
 * @pure
 */
//! @__PURE__
export const compress_call = function (
  payload: any,
  alg?: string,
  forward: ForwardMode = 'call',
  revert = false,
  clean_env = false,
): any {
  const { method, params } = payload;
  if (method && method !== 'eth_call') return payload;
  const txObj = params?.[0] || payload;
  const blockParam = params?.[1];
  const overrides = params?.[2];

  // Only plain { to, data, from? } calls without state overrides are eligible.
  if (!txObj?.to || !txObj?.data) return payload;
  if (overrides) for (const _ in overrides) return payload;
  for (const k in txObj) if (k !== 'to' && k !== 'data' && k !== 'from') return payload;

  const { to, from, data: inputData } = txObj;
  const originalSize = inputData.length;
  if (originalSize < MIN_BODY_SIZE) return payload;

  type Candidate = ReturnType<typeof _jitDecompressor>;
  // Everything a candidate adds to the request: code and calldata.
  const size = (c: Candidate) => c.bytecode.length + c.calldata.length;
  let best: Candidate;

  // Auto (no alg) compares JIT/FLZ/CD and keeps the smallest for every size; only an
  // explicit alg or forward:'none' (return mode, JIT-only) skips the comparison.
  if (forward === 'none' || alg === 'jit') {
    best = _jitDecompressor(inputData, to, from, forward, revert, clean_env);
  } else {
    const fwdFrom = from ? _normHex(from) : undefined;
    const fwd = (bytecode: string, calldata: string): Candidate => ({
      bytecode,
      calldata,
      to: DEC_ADDR,
      from: fwdFrom,
    });
    const candidates: Candidate[] = [];
    if (alg === 'flz' || !alg)
      candidates.push(fwd(flzFwdBytecode(to, forward, revert), flzCompress(inputData)));
    if (alg === 'cd' || !alg)
      candidates.push(fwd(rleFwdBytecode(to, forward, revert), cdCompress(inputData)));
    if (!alg) candidates.push(_jitDecompressor(inputData, to, from, forward, revert, clean_env));

    best = candidates.reduce((a, b) => (size(b) < size(a) ? b : a));
  }

  // Skip if not beneficial
  if (size(best) >= originalSize) return payload;

  const compressedTxObj: any = { to: best.to, data: best.calldata };
  if (best.from) compressedTxObj.from = '0x' + best.from;

  return {
    ...payload,
    params: [
      compressedTxObj,
      blockParam,
      {
        ...overrides,
        [best.to]: { code: best.bytecode },
      },
    ],
  };
};
