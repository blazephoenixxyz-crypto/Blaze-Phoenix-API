// =============================================================================
//  USD VALUE — what a token amount is worth in the chain's dollar token,
//  measured by the Quoter on YOUR node. No oracle, no third-party price API.
//
//    prepare → one Multicall3.aggregate3 eth_call (block number, decimals and
//              one Quoter previewPlan per leg of every via; the block number is
//              ArbSys.arbBlockNumber on Arbitrum and Robinhood Chain, whose
//              block.number is the L1 block)
//    decode  → either the value, or the next aggregate3 of the sequence. Every
//              later call is pinned at the block HASH of the first one (EIP-1898,
//              requireCanonical): a pin by number would read whatever block holds
//              that height after a reorg; a hash is one block or an error. Later
//              calls: the vias again when the direct route discovers more (main's
//              second call, split by legs), then the reference ladder (the marginal
//              price), split by legs. Each call holds at most USD_LEGS_PER_CALL =
//              floor(USD_CALL_GAS_BUDGET / USD_PREVIEW_GAS) = 5 previewPlan legs,
//              a via or a rung never split: at most 1 + 4 + 2 calls. request.prior
//              carries every earlier result; each is re-decoded and its block checked.
//              Without the hash no later call runs: discovered vias make the value
//              "not measured"; otherwise the value is the first call's and the
//              marginal fields (unitPrice included) are "not measured".
//
//  The dollar token D is CHAINS[chain].usdc (USDC; USDG on Robinhood Chain) and
//  is treated as 1 USD: the value is "USD (via USDC)", not a dollar price.
//  Each via is a measured netOut (after the 0.28% fee, including price impact):
//    direct  T -> D for A                          value = out
//    via X   T -> X for A, then X -> D for refX    value = floor(outX * outD / refX)
//  The X -> D leg is priced at refX and scaled linearly, so its impact is the
//  impact at refX, not at outX. The value is the MINIMUM over measured vias.
//  A via that reverts, finds no route or nets 0 is "not measured"; when no via
//  is measured the value is "not measured", never 0. Pure: no fetch, no state.
//
//  The unit price is the MARGINAL price: the value of a reference size (the
//  ladder of usdReferenceSizes, the same numbers as the SDK) per whole token,
//  not usdValue / A, which falls with the size of A. impactBps compares the
//  value of A with A at the marginal price; both readings carry the same fee.
// =============================================================================

import { decodeErrorResult, decodeFunctionResult, encodeFunctionData, formatUnits, getAddress, parseAbi, type Hex } from 'viem';
import { BLAZE_ERRORS_ABI, QUOTER_ABI } from '../src/abis/blaze';
import { CHAINS, type SupportedChainId } from '../src/config/chains';
import { MAX_RESULT_HEX, overspends, resolveVersion, routeIsConsistent, type Address, type Preview, type Route } from './codec';

/** Multicall3, same address on every BlazePhoenix chain (eth_getCode checked on all five, 2026-11-20). */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
/** Vias per value, the direct one included. */
export const MAX_VIAS = 8;
export const UINT128_MAX = (1n << 128n) - 1n;
const WAD = 10n ** 18n;

const MC3_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
  'function getBlockNumber() view returns (uint256 blockNumber)',
]);
const ERC20_ABI = parseAbi(['function decimals() view returns (uint8)']);
/** ArbSys precompile: on Arbitrum and Arbitrum Orbit chains `block.number` (and so
 *  Multicall3.getBlockNumber) is the L1 block; arbBlockNumber() is the L2 block that RPC
 *  block tags count, so the reported block and the pinned block are the same number. */
export const ARBSYS: Address = '0x0000000000000000000000000000000000000064';
const ARBSYS_ABI = parseAbi(['function arbBlockNumber() view returns (uint256)']);
/** Chains whose block number is read from ArbSys: Arbitrum One and Robinhood Chain (Orbit). */
export const ARBSYS_BLOCK_CHAINS: readonly number[] = [42161, 4663];
const arbBlock = (chainId: number) => ARBSYS_BLOCK_CHAINS.includes(chainId);

export const USD_BASIS = 'Each via is the netOut the Quoter reports for A in one block: after the 0.28% fee, including price impact; '
  + 'an X -> dollar leg is priced at refX and scaled linearly. The value is the minimum over measured vias; the dollar token counts as 1 USD.';

/** The marginal (unit) price ladder, the same numbers as the SDK: the probe is 1/USD_PROBE_DIVISOR of one
 *  whole token, each rung multiplies it by USD_LADDER_STEP, and a rung is final when it reads at least
 *  USD_LADDER_STEP dollar base units (its rounding is then at most 1/USD_LADDER_STEP of the value). */
export const USD_PROBE_DIVISOR = 10_000n;
export const USD_LADDER_STEP = 1_000n;
export const USD_LADDER_RUNGS = 4;

/** Gas per eth_call: EIP-7825 caps a transaction at 2^24 = 16,777,216 gas (and nodes cap eth_call and
 *  eth_estimateGas alike); the budget keeps 10% of it as headroom. */
export const USD_CALL_GAS_BUDGET = 15_099_494;
/** The largest marginal gas of one Quoter previewPlan leg measured on Base mainnet (17 tokens, block
 *  64498121: AERO at 1e21), the eth_estimateGas of a call with the leg minus the call without it. */
