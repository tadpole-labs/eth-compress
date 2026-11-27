import type { MemorySegment } from './utils.ts';
import { _normHex, _uint8ArrayToHex, initMemoryView, MAX_128_BIT, MAX_256_BIT } from './utils.ts';

const not = (a: bigint): bigint => ~a & MAX_256_BIT;
const or = (a: bigint, b: bigint): bigint => (a | b) & MAX_256_BIT;
const shl = (shift: bigint, value: bigint): bigint => (value << shift) & MAX_256_BIT;
const sigext = (byteSize: bigint, value: bigint): bigint => {
  if (byteSize >= 31n) return value & MAX_256_BIT;
  const bits = Number((byteSize + 1n) * 8n);
  return BigInt.asUintN(256, BigInt.asIntN(bits, value));
};

export const DEC_ADDR = '0x00000000000000000000000000000000000000e0';

export type ForwardMode = 'call' | 'delegatecall' | 'staticcall' | 'none';

const _pad64 = (s: string) => s.padStart(64, '0'),
  _zeroW = _pad64('0'),
  _cdsizeW = _pad64('20'),
  _decW = _pad64('e0'),
  _returnSuffix = '3d5f5f3e3d5ff3',
  _revertSuffix = '3d5f5f3e3d5ffd';

export const _jitDecompressor = function (
  calldata: string,
  to: string,
  from?: string,
  forward: ForwardMode = 'call',
  revert = false,
  clean_env = false,
): { bytecode: string; calldata: string; to: string; from?: string; balance: string } {
  const fromHex = from ? _normHex(from) : null;
  const cleanEnv = clean_env || forward === 'none';

  let padding = 28,
    bestW: string | null = null,
    bestF = 0,
    originalTo = _normHex(to),
    fromAddr = fromHex ? BigInt('0x' + fromHex) : 96n,
    selfbalance = 2n,
    ops: number[] = [],
    data: (Uint8Array | null)[] = [],
    stack: bigint[] = [],
    trackedMemSize = 0,
    mem: bigint[] = [],
    firstPass = true;

  const view = initMemoryView(calldata, padding);
  const { wordCount } = view;

  const decAddr = 224n,
    stackFreq = new Map<bigint, number>(),
    fromW = _pad64(fromHex ?? fromAddr.toString(16)),
    toW = _pad64(originalTo);

  for (const [w, st] of view.wordStats) {
    const f = st[0];
    if (w === _zeroW || w === _cdsizeW || w === _decW || w === fromW || w === toW) continue;
    if (f > bestF) (bestF = f), (bestW = w);
  }
  if (bestW) selfbalance = BigInt('0x' + bestW);

  const getStackIdx = (val: bigint): number => {
    for (let i = stack.length - 1, d = 0; d < 16 && i >= 0; --i, ++d) {
      if (stack[i] === val) return d;
    }
    return -1;
  };

  const pushOp = (op: number, d?: Uint8Array | null) => {
    ops.push(op);
    data.push(d ?? null);
    // Byte offset of next opcode in the final bytecode stream.
    // For PUSHn (0x60..0x7f), add the immediate length (n) as well.
    programCnt += BigInt(1 + (op >= 0x60 && op <= 0x7f ? op - 0x5f : 0));
  };

  const pushS = (v: bigint, freqDelta: number = 1) => {
    stack.push(v);
    if (freqDelta) stackFreq.set(v, (stackFreq.get(v) || 0) + freqDelta);
  };

  const pop2 = (): [bigint, bigint] => [stack.pop()!, stack.pop()!];

  const trackMem = (offset: number, size: number) => {
    trackedMemSize = (offset + size + 31) & ~31;
  };

  let programCnt = 0n;

  const addOp = (op: number, imm?: Uint8Array) => {
    if (op === 0x80) {
      // DUP1
      pushS(stack[stack.length - 1]!, firstPass ? 0 : 1);
    }
    if (op === 0x50) stack.pop();
    if (op === 0x59) pushS(BigInt(trackedMemSize), 0);
    if (op === 0x0b) {
      // SIGNEXTEND
      const [byteSize, val] = pop2();
      pushS(sigext(byteSize, val), 1);
    }
    if (op === 0x19) {
      // NOT
      pushS(not(stack.pop()!), 0);
    }
    if (op === 0x17) {
      // OR
      const [a, b] = pop2();
      pushS(or(a, b), 1);
    }
    if (op === 0x1b) {
      // SHL
      const [shift, val] = pop2();
      pushS(shl(shift, val), 1);
    }
    if ((op >= 0x60 && op <= 0x7f) || op === 0x5f) {
      let v = 0n; // PUSH* and PUSH0
      for (const b of imm || []) v = (v << 8n) | BigInt(b);
      // Cheapest 1-byte source of v, in priority order: seeded environment values,
      // MSIZE, a DUP of a recent stack slot, PC.
      const env = cleanEnv
        ? 0
        : v === selfbalance
          ? 0x47 // SELFBALANCE
          : v === decAddr
            ? 0x30 // ADDRESS
            : v === fromAddr
              ? 0x33 // CALLER
              : v === 32n
                ? 0x36 // CALLDATASIZE
                : 0;
      if (env) return (pushS(v, 0), pushOp(env));
      if (v === BigInt(trackedMemSize) && v != 0n) return (pushS(v, 0), pushOp(0x59));
      const idx = getStackIdx(v);
      if (idx != -1 && op != 0x5f) return (pushS(v, firstPass ? 1 : 0), pushOp(0x80 + idx));
      if (!firstPass && op !== 0x5f && v === programCnt) return (pushS(v, 0), pushOp(0x58));
      if (v === MAX_256_BIT) {
        pushS(v, 0);
        pushOp(0x5f); // PUSH0
        pushOp(0x19); // NOT
        return;
      }
      pushS(v, 1);
      pushOp(op, imm || null);
      return;
    }
    if (op === 0x51) {
      // MLOAD
      pushS(mem[Number(stack.pop()!) >>> 5] ?? 0n, 0);
    }
    if (op === 0x52) {
      // MSTORE
      const [offset, value] = pop2();
      const k = Number(offset);
      mem[k >>> 5] = value & MAX_256_BIT;
      trackMem(k, 32);
    }
    if (op === 0x53) {
      // MSTORE8
      trackMem(Number(pop2()[0]), 1);
    }
    pushOp(op, imm || null);
  };

  const bytesLen = (v: bigint): number => {
    let n = 0;
    for (let t = v; t > 0n; t >>= 8n) ++n;
    return n;
  };

  const pushCost = (v: bigint): number =>
    v === 0n || v === 1n || v === BigInt(trackedMemSize)
      ? 1
      : v === MAX_256_BIT
        ? 2
        : 1 + bytesLen(v);

  const pushN = (value: number | bigint) => {
    const v = typeof value === 'bigint' ? value : BigInt(value);
    if (v > 0n && v === BigInt(trackedMemSize)) return addOp(0x59);
    if (v === 0n) return addOp(0x5f);

    let tmp = v;
    const len = bytesLen(tmp);
    const bytes = new Uint8Array(len);
    for (let i = len - 1; i >= 0; --i) {
      bytes[i] = Number(tmp & 0xffn);
      tmp >>= 8n;
    }
    return addOp(0x5f + len, bytes);
  };

  const pushB = (buf: Uint8Array) => addOp(0x5f + buf.length, buf);

  type PlanStep =
    | { t: 'num'; v: number | bigint }
    | { t: 'bytes'; b: Uint8Array }
    | { t: 'op'; o: number };

  const plan: PlanStep[] = [];

  const emitPushN = (v: number | bigint) => {
    plan.push({ t: 'num', v });
    pushN(v);
  };
  const emitPushB = (b: Uint8Array) => {
    plan.push({ t: 'bytes', b });
    pushB(b);
  };
  const emitOp = (o: number) => {
    plan.push({ t: 'op', o });
    addOp(o);
  };

  const estShlCost = (seg: MemorySegment[]) => {
    let cost = seg.length - 1; // one OR per extra segment
    for (const se of seg) {
      const s = se >>> 8,
        e = se & 0xff;
      cost += 1 + (e - s + 1); // PUSH<n> immediate bytes
      if (e < 31) cost += 3; // PUSH1 shift + SHL
    }
    return cost;
  };

  const emitBestValueForWord = (word: Uint8Array, seg: MemorySegment[]) => {
    const literal = word.subarray(seg[0]! >>> 8);
    let literalVal = 0n;
    for (let i = 0; i < literal.length; i++) literalVal = (literalVal << 8n) | BigInt(literal[i]!);
    const literalCost = pushCost(literalVal);
    const shlCost = estShlCost(seg);
    let bestCost = literalCost;
    let bestEmit: () => void = () => emitPushB(literal);
    // Try NOT: PUSH(~x) NOT
    const notVal = not(literalVal);
    const notCost = pushCost(notVal) + 1;
    if (notCost < bestCost) {
      bestCost = notCost;
      bestEmit = () => {
        emitPushN(notVal);
        emitOp(0x19);
      };
    }

    // Try SIGNEXTEND
    for (let numBytes = 1; numBytes < literal.length; numBytes++) {
      const mask = (1n << BigInt(numBytes * 8)) - 1n;
      const truncated = literalVal & mask;
      const extended = sigext(BigInt(numBytes - 1), truncated);
      if (
        extended === literalVal &&
        (truncated & (1n << BigInt(numBytes * 8 - 1))) !== 0n // must be negative in that width
      ) {
        const signCost = pushCost(truncated) + 3; // PUSH + PUSH1 + SIGNEXTEND
        if (signCost < bestCost) {
          bestCost = signCost;
          bestEmit = () => {
            emitPushN(truncated);
            emitPushN(numBytes - 1);
            emitOp(0x0b);
          };
        }
        break;
      }
    }

    // Try SHL/OR
    if (shlCost < bestCost) {
      bestCost = shlCost;
      bestEmit = () => {
        seg.forEach((se, i) => {
          const s = se >>> 8,
            e = se & 0xff;
          emitPushB(word.subarray(s, e + 1));
          if (e < 31) {
            emitPushN((31 - e) * 8);
            emitOp(0x1b); // SHL
          }
          if (i) emitOp(0x17); // OR
        });
      };
    }
    return { bestCost, bestEmit, literalCost, shlCost };
  };

  let wordIndex = 0;
  while (wordIndex < wordCount) {
    const base = wordIndex * 32;
    const word = view.getWord(wordIndex);
    const seg = view.segments[wordIndex]!;
    if (!seg.length) {
      ++wordIndex;
      continue;
    }

    const wordHex = view.wordHexes[wordIndex]!;
    // Encode Run?
    let nextIndex = wordIndex + 1;
    while (nextIndex < wordCount && view.wordHexes[nextIndex] === wordHex) ++nextIndex;
    const runLen = nextIndex - wordIndex;
    const stats = view.wordStats.get(wordHex)!;

    if (runLen >= 2) {
      const { bestEmit } = emitBestValueForWord(word, seg);
      // First store: keep word value on stack.
      bestEmit(); // push value
      emitOp(0x80); // DUP1 (keep value)
      emitPushN(base); // offset (MSIZE if aligned)
      emitOp(0x52); // MSTORE

      for (let j = 1; j < runLen; j++) {
        emitOp(0x80); // DUP1
        emitOp(0x59); // MSIZE
        emitOp(0x52); // MSTORE
      }
      if (stats[2] < nextIndex) emitOp(0x50); // POP: no later occurrence to DUP for
      wordIndex = nextIndex;
      continue;
    }

    const { literalCost, shlCost, bestCost, bestEmit } = emitBestValueForWord(word, seg);
    // Try MLOAD/MSTORE reuse
    if (literalCost > 8 && wordIndex > stats[1]) {
      const firstOffset = stats[1] * 32;
      if (literalCost > 2 * bytesLen(BigInt(firstOffset)) + 3) {
        emitPushN(firstOffset);
        emitOp(0x51); // MLOAD
        emitPushN(base);
        emitOp(0x52); // MSTORE
        ++wordIndex;
        continue;
      }
    }
    const byte8s = seg.every((se) => se >>> 8 === (se & 0xff));
    const byte8sCost = seg.length * 3; // PUSH1(value), PUSH1(offset), MSTORE8
    if (byte8s && byte8sCost < bestCost && byte8sCost <= shlCost) {
      for (const se of seg) {
        const s = se >>> 8;
        emitPushN(word[s]);
        emitPushN(base + s);
        emitOp(0x53); // MSTORE8
      }
      ++wordIndex;
      continue;
    }
    // Default
    bestEmit();
    emitPushN(base);
    emitOp(0x52); // MSTORE
    ++wordIndex;
  }

  // 2nd pass: preseed dictionary + emit final ops
  ops = [];
  data = [];
  stack = [];
  trackedMemSize = 0;
  mem = [];
  firstPass = false;
  programCnt = 0n;

  const pre: { val: bigint; uses: number; net: number; p: number }[] = [];
  for (const [val, uses] of stackFreq) {
    if (
      uses > 1 &&
      val !== 0n &&
      val !== 32n &&
      val !== selfbalance &&
      val !== decAddr &&
      val !== fromAddr &&
      val <= MAX_128_BIT
    ) {
      const p = pushCost(val);
      const net = uses * (p - 1) - p;
      if (net > 0) pre.push({ val, uses, net, p });
    }
  }

  pre.sort((a, b) => b.net - a.net || b.uses - a.uses || a.p - b.p);
  for (let i = 0; i < 15 && i < pre.length; ++i) pushN(pre[i]!.val);

  for (const step of plan) {
    if (step.t === 'num') pushN(step.v);
    else if (step.t === 'bytes') pushB(step.b);
    else addOp(step.o);
  }

  let suffix = '';
  if (forward === 'none') {
    pushN(view.dataLength);
    pushN(padding);
    addOp(revert ? 0xfd : 0xf3); // REVERT or RETURN the decompressed memory
  } else {
    // Stack: retSize=0, retOffset=0, argsSize, argsOffset
    addOp(0x5f); // PUSH0 (retSize)
    addOp(0x5f); // PUSH0 (retOffset)
    pushN(view.dataLength); // argsSize
    pushN(padding); // argsOffset
    if (forward === 'call') {
      // CALLVALUE PUSH0 CALLDATALOAD GAS CALL
      suffix = '345f355af1';
    } else if (forward === 'delegatecall') {
      // PUSH0 CALLDATALOAD GAS DELEGATECALL (no value param)
      suffix = '5f355af4';
    } else {
      // PUSH0 CALLDATALOAD GAS STATICCALL (no value param)
      suffix = '5f355afa';
    }
    suffix += revert ? _revertSuffix : _returnSuffix;
  }

  let code = '';
  for (let i = 0; i < ops.length; ++i) {
    code += _uint8ArrayToHex([ops[i]!]);
    if (data[i]) code += _uint8ArrayToHex(data[i]!);
  }

  const fromOut = cleanEnv
    ? fromHex
      ? fromHex.padStart(40, '0')
      : undefined
    : fromAddr.toString(16).padStart(40, '0');
  return {
    bytecode: '0x' + code + suffix,
    calldata: '0x' + toW,
    to: DEC_ADDR,
    from: fromOut,
    balance: cleanEnv ? '0' : selfbalance.toString(16),
  };
};