export const USD_PREVIEW_GAS = 2_954_370;
/** previewPlan legs per call, derived: floor(BUDGET / G) = 5. */
export const USD_LEGS_PER_CALL = Math.max(1, Math.floor(USD_CALL_GAS_BUDGET / USD_PREVIEW_GAS));

/** Units (a via, a rung) in order, packed whole into calls of at most USD_LEGS_PER_CALL legs. */
function pack<U>(units: U[], legs: (u: U) => number): U[][] {
  const out: U[][] = [];
  let n = 0;
  for (const u of units) {
    const w = legs(u);
    if (out.length === 0 || n + w > USD_LEGS_PER_CALL) { out.push([]); n = 0; }
    out[out.length - 1].push(u);
    n += w;
  }
  return out;
}

/** The reference sizes for `amountIn` of a token with `tokenDecimals`: 10^dec · STEP^r / PROBE_DIVISOR for
 *  r = 0..RUNGS−1 (multiplied before dividing), each capped at amountIn; sizes that round to 0 are skipped,
 *  duplicates after the cap dropped. Pure. */
export function usdReferenceSizes(tokenDecimals: number, amountIn: bigint): bigint[] {
  if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 255) return [];
  const out: bigint[] = [];
  for (let r = 0; r < USD_LADDER_RUNGS; r++) {
    const raw = (10n ** BigInt(tokenDecimals) * USD_LADDER_STEP ** BigInt(r)) / USD_PROBE_DIVISOR;
    if (raw <= 0n) continue;
    const size = raw < amountIn ? raw : amountIn;
    if (out.length > 0 && out[out.length - 1] === size) break;
    out.push(size);
    if (size === amountIn) break;
  }
  return out;
}

type Via = { path: Address[]; ref?: bigint };
type LegSpec = { tokenIn: Address; tokenOut: Address; amountIn: bigint };
type Fail = { ok: false; status: number; code: string; message: string };
const bad = (code: string, message: string, status = 400): Fail => ({ ok: false, status, code, message });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const HEX_ADDR = /^0x[0-9a-fA-F]{40}$/;
const INT = /^\d{1,78}$/;
const HASH32 = /^0x[0-9a-fA-F]{64}$/;
const HEXDATA = /^0x([0-9a-fA-F]{2})*$/;
/** An EIP-1898 block parameter: that block, and an error rather than another block if it is no longer canonical. */
const pinAt = (blockHash: Hex) => ({ blockHash, requireCanonical: true });

export const dollarLabel = (chainId: number) => (chainId === 4663 ? 'USD (via USDG)' : 'USD (via USDC)');

/** The vias every value starts with: direct, then via WETH (unless T is WETH). T == D has none (identity). */
function defaultVias(chainId: SupportedChainId, token: Address): Via[] {
  const { usdc: d, weth } = CHAINS[chainId];
  if (same(token, d)) return [];
  const direct: Via = { path: [token, d] };
  return same(token, weth) ? [direct] : [direct, { path: [token, weth, d], ref: WAD }];
}

function legsOf(v: Via, amountIn: bigint): LegSpec[] {
  if (v.path.length === 2) return [{ tokenIn: v.path[0], tokenOut: v.path[1], amountIn }];
  return [
    { tokenIn: v.path[0], tokenOut: v.path[1], amountIn },
    { tokenIn: v.path[1], tokenOut: v.path[2], amountIn: v.ref! },
  ];
}

/** The legs one reference rung reads at `size`: T -> D, and T -> WETH unless T is WETH. The WETH -> D leg
 *  of a rung's WETH via is the main WETH via's second leg (1 WETH, same block), read once. */
function ladderLegs(chainId: SupportedChainId, token: Address, sizes: bigint[]): LegSpec[] {
  const { usdc: d, weth } = CHAINS[chainId];
  return sizes.flatMap((size) => [{ tokenIn: token, tokenOut: d, amountIn: size },
    ...(same(token, weth) ? [] : [{ tokenIn: token, tokenOut: weth, amountIn: size }])]);
}

/** A call after stage 1. With route-discovered vias, every via is read again (the second call before the
 *  ladder, split by legs); then the reference ladder, split by legs. Both re-derived, never read from the caller. */
type Part = { reads: 'vias'; vias: Via[] } | { reads: 'ladder'; sizes: bigint[] };

function laterCalls(chainId: SupportedChainId, token: Address, amountIn: bigint, vias: Via[], tokenDecimals: number | null): Part[] {
  const nBase = defaultVias(chainId, token).length;
  if (nBase === 0) return [];
  const value: Part[] = vias.length > nBase ? pack(vias, (v) => v.path.length - 1).map((vs) => ({ reads: 'vias' as const, vias: vs })) : [];
  const perRung = same(token, CHAINS[chainId].weth) ? 1 : 2;
  const sizes = tokenDecimals === null ? [] : usdReferenceSizes(tokenDecimals, amountIn);
  return [...value, ...pack(sizes, () => perRung).map((ss) => ({ reads: 'ladder' as const, sizes: ss }))];
}

const partLegs = (chainId: SupportedChainId, token: Address, amountIn: bigint, p: Part): LegSpec[] =>
  (p.reads === 'vias' ? p.vias.flatMap((v) => legsOf(v, amountIn)) : ladderLegs(chainId, token, p.sizes));

/** Stage 1 and a vias call: block number, decimals, legs. A ladder call: block number, legs. */
function aggregateCall(chainId: SupportedChainId, quoter: Address, token: Address, withDecimals: boolean, legs: LegSpec[]): Hex {
  const d = CHAINS[chainId].usdc;
  const decimals = (target: Address) => ({ target, allowFailure: true, callData: encodeFunctionData({ abi: ERC20_ABI, functionName: 'decimals' }) });
  const calls = [
    // The block the RPC tags count: block.number is the L1 block on Arbitrum chains.
    arbBlock(chainId)
      ? { target: ARBSYS, allowFailure: true, callData: encodeFunctionData({ abi: ARBSYS_ABI, functionName: 'arbBlockNumber' }) }
      : { target: MULTICALL3, allowFailure: true, callData: encodeFunctionData({ abi: MC3_ABI, functionName: 'getBlockNumber' }) },
    // T == D (identity): block + decimals(D) only, no Quoter call; the amount is already in the dollar token.
    ...(!withDecimals ? [] : same(token, d) ? [decimals(d)] : [decimals(token), decimals(d)]),
    ...legs.map((l) => ({
      target: quoter, allowFailure: true,
      callData: encodeFunctionData({ abi: QUOTER_ABI, functionName: 'previewPlan', args: [l.tokenIn, l.tokenOut, l.amountIn] }),
    })),
  ];
  return encodeFunctionData({ abi: MC3_ABI, functionName: 'aggregate3', args: [calls] });
}

const viaJson = (v: Via) => ({ path: v.path, ...(v.ref !== undefined ? { ref: v.ref.toString() } : {}) });

function preparedBody(chainId: SupportedChainId, version: string, quoter: Address, token: Address, amountIn: bigint,
  vias: Via[], stage: number, blockHash?: Hex, blockNumber?: bigint, tokenDecimals?: number | null, prior?: Hex[]) {
  const plan = stage === 1 ? [] : laterCalls(chainId, token, amountIn, vias, tokenDecimals ?? null);
  const part = stage === 1 ? null : plan[stage - 2];
  const data = part === null
    ? aggregateCall(chainId, quoter, token, true, vias.flatMap((v) => legsOf(v, amountIn)))
    : aggregateCall(chainId, quoter, token, part.reads === 'vias', partLegs(chainId, token, amountIn, part));
  const call = { to: MULTICALL3, data };
  const rpcRequest = { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [call, blockHash !== undefined ? pinAt(blockHash) : 'latest'] };
  return {
    ok: true,
    mode: 'usd-prepare',
    stage,
    label: dollarLabel(chainId),
    call: { ...call, function: 'aggregate3', signature: 'aggregate3((address target, bool allowFailure, bytes callData)[] calls)' },
    rpcRequest,
    request: {
      kind: 'usd', stage, chainId, version, token, amountIn: amountIn.toString(), vias: vias.map(viaJson),
      ...(stage > 1 ? { tokenDecimals: tokenDecimals ?? null } : {}),
      ...(blockNumber !== undefined ? { blockNumber: blockNumber.toString() } : {}),
      ...(blockHash !== undefined ? { blockHash } : {}),
      ...(stage > 1 ? { prior: prior ?? [] } : {}),
    },
    decode: { method: 'POST', path: '/api/quote/decode', body: { usd: {
      request: '<the `request` object above, verbatim>', result: '<the eth_call result hex from YOUR node>',
      ...(stage === 1 && blockHash === undefined ? { blockHash: '<the hash of the block this eth_call ran at (optional)>' } : {}),
    } } },
    note: part === null
      ? (blockHash !== undefined
        ? 'Run this eth_call on YOUR node (pinned at blockHash) and decode it. Unless the token is the dollar token, decode returns the next call: '
          + 'the vias the direct route discovers (if any), then the reference ladder of the marginal price (omitted if decimals() fails), each pinned at this block hash.'
        : 'Run this eth_call on YOUR node and decode it. Without a block hash the value comes from this one call and the marginal price is "not measured" (the dollar token itself: 1): '
          + 'its reference ladder runs in later calls pinned at the block hash of this one. To measure it, read the header first (eth_getBlockByNumber), '
          + 'pass its hash as blockHash and run this call there. If the direct route crosses other tokens, the value needs the hash too.')
      : `Call ${stage} of ${plan.length + 1}: ${part.reads === 'vias' ? 'every via again, with the ones the direct route discovered' : 'the reference ladder of the marginal price'}, `
        + 'pinned at the block hash of the first call (requireCanonical); request.prior carries the earlier results. '
        + 'If your node answers an error (the block was reorganised away), start again from stage 1.',
  };
}

/** Prepare the first eth_call of a USD value, at `latest` or pinned at `blockHash`. Pure. */
export function prepareUsd(chainId: SupportedChainId, version: string | null | undefined, token: Address, amountIn: bigint,
  blockHash?: string | null): { ok: true; body: Record<string, unknown> } | Fail {
  const dep = resolveVersion(chainId, version);
  if (!dep.ok) return bad(dep.code, dep.message);
  if (amountIn <= 0n || amountIn > UINT128_MAX) return bad('bad_amount', 'amountIn must be between 1 and 2^128-1 for a USD value');
  if (blockHash != null && !HASH32.test(blockHash)) return bad('bad_request', 'blockHash must be a 32-byte 0x hash');
  const t = getAddress(token);
  const h = blockHash != null ? (blockHash.toLowerCase() as Hex) : undefined;
  return { ok: true, body: preparedBody(chainId, dep.version, dep.contracts.quoter, t, amountIn, defaultVias(chainId, t), 1, h) };
}

type ParsedUsd = { chainId: SupportedChainId; version: string; quoter: Address; token: Address; amountIn: bigint; stage: number; vias: Via[];
  blockNumber?: bigint; blockHash?: Hex; tokenDecimals?: number | null; prior: Hex[]; plan: Part[] };

function parseUsdRequest(raw: unknown): { ok: true; r: ParsedUsd } | Fail {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('bad_request', 'usd.request must be the object the USD prepare returned');
  const r = raw as Record<string, unknown>;
  if (r.kind !== 'usd') return bad('bad_request', 'usd.request.kind must be "usd"');
  // An integer number or a decimal string first: Number() of an object can throw (a null toString), and Number() of
  // true, '0x2105' or ' 8453' would read as a chain.
  if (!(Number.isSafeInteger(r.chainId) || (typeof r.chainId === 'string' && /^\d+$/.test(r.chainId)))) return bad('bad_chain', 'usd.request.chainId is not a BlazePhoenix chain');
  const chainId = Number(r.chainId);
  if (!(chainId in CHAINS)) return bad('bad_chain', 'usd.request.chainId is not a BlazePhoenix chain');
  const cid = chainId as SupportedChainId;
  if (typeof r.version !== 'string') return bad('bad_version', 'usd.request.version missing');
  const dep = resolveVersion(cid, r.version);
  if (!dep.ok || dep.version !== r.version) return bad('bad_version', `usd.request.version ${String(r.version)} is not deployed on chain ${chainId}`);
  if (typeof r.token !== 'string' || !HEX_ADDR.test(r.token)) return bad('bad_token_in', 'usd.request.token must be an address');
  if (typeof r.amountIn !== 'string' || !INT.test(r.amountIn)) return bad('bad_amount', 'usd.request.amountIn must be an integer string');
  const amountIn = BigInt(r.amountIn);
  if (amountIn <= 0n || amountIn > UINT128_MAX) return bad('bad_amount', 'usd.request.amountIn must be between 1 and 2^128-1');
  if (typeof r.stage !== 'number' || !Number.isInteger(r.stage) || r.stage < 1) return bad('bad_request', 'usd.request.stage must be an integer from 1');
  if (r.blockHash !== undefined && (typeof r.blockHash !== 'string' || !HASH32.test(r.blockHash))) return bad('bad_request', 'usd.request.blockHash must be a 32-byte 0x hash');
  const blockHash = typeof r.blockHash === 'string' ? (r.blockHash.toLowerCase() as Hex) : undefined;
  const token = getAddress(r.token);
  const base = defaultVias(cid, token);
  if (r.stage === 1) return { ok: true, r: { chainId: cid, version: dep.version, quoter: dep.contracts.quoter, token, amountIn, stage: 1, vias: base, blockHash, prior: [], plan: [] } };

  // Later calls: the default vias (re-derived, never read from the caller), then the discovered ones, checked;
  // the calls themselves re-derived from them and tokenDecimals (checked against decimals() at decode).
  if (base.length === 0) return bad('bad_request', 'usd.request.stage: the dollar token has no second call');
  const td = r.tokenDecimals;
  if (td !== null && !(typeof td === 'number' && Number.isInteger(td) && td >= 0 && td <= 77)) return bad('bad_request', 'usd.request.tokenDecimals must be an integer 0..77 or null');
  if (!Array.isArray(r.vias) || r.vias.length > MAX_VIAS || r.vias.length < base.length) return bad('bad_request', `usd.request.vias: ${base.length}-${MAX_VIAS} entries`);
  if (typeof r.blockNumber !== 'string' || !INT.test(r.blockNumber)) return bad('bad_request', 'usd.request.blockNumber missing');
  const { usdc: d, weth } = CHAINS[cid];
  const seen = new Set([token, d, weth].map((a) => a.toLowerCase()));
  const vias: Via[] = [...base];
  for (const v of r.vias.slice(base.length) as unknown[]) {
    const p = (v as { path?: unknown })?.path;
    const ref = (v as { ref?: unknown })?.ref;
    if (!Array.isArray(p) || p.length !== 3 || !p.every((a) => typeof a === 'string' && HEX_ADDR.test(a))) return bad('bad_request', 'usd.request.vias: each discovered via is [token, X, dollar]');
    if (!same(p[0], token) || !same(p[2], d) || seen.has((p[1] as string).toLowerCase())) return bad('bad_request', 'usd.request.vias: a discovered via must start at the token, end at the dollar token and add a new X');
    if (typeof ref !== 'string' || !INT.test(ref) || BigInt(ref) === 0n || BigInt(ref) > UINT128_MAX) return bad('bad_request', 'usd.request.vias: ref must be an integer in 1..2^128-1');
    seen.add((p[1] as string).toLowerCase());
    vias.push({ path: [token, getAddress(p[1] as string), d], ref: BigInt(ref) });
  }
  const plan = laterCalls(cid, token, amountIn, vias, td);
  if (r.stage > 1 + plan.length) return bad('bad_request', `usd.request.stage: this value takes ${1 + plan.length} call(s)`);
  const prior = r.prior;
  if (!Array.isArray(prior) || prior.length !== r.stage - 1
    || !prior.every((h) => typeof h === 'string' && HEXDATA.test(h) && h.length <= MAX_RESULT_HEX)) {
    return bad('bad_request', `usd.request.prior: the ${r.stage - 1} earlier result(s), each the 0x hex your node returned`);
  }
  return { ok: true, r: { chainId: cid, version: dep.version, quoter: dep.contracts.quoter, token, amountIn, stage: r.stage, vias,
    blockNumber: BigInt(r.blockNumber), blockHash, tokenDecimals: td, prior: prior as Hex[], plan } };
}

type Res = { success: boolean; returnData: Hex };
type Leg = { out: bigint; route: Route } | { reason: string };

function revertReason(data: Hex): string {
  if (data === '0x') return 'call reverted (no reason)';
  try {
    const e = decodeErrorResult({ abi: BLAZE_ERRORS_ABI, data });
    return `call reverted: ${e.errorName}(${(e.args as readonly unknown[] | undefined)?.join(', ') ?? ''})`;
  } catch {
    return `call reverted (${data.slice(0, 10)})`;
  }
}

function measureLeg(res: Res, spec: LegSpec): Leg {
  if (!res.success) return { reason: revertReason(res.returnData) };
  let pv: Preview;
  try {
    [pv] = decodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlan', data: res.returnData }) as unknown as [Preview];
  } catch {
    return { reason: 'undecodable Quoter result' };
  }
  if (pv.route.hops.length === 0) return { reason: 'empty route' };
  if (!routeIsConsistent(pv.route, spec.tokenIn, spec.tokenOut)) return { reason: 'route does not connect the leg tokens' };
  // The same spend bound as a decoded quote: hop 0 may commit less than the leg amount, never more.
  if (overspends(pv.route, spec.amountIn)) return { reason: 'route spends more than the leg amount' };
  if (pv.netOut === 0n) return { reason: 'netOut is 0' };
  // The Quoter's own verdict: a route it says cannot execute measures nothing, whatever netOut it shows.
  if (!pv.canExecute) return { reason: 'the Quoter says this route cannot execute now' };
  return { out: pv.netOut, route: pv.route };
}

function decimalsOf(res: Res | undefined): number | null {
  if (!res?.success) return null;
  try {
    const d = Number(decodeFunctionResult({ abi: ERC20_ABI, functionName: 'decimals', data: res.returnData }));
    return Number.isInteger(d) && d >= 0 && d <= 77 ? d : null;
  } catch {
    return null;
  }
}

/** The tokens the direct route crosses, in route order, minus T, D, WETH and repeats, each with the amount
 *  of it the route moves (the hop that spends it): that amount is the reference size of its X -> D leg. */
function discoveredVias(route: Route, token: Address, chainId: SupportedChainId, room: number): Via[] {
  const { usdc: d, weth } = CHAINS[chainId];
  const seen = new Set([token, d, weth].map((a) => a.toLowerCase()));
  const out: Via[] = [];
  for (const hop of route.hops) {
    for (const x of [hop.tokenIn, hop.tokenOut]) {
      if (out.length >= room || seen.has(x.toLowerCase())) continue;
      seen.add(x.toLowerCase());
      const spend = route.hops.find((h) => same(h.tokenIn, x));
      if (!spend || spend.amountIn === 0n || spend.amountIn > UINT128_MAX) continue;
      out.push({ path: [token, getAddress(x), d], ref: spend.amountIn });
    }
  }
  return out;
}

/** One via from its leg readings (pure): measured with its value, or not measured with the reason. */
export function viaReading(v: Via, specs: LegSpec[], ms: ({ out: bigint } | { reason: string })[]): { json: Record<string, unknown>; usd: bigint | null } {
  const legJson = specs.map((l, i) => ({
    tokenIn: l.tokenIn, tokenOut: l.tokenOut, amountIn: l.amountIn.toString(),
    ...('out' in ms[i] ? { out: (ms[i] as { out: bigint }).out.toString() } : {}),
  }));
  const scaled = v.ref !== undefined ? { scaledFrom: v.ref.toString() } : {};
  const failed = ms.find((m) => 'reason' in m) as { reason: string } | undefined;
  if (failed) return { json: { path: v.path, status: 'not measured', reason: failed.reason, legs: legJson, ...scaled }, usd: null };
  const outs = ms.map((m) => (m as { out: bigint }).out);
  const usd = outs.length === 1 ? outs[0] : (outs[0] * outs[1]) / v.ref!;
  if (usd === 0n) return { json: { path: v.path, status: 'not measured', reason: 'scaled value is 0', legs: legJson, ...scaled }, usd: null };
  return { json: { path: v.path, status: 'measured', usd: usd.toString(), legs: legJson, ...scaled }, usd };
}

export type UsdRungReading = { amountIn: bigint; vias: { json: Record<string, unknown>; usd: bigint | null }[] };

/** The marginal price, marginal value and impact from readings of one block (pure; the SDK's semantics).
 *  Each rung is the MIN over its measured vias; the chosen rung is the first that read at least
 *  USD_LADDER_STEP, else the highest that measured. The rung sizes must be usdReferenceSizes(tokenDecimals,
 *  amountIn), with tokenDecimals the decimals() read in the same call, or nothing marginal is measured.
 *  `refused` is the decoder's reason not to use the ladder at all. Identity: price 1, no reference. */
export function usdMarginal(r: { identity: boolean; tokenDecimals: number | null; dollarDecimals: number | null; amountIn: bigint;
  usdValue: bigint | null; rungs: UsdRungReading[]; refused?: string }) {
  const rows = r.rungs.map((g) => {
    const got = g.vias.filter((v) => v.usd !== null).map((v) => v.usd as bigint);
    return { amountIn: g.amountIn, usdValue: got.length === 0 ? null : got.reduce((a, b) => (b < a ? b : a)), vias: g.vias.map((v) => v.json) };
  });
  const no = (reason: string) => ({ chosen: null as number | null, final: false, reason });
  const pick = (): { chosen: number | null; final: boolean; reason?: string } => {
    if (r.refused !== undefined) return no(r.refused);
    if (r.tokenDecimals === null) return no("the token's decimals() failed: no reference size");
    const want = usdReferenceSizes(r.tokenDecimals, r.amountIn);
    if (want.length === 0) return no('no reference size for these decimals');
    if (rows.length !== want.length || rows.some((g, i) => g.amountIn !== want[i])) return no('the reference readings are not the reference sizes for these decimals');
    const fin = rows.findIndex((g) => g.usdValue !== null && g.usdValue >= USD_LADDER_STEP);
    if (fin >= 0) return { chosen: fin, final: true };
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].usdValue !== null) return { chosen: i, final: false };
    return no('no reference rung measured');
  };
  const choice = r.identity ? null : pick();
  const ref = r.identity
    ? { size: r.amountIn, usd: r.amountIn }
    : choice!.chosen === null ? null : { size: rows[choice!.chosen].amountIn, usd: rows[choice!.chosen].usdValue! };
  const priceE18 = ref === null || r.tokenDecimals === null || r.dollarDecimals === null
    ? 0n
    : (ref.usd * 10n ** BigInt(r.tokenDecimals + 18)) / (ref.size * 10n ** BigInt(r.dollarDecimals));
  const mv = ref === null ? null : (r.amountIn * ref.usd) / ref.size;
  const marginalUsdValue = mv === null || mv === 0n ? null : mv;
  // impact = 1 − usdValue / (amountIn · ref.usd / ref.size), exact, truncated toward zero
  const impactBps = ref === null || r.usdValue === null
    ? null
    : Number(((r.amountIn * ref.usd - r.usdValue * ref.size) * 10_000n) / (r.amountIn * ref.usd));
  return {
    marginalUnitPrice: priceE18 === 0n ? 'not measured' : formatUnits(priceE18, 18),
    marginalUsdValue: marginalUsdValue === null ? null : marginalUsdValue.toString(),
    marginalUsd: marginalUsdValue === null || r.dollarDecimals === null ? 'not measured' : formatUnits(marginalUsdValue, r.dollarDecimals),
    impactBps,
    reference: choice === null ? null : {
      rungs: rows.map((g) => ({ amountIn: g.amountIn.toString(), usdValue: g.usdValue === null ? null : g.usdValue.toString(), vias: g.vias })),
      ...choice,
    },
  };
}

/** Decode one USD eth_call result: the value, or (stage 1 only) the second call to run. `blockHash` is the
 *  hash of the block the stage-1 call ran at (also read from the request when prepare pinned it). Pure. */
export function decodeUsd(rawReq: unknown, rawResult: unknown, rawBlockHash?: unknown): { ok: true; body: Record<string, unknown> } | Fail {
  const parsed = parseUsdRequest(rawReq);
  if (!parsed.ok) return parsed;
  const q = parsed.r;
  if (rawBlockHash != null && (typeof rawBlockHash !== 'string' || !HASH32.test(rawBlockHash))) return bad('bad_request', 'usd.blockHash must be a 32-byte 0x hash');
  const given = typeof rawBlockHash === 'string' ? (rawBlockHash.toLowerCase() as Hex) : undefined;
  if (given !== undefined && q.blockHash !== undefined && given !== q.blockHash) {
    return bad('bad_request', 'usd.blockHash differs from usd.request.blockHash: decode the call with the hash it ran at');
  }
  const blockHash = q.blockHash ?? given;
  if (typeof rawResult !== 'string' || !HEXDATA.test(rawResult) || rawResult.length > MAX_RESULT_HEX) {
    return bad('bad_result', 'usd.result must be the 0x hex your node returned for the prepared eth_call');
  }
  const identity = same(q.token, CHAINS[q.chainId].usdc);
  const nBase = defaultVias(q.chainId, q.token).length;
  const arb = arbBlock(q.chainId);
  const blockFn = arb ? 'ArbSys.arbBlockNumber' : 'Multicall3.getBlockNumber';
  // Every call so far, each decoded against its re-derived layout: stage 1 (the default vias), then the
  // later calls up to this one. The earlier results come back in request.prior; each must be from the block.
  const hexes = [...q.prior, rawResult as Hex];
  const reads: { results: readonly Res[]; head: number; specs: LegSpec[]; block: bigint }[] = [];
  for (let i = 0; i < hexes.length; i++) {
    const part = i === 0 ? null : q.plan[i - 1];
    const head = part?.reads === 'ladder' ? 1 : identity ? 2 : 3;
    const specs = part === null ? q.vias.slice(0, nBase).flatMap((v) => legsOf(v, q.amountIn)) : partLegs(q.chainId, q.token, q.amountIn, part);
    const what = i === hexes.length - 1 ? 'usd.result' : `usd.request.prior[${i}]`;
    let results: readonly Res[];
    try {
      results = decodeFunctionResult({ abi: MC3_ABI, functionName: 'aggregate3', data: hexes[i] }) as readonly Res[];
    } catch {
      return bad('bad_result', `${what} is not an aggregate3 answer`, 422);
    }
    if (results.length !== head + specs.length) return bad('result_mismatch', `${what} has ${results.length} entries, this request makes ${head + specs.length}`, 422);
    if (!results[0].success) return bad('result_mismatch', `${what}: the block number read (${blockFn}) failed`, 422);
    let block: bigint;
    try {
      block = (arb
        ? decodeFunctionResult({ abi: ARBSYS_ABI, functionName: 'arbBlockNumber', data: results[0].returnData })
        : decodeFunctionResult({ abi: MC3_ABI, functionName: 'getBlockNumber', data: results[0].returnData })) as bigint;
    } catch {
      return bad('result_mismatch', `${what}: ${blockFn} answered no block number`, 422);
    }
    if (q.blockNumber !== undefined && block !== q.blockNumber) {
      return bad('result_mismatch', `${what} is from block ${block}, the call is pinned at ${q.blockNumber}`, 422);
    }
    reads.push({ results, head, specs, block });
  }
  const measuredOf = (i: number) => reads[i].specs.map((l, j) => measureLeg(reads[i].results[reads[i].head + j], l));
  const block = reads[reads.length - 1].block;
  // The value calls: stage 1, or, when the direct route discovered vias, the calls that read every via again.
  const valueIdx = q.vias.length > nBase ? reads.map((_, i) => i).filter((i) => i > 0 && q.plan[i - 1].reads === 'vias') : [0];
  const v0 = reads[valueIdx[0] ?? 0];
  const dD = decimalsOf(v0.results[v0.head - 1]);
  const dT = identity ? dD : decimalsOf(v0.results[1]);
  const d = CHAINS[q.chainId].usdc;
  // No block hash, no later call and no value from it: "not measured" is a result, never a number pin.
  const notMeasured = (reason: string) => ({
    ok: true as const,
    body: {
      ok: true, mode: 'usd', complete: true,
      chainId: q.chainId, version: q.version, label: dollarLabel(q.chainId), dollarToken: d, dollarDecimals: dD,
      token: q.token, amountIn: q.amountIn.toString(), tokenDecimals: dT, blockNumber: block.toString(),
      usdValue: null, usd: 'not measured', unitPrice: 'not measured',
      marginalUnitPrice: 'not measured', marginalUsdValue: null, marginalUsd: 'not measured', impactBps: null, reference: null,
      vias: [], spread: null, reason,
      rpc: { requests: q.stage }, basis: USD_BASIS,
    },
  });
  if (q.stage >= 2 && blockHash === undefined) {
    return notMeasured('no blockHash: this call is not pinned to the block hash of the first, so its readings may come from another block');
  }

  // The discovered vias come from the stage-1 direct route. Re-read at this block, the direct route must cross
  // the same tokens with the same amounts; otherwise the calls ran at different blocks.
  if (q.stage >= 2 && q.vias.length > nBase) {
    const m0 = measuredOf(1)[0];
    const again = 'out' in m0 ? discoveredVias(m0.route, q.token, q.chainId, MAX_VIAS - nBase) : [];
    const key = (vs: Via[]) => vs.map((v) => `${v.path[1].toLowerCase()}:${v.ref}`).join(',');
    if (key(again) !== key(q.vias.slice(nBase))) {
      return bad('result_mismatch', 'usd.result: the direct route at this block does not cross the tokens the first call found, so the calls '
        + 'are from different blocks; start again from stage 1 pinned at a block hash', 422);
    }
  }

  // Stage 1: the later calls (discovered vias, then the reference ladder sized by the decimals read here) all
  // run pinned at this block's hash; without it the value is complete here and the marginal "not measured".
  let refused: string | undefined;
  if (q.stage === 1 && !identity) {
    const direct = measuredOf(0)[0];
    const extra = direct && 'out' in direct ? discoveredVias(direct.route, q.token, q.chainId, MAX_VIAS - q.vias.length) : [];
    if (extra.length > 0 && blockHash === undefined) {
      return notMeasured('no blockHash: the route crosses other tokens and the second call can only be pinned to the block hash of the first; '
        + 'run stage 1 at a block hash and pass it as blockHash');
    }
    const later = laterCalls(q.chainId, q.token, q.amountIn, [...q.vias, ...extra], dT);
    if (later.length > 0 && blockHash !== undefined) {
      const next = preparedBody(q.chainId, q.version, q.quoter, q.token, q.amountIn, [...q.vias, ...extra], 2, blockHash, block, dT, [rawResult as Hex]);
      return { ok: true, body: { ok: true, mode: 'usd', complete: false, blockNumber: block.toString(), next } };
    }
    if (later.length > 0) refused = 'no blockHash: the reference ladder runs in later calls pinned at the block hash of this one; run stage 1 at a block hash (or pass it as blockHash)';
  }
  if (q.stage >= 2 && q.stage < 1 + q.plan.length) {
    const next = preparedBody(q.chainId, q.version, q.quoter, q.token, q.amountIn, q.vias, q.stage + 1, blockHash, block, q.tokenDecimals, [...q.prior, rawResult as Hex]);
    return { ok: true, body: { ok: true, mode: 'usd', complete: false, blockNumber: block.toString(), next } };
  }

  const measured = valueIdx.flatMap(measuredOf);
  const vias: Record<string, unknown>[] = [];
  const values: bigint[] = [];
  if (q.vias.length === 0) {
    values.push(q.amountIn);
    vias.push({ path: [d], status: 'identity', usd: q.amountIn.toString(), legs: [] });
  }
  let k = 0;
  for (const v of q.vias) {
    const vl = legsOf(v, q.amountIn);
    const one = viaReading(v, vl, vl.map(() => measured[k++]));
    vias.push(one.json);
    if (one.usd !== null) values.push(one.usd);
  }
  // The reference ladder: per rung, T -> D and (unless T is WETH) T -> WETH with the value call's WETH -> D
  // leg (measured[2]: direct is leg 0, the WETH via legs 1 and 2), read at the same block hash.
  const { usdc: dollar, weth } = CHAINS[q.chainId];
  const ladIdx = reads.map((_, i) => i).filter((i) => i > 0 && q.plan[i - 1].reads === 'ladder');
  const sizes = ladIdx.flatMap((i) => (q.plan[i - 1] as { sizes: bigint[] }).sizes);
  const lm = ladIdx.flatMap(measuredOf);
  const rungs = sizes.map((size, j) => {
    const at = j * nBase;
    const dv: Via = { path: [q.token, dollar] };
    const rv = [viaReading(dv, legsOf(dv, size), [lm[at]])];
    if (nBase === 2) {
      const wv: Via = { path: [q.token, weth, dollar], ref: WAD };
      rv.push(viaReading(wv, legsOf(wv, size), [lm[at + 1], measured[2]]));
    }
    return { amountIn: size, vias: rv };
  });

  const usdValue = values.length ? values.reduce((a, b) => (b < a ? b : a)) : null;
  const max = values.length ? values.reduce((a, b) => (b > a ? b : a)) : null;
  const spread = values.length >= 2 && usdValue !== null && max !== null
    ? { min: usdValue.toString(), max: max.toString(), diff: (max - usdValue).toString(), bps: (((max - usdValue) * 10_000n) / max).toString() }
    : null;
  const usd = usdValue !== null && dD !== null ? formatUnits(usdValue, dD) : 'not measured';
  // The unit price is the marginal price (never usdValue / amountIn). A request whose tokenDecimals is not the
  // decimals() read in the value call sized its ladder for another token: nothing marginal is measured.
  if (q.stage >= 2 && dT !== null && q.tokenDecimals !== dT) refused = 'usd.request.tokenDecimals is not the decimals() read in this call: the ladder is not sized for this token';
  const marginal = usdMarginal({ identity, tokenDecimals: dT, dollarDecimals: dD, amountIn: q.amountIn, usdValue, rungs, refused });
  return {
    ok: true,
    body: {
      ok: true, mode: 'usd', complete: true,
      chainId: q.chainId, version: q.version, label: dollarLabel(q.chainId), dollarToken: d, dollarDecimals: dD,
      token: q.token, amountIn: q.amountIn.toString(), tokenDecimals: dT, blockNumber: block.toString(),
      usdValue: usdValue === null ? null : usdValue.toString(), usd, unitPrice: marginal.marginalUnitPrice, ...marginal, vias, spread,
      rpc: { requests: q.stage }, basis: USD_BASIS,
    },
  };
}

/** A decoded quote whose request asked for USD values (`usd: true`) also carries the prepared call that
 *  values its output (tokenOut at amountOut). Pure: one more eth_call for the caller's node. */
export function attachUsdOut(rawReq: unknown, body: Record<string, unknown>): Record<string, unknown> {
  const r = rawReq as { usd?: unknown; chainId?: unknown; version?: unknown; tokenOut?: unknown } | undefined;
  if (r?.usd !== true || body.ok !== true || typeof body.amountOut !== 'string' || typeof body.tokenOut !== 'string') return body;
  const p = prepareUsd(Number(body.chainId) as SupportedChainId, String(body.protocolVersion), body.tokenOut as Address, BigInt(body.amountOut));
  return { ...body, usdOut: p.ok ? p.body : { ok: false, code: p.code, error: p.message } };
}
