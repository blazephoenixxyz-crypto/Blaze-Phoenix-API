// Checks that need no network, no key and no build: source checks, then the worker modules
// themselves, transpiled in-process by the TypeScript compiler from devDependencies.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');

let passed = 0;
let failed = 0;
const check = (name, cond) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}`); }
};

// The Exact Pass answers each pool's callback with a revert and never pays, so no
// token moves: it cannot measure a token's own transfer fee or block. The MCP tool
// description must not promise that it does.
const mcp = read('worker/mcp.ts');
check('exact pass: worker/mcp.ts does not promise an execution-grade dry-run',
  !mcp.includes('execution-grade dry-run') && !mcp.includes('including transfer-fee tokens'));
check('exact pass: worker/mcp.ts points to a simulation from the holder',
  /exact:[^\n]*simulate the swap from the holder/.test(mcp));

// Provider keys are injected at deploy time and never committed.
const chains = read('src/config/chains.ts');
check('provider keys are blank in the published source',
  /ALCHEMY_KEYS[^=\n]*=\s*\[\s*\]/.test(chains) || /ALCHEMY_KEYS[^=\n]*=\s*['"]{2}/.test(chains));
check('DRPC key is blank in the published source', /DRPC_KEY[^=\n]*=\s*['"]{2}/.test(chains));

// One integer rule (<= 2^256-1), one body ceiling for REST and /mcp, one block-time table.
const codec = read('worker/codec.ts');
const api = read('worker/quoteApi.ts');
check('integer rule: one shared uint256 check, no 77-digit regex left in quoteApi',
  /export const isUint256Str/.test(codec) && !/\{1,77\}/.test(api) && /isUint256Str\(rawAmt/.test(api));
check('/mcp reads its body through the same capped reader as REST (413)',
  /readJsonBody\(request\)/.test(mcp) && /too_large[^\n]*\n?[^\n]*413|413/.test(mcp));
check('block times: one table, Robinhood 0.104 s, read by the API',
  /4663: 0\.104/.test(read('src/config/blockTime.ts')) && /BLOCK_TIME_SEC/.test(api) && !/4663: 2,/.test(api));
check('exact decode: the envelope carries checks, and 2.x exactOut is a floor within one fee of the bound',
  /checks: exactChecks\(/.test(codec) && /exactOut <= want - protocolFeeOn\(want\)/.test(codec));

// V2 (2.0.0, pending) is not deployed to Ethereum L1; V1 on Ethereum stays live.
const dep = read('src/config/deployments.ts');
const v2 = dep.slice(dep.indexOf("version: '2.0.0'"), dep.indexOf("version: '1.0.0'"));
const v1 = dep.slice(dep.indexOf("version: '1.0.0'"));
check('registry: 2.0.0 carries no chain 1 entry', v2.includes('chains:') && !/^\s*1:\s*[{]/m.test(v2));
check('registry: 1.0.0 still lists chain 1', /^\s*1:\s*[{]/m.test(v1));

// ── Behaviour. Each .ts file is transpiled on its own (types stripped, nothing bundled) into a
// scratch tree and imported, so these checks run the code that ships. fetch is stubbed where a
// path could reach it.
const scratch = join(root, 'node_modules', '.cache', 'api-test');
const emitted = new Map();
function emit(file) {
  const known = emitted.get(file);
  if (known) return known;
  const out = join(scratch, relative(root, file)).replace(/\.ts$/, '.mjs');
  emitted.set(file, out);
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText.replace(/(\bfrom\s*|\bimport\s*\(\s*)(['"])(\.\.?\/[^'"]+)\2/g, (all, lead, q, spec) => {
    const base = resolve(dirname(file), spec);
    const src = [`${base}.ts`, join(base, 'index.ts')].find((p) => existsSync(p));
    return src ? `${lead}${q}${pathToFileURL(emit(src)).href}${q}` : all;
  });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, js);
  return out;
}
const load = (f) => import(pathToFileURL(emit(join(root, f))).href);

try {
  const { encodeFunctionResult, decodeFunctionData } = await import('viem');
  const { CHAINS } = await load('src/config/chains.ts');
  const { DEPLOYMENTS } = await load('src/config/deployments.ts');
  const { QUOTER_ABI, ROUTER_ABI } = await load('src/abis/blaze.ts');
  const { decodeQuote } = await load('worker/codec.ts');
  const { resolveTokenParam, parseQuoteParams, quoteCacheKey, prepareFromParams, handleQuoteFirstParty, BZPX_COMING_SOON,
    handleManifest, handleDeployments, handleDiscovery, handleHealth, handleDecode, parseBatchBody } = await load('worker/quoteApi.ts');
  const { handleBadge, handleSolvencyReport, SOLVENCY_COMING_SOON } = await load('worker/solvency.ts');
  const { handleOpenapi } = await load('worker/openapi.ts');
  const { handleMcp } = await load('worker/mcp.ts');

  // Symbols resolve only to the token they name. `chain.usdc` holds each chain's one dollar
  // asset: USDG on Robinhood Chain, USDC elsewhere. The other symbol does not resolve to it.
  check('symbols: USDC resolves to the dollar asset on Base', resolveTokenParam('USDC', 8453) === CHAINS[8453].usdc);
  check('symbols: USDC does not resolve on Robinhood Chain, whose dollar asset is USDG', resolveTokenParam('USDC', 4663) === undefined);
  check('symbols: USDG resolves to the dollar asset on Robinhood Chain', resolveTokenParam('usdg', 4663) === CHAINS[4663].usdc);
  check('symbols: USDG does not resolve on Base', resolveTokenParam('USDG', 8453) === undefined);
  const rhIn = parseQuoteParams(new URLSearchParams('chain=robinhood&in=USDC&out=WETH&amountIn=1000000'));
  check('symbols: in=USDC on Robinhood Chain -> bad_token_in, naming USDG',
    !rhIn.ok && rhIn.code === 'bad_token_in' && /USDG/.test(rhIn.message));
  const rhOut = parseQuoteParams(new URLSearchParams('chain=robinhood&in=WETH&out=usdc&amountIn=1000000000000000000'));
  check('symbols: out=USDC on Robinhood Chain -> bad_token_out', !rhOut.ok && rhOut.code === 'bad_token_out');
  const rhPrep = prepareFromParams(new URLSearchParams('chain=robinhood&in=USDC&out=WETH&amountIn=1000000'));
  check('symbols: prepare (REST and MCP) points to USDG on Robinhood Chain and lists USDC with that caveat',
    !rhPrep.ok && /USDG/.test(rhPrep.message) && !/USDC and BZPX are built in/.test(rhPrep.message));
  // BZPX: coming soon. No chain resolves the ticker, the refusal says so, and no response
  // carries a BZPX or staking address. Mutants: put `bzpx: '0x…'` and `case 'BZPX'` back in
  // chains.ts/quoteApi.ts (resolve + refusal checks go red); put the staking address back in
  // dex(…) or SITE.token (the response scan goes red); read or name a contract in the badge
  // or the /cli banner (same). The scan needs no address literal: every 0x address a
  // response carries must be one this repo publishes on purpose (registry, weth, dollar
  // asset, fee split, admin, zero, the native sentinel).
  const bzpxSyms = ['BZPX', 'bzpx', ' Bzpx '];
  check('bzpx: the ticker resolves on no chain',
    Object.keys(CHAINS).every((id) => bzpxSyms.every((sym) => resolveTokenParam(sym, Number(id)) === undefined)));
  check('bzpx: no chain config carries a bzpx field or a non-zero staking address',
    Object.values(CHAINS).every((c) => !('bzpx' in c) && /^0x0{40}$/.test(c.contracts.staking)));
  const allChains = Object.keys(CHAINS);
  const bzIns = allChains.map((id) => parseQuoteParams(new URLSearchParams(`chain=${id}&in=BZPX&out=WETH&amountIn=1000`)));
  const bzOuts = allChains.map((id) => parseQuoteParams(new URLSearchParams(`chain=${id}&in=WETH&out=bzpx&amountIn=1000`)));
  const bzPrep = prepareFromParams(new URLSearchParams(`chain=${allChains[0]}&in=BZPX&out=WETH&amountIn=1000`));
  check('bzpx: in=BZPX -> bad_token_in with the coming-soon refusal, on every chain',
    bzIns.length >= 5 && bzIns.every((r) => !r.ok && r.code === 'bad_token_in' && r.message.includes(BZPX_COMING_SOON)));
  check('bzpx: out=BZPX -> bad_token_out with the coming-soon refusal, on every chain',
    bzOuts.every((r) => !r.ok && r.code === 'bad_token_out' && r.message.includes(BZPX_COMING_SOON)));
  check('bzpx: prepare (REST and MCP) carries the refusal and no longer lists BZPX as built in',
    !bzPrep.ok && bzPrep.message.includes(BZPX_COMING_SOON) && !/and BZPX are built in/.test(bzPrep.message));
  const badgeRes = await handleBadge();
  const badge = await badgeRes.clone().json();
  check('solvency: /api/badge answers coming_soon fail-closed (no verdict, no read time)',
    badgeRes.status === 200 && badge.status === 'coming_soon' && badge.message === SOLVENCY_COMING_SOON
    && badge.color === 'lightgrey' && badge.readAtMs === null && !/isSolvent|true|false/.test(badge.message));
  const solvRes = await handleSolvencyReport();
  const solvHtml = await solvRes.clone().text();
  check('solvency: /solvency says proof-of-solvency is coming soon', solvRes.status === 200 && solvHtml.includes(SOLVENCY_COMING_SOON));
  const noNet = /\b(base|basescan|ethereum|optimism|arbitrum|robinhood|8453)\b/i;
  check('solvency: badge and page name no contract and no network',
    [JSON.stringify(badge), solvHtml].every((t) => !/0x[0-9a-fA-F]{40}/.test(t) && !noNet.test(t.replace('blazephoenix.xyz', ''))));
  const mcpList = await handleMcp(new Request('https://x/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }));
  const { default: worker } = await load('worker/index.ts');
  const cliRes = await worker.fetch(new Request('https://blazephoenix.xyz/cli'), {}, { waitUntil() {} });
  const bodies = [handleManifest(), handleDeployments(), handleDiscovery(), handleHealth(), handleOpenapi(),
    badgeRes, solvRes, mcpList, cliRes, bzPrep.message].map((r) => (typeof r === 'string' ? r : r.text()));
  const served = (await Promise.all(bodies)).join('\n').toLowerCase();
  // Fee is emitted by the 1.x Router live on chain and by the 2.x Router source alike, so the manifest
  // scopes it to no generation, as Swap. mutant: put back versions: '2.x' on events.Fee -> red.
  const manifestEvents = (await handleManifest().json()).events;
  check('manifest: events.Fee is not scoped to 2.x (the live 1.x Router emits it too)',
    !!manifestEvents?.Fee?.topic0 && !('versions' in manifestEvents.Fee));
  const { SITE } = await load('src/config/site.ts');
  const published = new Set([
    '0x' + '0'.repeat(40), '0x' + 'e'.repeat(40), SITE.protocol.admin, ...SITE.protocol.feeSplit.map((f) => f.address),
    ...Object.values(CHAINS).flatMap((c) => [c.weth, c.usdc]),
    ...DEPLOYMENTS.versions.flatMap((d) => Object.values(d.chains).flatMap((e) => Object.values(e))),
  ].filter((a) => typeof a === 'string').map((a) => a.toLowerCase()));
  const strays = [...new Set(served.match(/0x[0-9a-f]{40}(?![0-9a-f])/g) ?? [])].filter((a) => !published.has(a));
  check(`bzpx: every address a response carries is a published one, so none is a BZPX or staking address (${strays.join(', ') || 'none stray'})`,
    served.length > 1000 && cliRes.status === 200 && strays.length === 0
    && !/"bzpx"\s*:\s*"0x/.test(served) && !/"token"\s*:\s*\{[^}]*"address"/.test(served));
  check('solvency: no served text calls the badge or the solvency report live',
    !/live isSolvent|live proof-of-solvency|live staking|solvency-live|solvency on your own rpc/.test(served)
    && /proof-of-solvency: coming soon \(html page/.test(served));
  check('bzpx: no chain config or SITE.token carries a bzpx field or a token address',
    !/bzpx\??:\s*['"`]?0x/i.test(read('src/config/chains.ts')) && !('address' in SITE.token) && !('chain' in SITE.token));
  // The first-party quote looks unknown tickers up by name. USDC on Robinhood Chain is answered
  // on the spot: nothing is fetched, neither a symbol lookup nor a read.
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (input) => { fetched.push(String(input?.url ?? input)); return new Response('{}', { status: 503 }); };
  try {
    const fp = await handleQuoteFirstParty(new URL('https://blazephoenix.xyz/api/quote?chain=robinhood&in=USDC&out=WETH&amountIn=1000000'));
    const body = await fp.json();
    check('symbols: first-party quote of USDC on Robinhood Chain -> 400 bad_token_in, nothing fetched',
      fp.status === 400 && body.code === 'bad_token_in' && fetched.length === 0);
  } finally {
    globalThis.fetch = realFetch;
  }

  // A preview's numbers are the Quoter's own derivation from its route (`_pack`): grossOut is
  // route.totalOut, the protocol fee and the safety buffer come off it, netOut is what is left,
  // hops and legs count the route, and the route adds up hop by hop. Decode holds all of it.
  const ZERO = '0x0000000000000000000000000000000000000000';
  const AUX = `0x${'0'.repeat(64)}`;
  const ONE = 10n ** 18n;
  const BPS = 10_000n;
  const base = CHAINS[8453];
  // A leg, positional: (venue, hooks, kind, fee, tickSpacing, zeroForOne, stable, amountIn, expectedOut, auxId).
  const leg = (i, amountIn, expectedOut) => [`0x${'0'.repeat(39)}${i}`, ZERO, 1, 500, 10, true, false, amountIn, expectedOut, AUX];
  /** One hop WETH -> USDC on Base over these leg outputs, 1 WETH split across them. */
  const oneHop = (outs, floor) => {
    const n = BigInt(outs.length);
    const total = outs.reduce((s, x) => s + x, 0n);
    const legs = outs.map((o, i) => leg(i + 1, i === 0 ? ONE - (ONE / n) * (n - 1n) : ONE / n, o));
    return {
      hops: [{ tokenIn: base.weth, tokenOut: base.usdc, amountIn: ONE, expectedOut: total, legs }],
      totalOut: total, singleOut: outs[0], singleOutFloor: floor,
      expectedImpactBps: 3n, confidenceWad: 0n, estGas: 420_000n, hasSurplus: false, isV4Bundle: false,
    };
  };
  const legsIn = (r) => r.hops.reduce((s, h) => s + BigInt(h.legs.length), 0n);
  const bufferBps = (r) => { const n = legsIn(r); return n > 2n ? (n - 2n < 10n ? n - 2n : 10n) : 0n; };
  const down = (x) => x / BPS; // 1.x rounds the fee and the buffer down
  const up = (x) => (x + BPS - 1n) / BPS; // 2.x rounds them up
  const feeOf = (gross, round, charges = 1) => { let a = gross; for (let c = 0; c < charges; c++) a -= round(a * 28n); return gross - a; };
  const derive = (gross, fee, r, round) => {
    const after = gross - fee;
    const safetyBuffer = round(after * bufferBps(r));
    return { grossOut: gross, protocolFee: fee, safetyBuffer, netOut: after > safetyBuffer ? after - safetyBuffer : 0n };
  };
  const pack = (r, round, charges = 1) => derive(r.totalOut, feeOf(r.totalOut, round, charges), r, round);
  const preview = (r, scalars, userMinOut = 0n) => {
    const eff = userMinOut > r.singleOutFloor ? userMinOut : r.singleOutFloor;
    return {
      route: r, ...scalars, ironFloor: r.singleOutFloor, userMinOut, effectiveMinOut: eff, estGas: r.estGas,
      hops: BigInt(r.hops.length), legs: legsIn(r), topology: 0, bridgeUsed: ZERO, canExecute: scalars.netOut > 0n && scalars.netOut >= eff,
    };
  };
  const req1 = { chainId: 8453, version: '1.0.0', fn: 'previewPlan', tokenIn: base.weth, tokenOut: base.usdc, amountIn: ONE.toString(), nativeIn: false, nativeOut: false };
  const decode = (pv, req = req1) => decodeQuote(req, encodeFunctionResult({ abi: QUOTER_ABI, functionName: req.fn, result: [pv, pv.route, false] }));
  const refused = (pv, why, req = req1) => { const d = decode(pv, req); return !d.ok && d.code === 'result_mismatch' && why.test(d.message); };

  // Totals measured on the live Base 1.0.0 Quoter, previewPlan(WETH, USDC, 1e18), 28 Oct 2026:
  // one hop, five legs, totalOut 2317447406 -> protocolFee 6488852, safetyBuffer 693287, netOut 2310265267.
  const live = oneHop([927_000_000n, 695_200_000n, 347_600_000n, 231_700_000n, 115_947_406n], 2_280_000_000n);
  const T = live.totalOut;
  const honest = preview(live, pack(live, down));
  check('preview: the 1.x derivation reproduces the measured Base answer',
    T === 2_317_447_406n && honest.protocolFee === 6_488_852n && honest.safetyBuffer === 693_287n && honest.netOut === 2_310_265_267n);
  const ok1 = decode(honest);
  check('preview: the Quoter\'s own answer decodes, amountOut = netOut', ok1.ok && ok1.body.amountOut === '2310265267');
  const small = oneHop([200_000n, 150_000n, 75_000n, 50_000n, 25_000n], 450_000n);
  const claimed = { ...preview(small, pack(small, down)), grossOut: 999_999n, protocolFee: 1n, netOut: 951_000n };
  check('preview: a route totalling 500000 under scalars of 999999 gross, fee 1, 951000 net -> result_mismatch',
    refused(claimed, /grossOut/));
  check('preview: grossOut other than route.totalOut -> result_mismatch',
    refused(preview(live, derive(2n * T, feeOf(2n * T, down), live, down)), /grossOut is not/));
  check('preview: protocolFee other than the fee on grossOut -> result_mismatch', refused(preview(live, derive(T, 1n, live, down)), /protocolFee/));
  check('preview: safetyBuffer other than the route\'s buffer -> result_mismatch',
    refused({ ...honest, safetyBuffer: 0n, netOut: T - honest.protocolFee }, /safetyBuffer/));
  check('preview: netOut other than grossOut less fee and buffer -> result_mismatch', refused({ ...honest, netOut: honest.netOut + 1_000n }, /netOut is not/));
  check('preview: hops or legs other than the route\'s counts -> result_mismatch',
    refused({ ...honest, hops: 2n }, /hops/) && refused({ ...honest, legs: 4n }, /legs are not/));
  const legOff = structuredClone(live);
  legOff.hops[0].legs[1][8] += 1n;
  check('preview: a hop output that is not the sum of its legs -> result_mismatch', refused(preview(legOff, pack(legOff, down)), /sum of its legs/));
  const totalOff = { ...live, totalOut: T + 1_000n };
  check('preview: a totalOut that is not the last hop output -> result_mismatch', refused(preview(totalOff, pack(totalOff, down)), /last hop/));
  // mutant: drop the routeIsConsistent test in previewMismatches -> a WETH->USDC preview answers a request for another pair
  check('input: preview whose route does not connect the requested tokenIn -> tokenOut -> result_mismatch 422',
    refused(honest, /does not connect/, { ...req1, tokenOut: base.weth }) && refused(honest, /does not connect/, { ...req1, tokenIn: base.usdc, tokenOut: base.weth }) && decode(honest, req1).ok);
  // mutant: drop the hops.length > 0 guard -> the Quoter's empty no-route preview turns into result_mismatch
  { const e = { hops: [], totalOut: 0n, singleOut: 0n, singleOutFloor: 0n, expectedImpactBps: 0n, confidenceWad: 0n, estGas: 0n, hasSurplus: false, isV4Bundle: false };
    const d = decode(preview(e, { grossOut: 0n, protocolFee: 0n, safetyBuffer: 0n, netOut: 0n }));
    check('input: preview with an empty route still decodes, verdict blocked', d.ok && d.body.checks.verdict === 'blocked'); }
  // The exact pass holds the same sums (previewPlanExact returns the route and, on 1.x, its total).
  const exact = (r) => decodeQuote({ ...req1, fn: 'previewPlanExact' },
    encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlanExact', result: [{ ...r, singleOut: r.totalOut }, r.totalOut] }));
  const xOk = exact(live);
  const xOff = exact(legOff);
  check('exact: the route decodes on the exact pass, and not with a hop output off the sum of its legs',
    xOk.ok && !xOff.ok && xOff.code === 'result_mismatch' && /sum of its legs/.test(xOff.message));

  // Calldata is emitted only for a preview prepared with a recipient AND a non-zero userMinOut
  // (decode is pure: a minimum derived from the answer alone protects nothing). The minimum in
  // the calldata is the greatest of userMinOut, netOut less slippage and the on-chain floor,
  // and exact mode never emits calldata. Documented in README, llms.txt and the OpenAPI.
  const NOW = 1_800_000_000;
  const rcpt = '0x00000000000000000000000000000000000000b1';
  const txReq = (bps, umo) => ({ ...req1, ...(umo ? { fn: 'previewPlanWithMinOut', userMinOut: umo.toString() } : {}), recipient: rcpt, slippageBps: bps, deadline: String(NOW + 120) });
  const decodeTx = (umo, bps = 50) => {
    const r = txReq(bps, umo);
    const pv = preview(live, pack(live, down), umo ?? 0n);
    return decodeQuote(r, encodeFunctionResult({ abi: QUOTER_ABI, functionName: r.fn, result: [pv, pv.route, false] }), NOW);
  };
  const noUmo = decodeTx(undefined);
  check('calldata: a recipient without userMinOut emits no tx and answers txError min_required',
    noUmo.ok && noUmo.body.tx === undefined && noUmo.body.minOut === undefined && noUmo.body.txError?.code === 'min_required');
  const netMinusSlip = 2_310_265_267n - (2_310_265_267n * 50n) / 10_000n;
  const mAbove = decodeTx(2_300_000_000n);
  check('calldata: userMinOut above netOut less slippage -> tx minOut is userMinOut',
    mAbove.ok && mAbove.body.tx !== undefined && mAbove.body.minOut === '2300000000');
  // The decode's min_above_quote is the Quoter's own: previewPlanWithMinOut carries userMinOut into
  // effectiveMinOut, so a userMinOut above netOut is an answer that cannot execute (no tx), and an
  // "executable" one under its own minimum is not the Quoter's answer (422).
  // mutant: drop the "executable below its own minimum" check -> the forged answer gets a tx
  {
    const umo = 2_310_265_268n; // netOut + 1
    const r = txReq(50, umo);
    const pvNo = { ...preview(live, pack(live, down), umo), canExecute: false };
    const pvYes = { ...pvNo, canExecute: true };
    const enc = (pv) => encodeFunctionResult({ abi: QUOTER_ABI, functionName: r.fn, result: [pv, pv.route, false] });
    const no = decodeQuote(r, enc(pvNo), NOW);
    const yes = decodeQuote(r, enc(pvYes), NOW);
    check('calldata: decode, userMinOut = netOut + 1 -> the Quoter says not executable, no tx',
      pvNo.netOut === umo - 1n && no.ok && no.body.tx === undefined && no.body.txError?.code === 'not_executable');
    check('calldata: decode, userMinOut = netOut + 1 forged executable -> 422, no tx',
      !yes.ok && yes.code === 'result_mismatch' && /below its own minimum/.test(yes.message));
  }
  const mBelow = decodeTx(2_290_000_000n);
  check('calldata: userMinOut below netOut less slippage -> tx minOut is netOut less slippage',
    mBelow.ok && mBelow.body.tx !== undefined && mBelow.body.minOut === netMinusSlip.toString());
  const mFloor = decodeTx(1n, 5000);
  check('calldata: slippage and userMinOut both under the on-chain floor -> tx minOut is the floor',
    mFloor.ok && mFloor.body.tx !== undefined && mFloor.body.minOut === live.singleOutFloor.toString());
  const xTx = decodeQuote({ ...req1, fn: 'previewPlanExact', userMinOut: '2290000000', recipient: rcpt, slippageBps: 50, deadline: String(NOW + 120) },
    encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlanExact', result: [{ ...live, singleOut: live.totalOut }, live.totalOut] }), NOW);
  check('calldata: exact mode with a recipient and userMinOut emits no tx', xTx.ok && xTx.body.mode === 'exact' && xTx.body.tx === undefined);
  // Deadline window: decode emits calldata only for now < deadline <= now + 3600, the window
  // prepare allows (deadlineSec 10-3600) and the one the Hermes plugin enforces (bp.py:573).
  {
    const decodeAt = (dl, now = NOW) => {
      const r = { ...txReq(50, 2_300_000_000n), deadline: String(dl) };
      const pv = preview(live, pack(live, down), 2_300_000_000n);
      return decodeQuote(r, encodeFunctionResult({ abi: QUOTER_ABI, functionName: r.fn, result: [pv, pv.route, false] }), now);
    };
    const emits = (d) => d.ok && d.body.tx !== undefined && d.body.txError === undefined;
    const refuses = (d, code) => d.ok && d.body.tx === undefined && d.body.minOut === undefined && d.body.txError?.code === code;
    // mutant: ceiling made exclusive (deadline >= now + 3600 refused) -> the widest deadline prepare hands out is refused
    check('deadline: now + 3600 (the widest prepare emits) -> tx', emits(decodeAt(NOW + 3_600)));
    check('deadline: now + 1 -> tx', emits(decodeAt(NOW + 1)));
    // mutant: no ceiling in decode -> calldata valid for years is emitted
    check('deadline: now + 3601 -> no tx, txError deadline_too_far', refuses(decodeAt(NOW + 3_601), 'deadline_too_far'));
    check('deadline: 2^256-1 -> no tx, txError deadline_too_far', refuses(decodeAt((1n << 256n) - 1n), 'deadline_too_far'));
    // mutant: floor made inclusive (deadline >= now accepted) -> an expiring deadline is emitted
    check('deadline: now and now - 1 -> no tx, txError deadline_passed',
      refuses(decodeAt(NOW), 'deadline_passed') && refuses(decodeAt(NOW - 1), 'deadline_passed'));
    // mutant: the MCP decode_quote stops going through decodeQuote's window -> red
    const { callTool: mcpDl } = await load('worker/mcp.ts');
    const pvM = preview(live, pack(live, down), 2_300_000_000n);
    const viaMcp = mcpDl('decode_quote', { request: { ...txReq(50, 2_300_000_000n), deadline: String(Math.floor(Date.now() / 1000) + 3_600 + 600) },
      result: encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlanWithMinOut', result: [pvM, pvM.route, false] }) });
    check('deadline: MCP decode_quote refuses a deadline beyond now + 3600 the same way',
      !viaMcp.isError && viaMcp.body.tx === undefined && viaMcp.body.txError?.code === 'deadline_too_far');
  }
  // Base Builder Code (ERC-8021): the Router call on Base ends with the suffix; the swap
  // arguments decode unchanged in front of it; no other chain carries it.
  const SUFFIX = '62635f72723766756131620b0080218021802180218021802180218021';
  check('builder code: the decoded tx on Base ends with the ERC-8021 suffix', mAbove.body.tx.data.endsWith(SUFFIX));
  check('builder code: the swap arguments decode unchanged in front of the suffix',
    decodeFunctionData({ abi: ROUTER_ABI, data: mAbove.body.tx.data }).args[2] === 2_300_000_000n);
  // mutant: drop recipient from the tx spread in decodeQuote -> the body hides who the calldata pays (5874)
  check('calldata: a decoded tx comes with the recipient it pays, the one in its calldata',
    mAbove.body.recipient?.toLowerCase() === rcpt.toLowerCase()
    && decodeFunctionData({ abi: ROUTER_ABI, data: mAbove.body.tx.data }).args[3] === mAbove.body.recipient
    && noUmo.body.recipient === undefined);
  {
    const { withBuilderCode } = await load('src/lib/builderCode.ts');
    const t = { to: rcpt, data: '0xabcd', value: '0' };
    check('builder code: Base only (Arbitrum and Robinhood calls stay unchanged)',
      withBuilderCode(8453, t).data === `0xabcd${SUFFIX}` && withBuilderCode(42161, t) === t && withBuilderCode(4663, t) === t);
  }

  // The first-party quote (the site's bot, our own RPC) emits swapExactIn calldata when given a
  // recipient: same rule as the decode — max(userMinOut, netOut less slippageBps (default 50),
  // never under effectiveMinOut). Its node answer is mocked here, then fetch is restored.
  {
    const USER = '0x00000000000000000000000000000000000000b0';
    const FLOOR = honest.netOut - (honest.netOut * 50n) / BPS;
    const fpAt = async (qs, pv = honest) => {
      let rpcCalls = 0;
      globalThis.fetch = async () => {
        rpcCalls++;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1,
          result: encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlan', result: [pv, live, false] }) }), { status: 200 });
      };
      try {
        const b = await (await handleQuoteFirstParty(new URL(`https://blazephoenix.xyz/api/quote?chain=base&in=${base.weth}&out=${base.usdc}&amountIn=${ONE}${qs}`))).json();
        return { b, rpcCalls, min: b?.tx ? decodeFunctionData({ abi: ROUTER_ABI, data: b.tx.data }).args[2] : undefined };
      } finally {
        globalThis.fetch = realFetch;
      }
    };
    check('first-party quote: the floor sits between effectiveMinOut and netOut (fixture sanity)',
      honest.effectiveMinOut < FLOOR && FLOOR < honest.netOut && honest.canExecute);
    const fp0 = await fpAt('');
    check('first-party quote: no recipient -> quote from one RPC call, no tx', fp0.b.ok === true && fp0.rpcCalls === 1 && fp0.b.tx === undefined);
    const fpR = `&recipient=${USER}`;
    check('first-party quote: the tx on Base carries the builder code suffix',
      (await fpAt(fpR)).b.tx?.data.endsWith('62635f72723766756131620b0080218021802180218021802180218021') === true);
    check('first-party quote: recipient, no userMinOut/slippageBps -> signs the 50 bps floor', (await fpAt(fpR)).min === FLOOR);
    check('first-party quote: userMinOut=1 -> signs the floor, not 1', (await fpAt(`${fpR}&userMinOut=1`)).min === FLOOR);
    check('first-party quote: userMinOut = floor - 1 -> signs the floor', (await fpAt(`${fpR}&userMinOut=${FLOOR - 1n}`)).min === FLOOR);
    check('first-party quote: userMinOut = floor + 1 -> signs userMinOut (the caller\'s minimum is kept)',
      (await fpAt(`${fpR}&userMinOut=${FLOOR + 1n}`)).min === FLOOR + 1n);
    check('first-party quote: slippageBps=0 -> signs netOut', (await fpAt(`${fpR}&slippageBps=0`)).min === honest.netOut);
    // The first-party exact quote on 1.x: the Quoter returns the gross dry-run total; amountOut is net
    // of the fee, as on the decode (one producer, exactNetOut).
    // mutant: amountOut: exactOut.toString() in execQuote -> the 1.x gross total is published as net
    {
      globalThis.fetch = async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1,
        result: encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlanExact', result: [{ ...live, singleOut: live.totalOut }, live.totalOut] }) }), { status: 200 });
      try {
        const bx = await (await handleQuoteFirstParty(new URL(`https://blazephoenix.xyz/api/quote?chain=base&in=${base.weth}&out=${base.usdc}&amountIn=${ONE}&exact=1`))).json();
        const dx = decodeQuote({ ...req1, fn: 'previewPlanExact' },
          encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlanExact', result: [{ ...live, singleOut: live.totalOut }, live.totalOut] }));
        check('first-party exact 1.x: amountOut is the gross total less the fee, the decode\'s own figure',
          bx.ok === true && bx.mode === 'exact' && bx.amountOut === (T - feeOf(T, up)).toString() && dx.ok && bx.amountOut === dx.body.amountOut);
      } finally {
        globalThis.fetch = realFetch;
      }
    }
    check('first-party quote: slippageBps=200 -> signs effectiveMinOut (never under it)',
      (await fpAt(`${fpR}&slippageBps=200`)).min === honest.effectiveMinOut);
    // A userMinOut the quote does not reach (SDK min_above_exact, ceiling = the preview's netOut:
    // the first-party path calls previewPlan, which never sees userMinOut) emits no tx.
    // mutant: ceiling netOut + 1 (or no gate) -> netOut + 1 is signed
    const above = await fpAt(`${fpR}&userMinOut=${honest.netOut + 1n}`);
    check('first-party quote: userMinOut = netOut + 1 -> no tx, txError min_above_quote',
      above.b.ok === true && above.b.tx === undefined && above.b.txError?.code === 'min_above_quote');
    // mutant: userMinOut >= netOut refused -> the quote's own netOut is not signed
    check('first-party quote: userMinOut = netOut -> signs netOut (the ceiling is inclusive)',
      (await fpAt(`${fpR}&userMinOut=${honest.netOut}`)).min === honest.netOut);
    // A faulty node: an executable preview whose effectiveMinOut sits above its netOut. The floor the
    // site signs is that effectiveMinOut; a userMinOut between netOut and it is not above the floor.
    // mutant: drop the floor clause -> refused
    const odd = { ...honest, effectiveMinOut: honest.netOut + 10n };
    check('first-party quote: userMinOut above netOut but not above the floor -> signs the floor',
      (await fpAt(`${fpR}&userMinOut=${honest.netOut + 5n}`, odd)).min === honest.netOut + 10n);
  }

  // 2.x, with the registry holding a Base 2.0.0 set for these checks: the fee and the buffer
  // round up; the fee is charged once, or once per hop on a multi-hop route that holds no
  // bridge; legs priced on an assumed fee add to the buffer, under the same 10 bps cap.
  const set2 = DEPLOYMENTS.versions.find((v) => v.version === '2.0.0').chains[8453];
  const saved = { ...set2 };
  Object.assign(set2, {
    core: '0x00000000000000000000000000000000000000c0', hub: '0x00000000000000000000000000000000000000a1',
    solver: '0x00000000000000000000000000000000000000a2', router: '0x00000000000000000000000000000000000000a3',
    quoter: '0x00000000000000000000000000000000000000a4',
  });
  try {
    const AERO = '0x940181a94A35A4569E4529A3CDfB74e38FD98631';
    const X = 1_523_456_789_012_345_678_901n;
    const two = {
      ...live, totalOut: X, singleOut: X, singleOutFloor: (X * 99n) / 100n,
      hops: [live.hops[0], { tokenIn: base.usdc, tokenOut: AERO, amountIn: T, expectedOut: X, legs: [leg(6, T, X)] }],
    };
    const req2 = { ...req1, version: '2.0.0', tokenOut: AERO };
    const after = X - feeOf(X, up);
    // The charge count is the Quoter's own answer in the result: bridgeUsed names the anchor hop's
    // input (one charge), or is zero when no hop's input is a bridge (every hop pays).
    // mutant: accept either count again ([feeCharged(1), feeCharged(n)]) -> the two refusals below decode
    const anchored = (scalars) => ({ ...preview(two, scalars), bridgeUsed: base.usdc });
    check('preview 2.x: anchored on a bridge, the fee charged once -> decodes', decode(anchored(pack(two, up)), req2).ok);
    check('preview 2.x: no bridge, the fee charged on every hop -> decodes', decode(preview(two, pack(two, up, 2)), req2).ok);
    check('preview 2.x: anchored on a bridge, the fee charged on every hop -> result_mismatch',
      refused(anchored(pack(two, up, 2)), /protocolFee/, req2));
    check('preview 2.x: no bridge, the fee charged once -> result_mismatch', refused(preview(two, pack(two, up)), /protocolFee/, req2));
    check('preview 2.x: a buffer at the 10 bps cap -> decodes',
      decode(anchored({ ...pack(two, up), safetyBuffer: up(after * 10n), netOut: after - up(after * 10n) }), req2).ok);
    check('preview 2.x: no fee -> result_mismatch', refused(preview(two, derive(X, 0n, two, up)), /protocolFee/, req2));
    check('preview 2.x: a buffer above the 10 bps cap -> result_mismatch',
      refused(anchored({ ...pack(two, up), safetyBuffer: up(after * 11n), netOut: after - up(after * 11n) }), /safetyBuffer/, req2));
    check('preview 2.x: a buffer under the legs\' share -> result_mismatch',
      refused(anchored({ ...pack(two, up), safetyBuffer: 0n, netOut: after }), /safetyBuffer/, req2));
    // Exact, 2.x single hop. The Router takes the fee off the OUTPUT only on a direct route into a
    // bridge; otherwise it takes it off the INPUT and the venue prices the rest, which on a concave
    // curve pays more than the total less the fee. The route keeps the gross total either way and
    // exactOut is the Quoter's net. Accepted: (total less the fee less one fee, total]; amountOut is
    // exactOut itself, with no gross/fee breakdown the decode cannot know.
    // mutant: ceiling back to `want` (the total less the fee) -> an input-charged hop is refused
    // mutant: publish gross - fee on a 2.x single hop -> amountOut is not exactOut
    {
      const reqX2 = { ...req1, version: '2.0.0', fn: 'previewPlanExact' };
      const exact2 = (out) => decodeQuote(reqX2,
        encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlanExact', result: [{ ...live, singleOut: live.totalOut }, out] }));
      const want = T - feeOf(T, up);
      const okAt = (out) => { const d = exact2(out); return d.ok && d.body.amountOut === out.toString() && d.body.grossAmountOut === undefined; };
      check('exact 2.x single hop: output-charged (total less the fee) -> decodes, amountOut = exactOut', okAt(want));
      check('exact 2.x single hop: a few wei under the total less the fee -> decodes, amountOut = exactOut (not gross - fee)', okAt(want - 3n));
      check('exact 2.x single hop: input-charged, one wei above the total less the fee -> decodes', okAt(want + 1n));
      check('exact 2.x single hop: input-charged, at the gross total -> decodes', okAt(T));
      check('exact 2.x single hop: one wei above the gross total -> result_mismatch',
        (() => { const d = exact2(T + 1n); return !d.ok && d.code === 'result_mismatch' && /exactOut/.test(d.message); })());
      check('exact 2.x single hop: a whole extra fee under the total less the fee -> result_mismatch',
        (() => { const d = exact2(want - feeOf(want, up)); return !d.ok && d.code === 'result_mismatch'; })());
    }
    // Hop continuity on the preview (5178, 7436, 8029). The Solver builds hop i on hop i-1's gross
    // output and reports what it committed (`_buildHop`: committedIn, at most that output), so a
    // preview hop may spend less than the hop before it delivered, never more: neither its
    // amountIn nor the sum of its legs (the Router's spend cap is the legs' sum).
    const chained = (hopIn, legIn) => ({ ...two, hops: [two.hops[0], { ...two.hops[1], amountIn: hopIn, legs: [leg(6, legIn, X)] }] });
    const req1x = { ...req1, tokenOut: AERO };
    for (const [v, rq, round] of [['1.x', req1x, down], ['2.x', req2, up]]) {
      // 2.x: the route is anchored on a bridge (hop 1's input, USDC), so the Router charges the fee once,
      // the frame pack() builds; with bridgeUsed zero every hop pays and the fee check would refuse first.
      const anchor = (p) => (v === '2.x' ? { ...p, bridgeUsed: base.usdc } : p);
      const pv = (hopIn, legIn) => { const r = chained(hopIn, legIn); return anchor(preview(r, pack(r, round))); };
      const over = (hopIn, legIn) => refused(pv(hopIn, legIn), /hop 1 spends more than hop 0 delivers/, rq);
      // mutant: drop the chain check in previewMismatches -> hop 1 spends twice what hop 0 delivered and decodes
      check(`preview ${v}: hop 1 spending 2x hop 0's output (amountIn and legs) -> result_mismatch`, over(2n * T, 2n * T));
      // mutant: bound the chain at prev + 1 -> one wei over decodes
      check(`preview ${v}: hop 1 spending hop 0's output + 1 wei -> result_mismatch`, over(T + 1n, T + 1n));
      // mutant: check hop.amountIn only, not the legs -> legs summing over hop 0's output decode
      check(`preview ${v}: hop 1 amountIn = hop 0's output but its legs sum 1 wei over -> result_mismatch`, over(T, T + 1n));
      // mutant: check the legs only, not hop.amountIn -> a hop amountIn over hop 0's output decodes
      check(`preview ${v}: hop 1 amountIn 1 wei over hop 0's output, legs within -> result_mismatch`, over(T + 1n, T));
      // mutant: refuse at >= (spend == output) -> the honest chain is refused
      check(`preview ${v}: hop 1 spending exactly hop 0's output -> decodes`, decode(pv(T, T), rq).ok);
      // mutant: require equality (the exact pass's chain) -> a committed input under the output is refused
      check(`preview ${v}: hop 1 committing 1 wei under hop 0's output -> decodes`, decode(pv(T - 1n, T - 1n), rq).ok);
      check(`preview ${v}: hop 1 committing hop 0's output less the fee -> decodes`,
        decode(pv(T - feeOf(T, up), T - feeOf(T, up)), rq).ok);
      // Hop continuity on the exact pass (5178). The 2.x Quoter's exact walk funds hop i with `carry`
      // (hop i-1's output, less the fee where the Router takes it there) and splits it over the
      // legs by their own sum, rounding down: the legs never commit more than their hop's amountIn.
      {
        const rqX = { ...rq, fn: 'previewPlanExact' };
        const exactAt = (hopIn, legIn) => { const r = chained(hopIn, legIn);
          return decodeQuote(rqX, encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlanExact', result: [{ ...r, singleOut: r.totalOut }, r.totalOut] })); };
        const xRefused = (d) => !d.ok && d.code === 'result_mismatch' && /hop 1 legs spend more than its amountIn/.test(d.message);
        const hopIn = v === '2.x' ? T - feeOf(T, up) : T;
        // The bound is enforced for 2.x answers; a 1.x answer decodes as it did before it.
        // mutant: drop the legs' bound in exactMismatches -> on 2.x legs 1 wei over the hop's amountIn decode
        // mutant: drop the 2.x gate on the legs' bound -> on 1.x legs 1 wei over the hop's amountIn are refused
        if (v === '2.x') check('exact 2.x: hop 1 legs summing 1 wei over its amountIn -> result_mismatch', xRefused(exactAt(hopIn, hopIn + 1n)));
        else check('exact 1.x: hop 1 legs summing 1 wei over its amountIn -> decodes (no 2.x bound)', exactAt(hopIn, hopIn + 1n).ok);
        // Hop 0 under the same bound. The legs here sum to the whole order (1 WETH), so the
        // request bound (`overspends`) is silent: only the hop's own amountIn can refuse them.
        {
          const legs0 = (d) => live.hops[0].legs.map((l, j) => (j === 0 ? [...l.slice(0, 7), l[7] - d, ...l.slice(8)] : l));
          const hop0At = (hopIn0, under = 0n) => { const r = chained(hopIn, hopIn);
            return { ...r, hops: [{ ...r.hops[0], amountIn: hopIn0, legs: legs0(under) }, r.hops[1]] }; };
          const exact0 = (r) => decodeQuote(rqX, encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlanExact', result: [{ ...r, singleOut: r.totalOut }, r.totalOut] }));
          const h0Refused = (d) => !d.ok && d.code === 'result_mismatch' && /hop 0 legs spend more than its amountIn/.test(d.message);
          const feeGap = ONE - feeOf(ONE, up);
          if (v === '2.x') {
            // mutant: skip hop 0 in the legs' bound -> both gaps below decode
            // mutant: bound hop 0's legs by the request's amountIn -> both gaps below decode
            check('exact 2.x: hop 0 amountIn one fee under its legs (the whole order) -> result_mismatch', h0Refused(exact0(hop0At(feeGap))));
            check('exact 2.x: hop 0 amountIn 1 wei under its legs -> result_mismatch', h0Refused(exact0(hop0At(ONE - 1n))));
            const single = (hopIn0) => decodeQuote({ ...req1, version: '2.0.0', fn: 'previewPlanExact' }, encodeFunctionResult({ abi: QUOTER_ABI,
              functionName: 'previewPlanExact', result: [{ ...live, singleOut: T, hops: [{ ...live.hops[0], amountIn: hopIn0 }] }, T - feeOf(T, up)] }));
            check('exact 2.x single hop: amountIn 1 wei under its legs -> result_mismatch; at them -> decodes',
              h0Refused(single(ONE - 1n)) && single(ONE).ok);
            // mutant: refuse at >= (legs == amountIn) -> the walk's own answer is refused
            check('exact 2.x: hop 0 legs at its amountIn, and 1 wei under it -> decode',
              exact0(hop0At(feeGap, ONE - feeGap)).ok && exact0(hop0At(feeGap, ONE - feeGap + 1n)).ok);
          } else {
            check('exact 1.x: hop 0 amountIn 1 wei under its legs, within the request -> decodes (no 2.x bound)', exact0(hop0At(ONE - 1n)).ok);
          }
        }
        // mutant: require the legs to equal the hop's amountIn -> the walk's round-down is refused
        if (v === '2.x') check('exact 2.x: hop 1 legs at its amountIn, and 1 wei under it -> decode',
          exactAt(hopIn, hopIn).ok && exactAt(hopIn, hopIn - 1n).ok);
        // mutant: bound the legs by hop 0's output (the preview's chain) -> on 2.x legs over the net input decode
        if (v === '2.x') check('exact 2.x: hop 1 funded net of the fee, legs summing to the gross output -> result_mismatch', xRefused(exactAt(hopIn, T)));
      }
      // mutant: walk hop 1 only -> a third hop spending 1 wei over hop 1's output decodes
      const OUT3 = '0x00000000000000000000000000000000000000d1';
      const Y = 987_654_321n;
      const three = (hopIn) => {
        const r = { ...two, totalOut: Y, singleOut: Y, singleOutFloor: (Y * 99n) / 100n,
          hops: [...two.hops, { tokenIn: AERO, tokenOut: OUT3, amountIn: hopIn, expectedOut: Y, legs: [leg(7, hopIn, Y)] }] };
        return anchor(preview(r, pack(r, round)));
      };
      check(`preview ${v}: three hops, hop 2 spending hop 1's output + 1 wei -> result_mismatch, exactly it -> decodes`,
        refused(three(X + 1n), /hop 2 spends more than hop 1 delivers/, { ...rq, tokenOut: OUT3 }) && decode(three(X), { ...rq, tokenOut: OUT3 }).ok);
      // mutant: skip the chain check on a 2.x route with no bridge -> a 2.x every-hop-fee preview spending 1 wei over decodes
      if (v === '2.x') {
        const z = (hopIn, legIn) => { const r = chained(hopIn, legIn); return preview(r, pack(r, round, 2)); };
        check('preview 2.x no bridge (fee on every hop): hop 1 over by 1 wei -> result_mismatch, exactly -> decodes',
          refused(z(T + 1n, T + 1n), /hop 1 spends more than hop 0 delivers/, rq) && decode(z(T, T), rq).ok);
      }
    }
  } finally {
    Object.assign(set2, saved);
  }
  // ── Input validation: `exact` takes 1/0/true/false like `usd`; anything else is a 400. ──
  {
    const qs = 'chain=base&in=WETH&out=USDC&amountIn=1000000000000000000';
    const ex = (v) => parseQuoteParams(new URLSearchParams(`${qs}&exact=${v}`));
    // mutant: accept only '1' as exact (drop 'true') -> exact=true parses as preview
    check('input: exact=true -> exact mode', ex('true').ok && ex('true').params.exact === true);
    check('input: exact=1 -> exact mode; exact=0 and exact=false -> preview',
      ex('1').params?.exact === true && ex('0').ok && ex('0').params.exact === false && ex('false').ok && ex('false').params.exact === false);
    // mutant: drop the enum check on exact -> exact=yes parses as preview
    check('input: exact=yes -> 400 bad_request', !ex('yes').ok && ex('yes').status === 400 && ex('yes').code === 'bad_request');
    // mutant: accept only '1' as exact -> the batch item { exact: true } (sent as "true") parses as preview
    const bb = parseBatchBody({ requests: [{ chain: 'base', in: 'WETH', out: 'USDC', amountIn: '1000000000000000000', exact: true }] });
    const bq = bb.ok ? parseQuoteParams(bb.items[0]) : bb;
    check('input: batch item with exact: true -> exact mode', bq.ok && bq.params.exact === true);
  }
  // ── Staking constants are read from the contract, never copied by hand: src/abis/staking.ts
  //    re-exports the generated ABI and its revision only (5528). ──
  // mutant: put a hand-written STAKING_PARAMS back -> red
  {
    const stk = await load('src/abis/staking.ts');
    check('abi: src/abis/staking.ts exports the generated ABI, its revision and SECONDS_PER_YEAR only',
      JSON.stringify(Object.keys(stk).sort()) === '["SECONDS_PER_YEAR","STAKING_ABI","STAKING_ABI_SOURCE_REVISION"]');
  }
  // ── Quote cache key: in=ETH and in=WETH quote the same pair (ETH maps to WETH) but answer
  //    differently (wrapRequired / unwrapAfter / note), so they must never share a cache entry. ──
  {
    const qs = 'chain=base&amountIn=1000000000000000000';
    const key = (q) => { const r = parseQuoteParams(new URLSearchParams(`${qs}&${q}`)); return r.ok ? quoteCacheKey(r.params) : `!${r.code}`; };
    // mutant: nativeIn left out of quoteCacheKey -> in=ETH is served the in=WETH answer (no wrapRequired)
    check('cache key: in=ETH and in=WETH (same pair after the WETH mapping) get different keys',
      !key('in=ETH&out=USDC').startsWith('!') && key('in=ETH&out=USDC') !== key('in=WETH&out=USDC'));
    // mutant: nativeOut left out of quoteCacheKey -> out=ETH is served the out=WETH answer (no unwrapAfter)
    check('cache key: out=ETH and out=WETH (same pair after the WETH mapping) get different keys',
      !key('in=USDC&out=ETH').startsWith('!') && key('in=USDC&out=ETH') !== key('in=USDC&out=WETH'));
    // mutant: a per-call nonce in the key -> identical requests stop coalescing
    check('cache key: two parses of the identical request share one key',
      key('in=ETH&out=USDC') === key('in=ETH&out=USDC'));
    // Every QuoteParams field is part of the fingerprint: changing any one of them changes the key.
    const full = parseQuoteParams(new URLSearchParams(`${qs}&in=ETH&out=USDC&exact=1&slippageBps=50&deadlineSec=300`
      + '&userMinOut=7&version=2&recipient=0x1111111111111111111111111111111111111111'));
    const bump = (v) => typeof v === 'boolean' ? !v : typeof v === 'bigint' ? v + 1n : typeof v === 'number' ? v + 1
      : /^0x[0-9a-fA-F]{40}$/.test(v) ? `0x${v.slice(2, 41)}${v[41].toLowerCase() === 'f' ? '0' : 'f'}` : `${v}.0`;
    const fields = full.ok ? Object.keys(full.params) : [];
    const blind = fields.filter((f) => quoteCacheKey({ ...full.params, [f]: bump(full.params[f]) }) === quoteCacheKey(full.params));
    // mutant: any QuoteParams field left out of quoteCacheKey -> named here
    check(`cache key: every one of the ${fields.length} QuoteParams fields changes the key${blind.length ? ` (blind to: ${blind.join(', ')})` : ''}`,
      fields.length === 12 && blind.length === 0);
  }
  // ── Input validation: request.chainId in decode is an integer number or a decimal string. ──
  {
    const cc = (chainId) => { try { const r = decodeQuote({ chainId }, '0x'); return r.ok ? 'ok' : r.code; } catch { return 'threw'; } };
    // mutant: chainId via Number() without the type/format check -> '0x2105', ' 8453', [8453], true read as a chain
    check('input: decode request.chainId true, 1.5, "0x2105", " 8453", [8453], an object -> bad_chain',
      [true, 1.5, '0x2105', ' 8453', [8453], { toString: null }].every((c) => cc(c) === 'bad_chain'));
    check('input: decode request.chainId 8453 and "8453" pass the chain check', cc(8453) !== 'bad_chain' && cc('8453') !== 'bad_chain' && cc(8453) !== 'threw');
  }
  // ── Input validation: an amount sent as a JSON number must be a safe integer (no rounding, no 1.5). ──
  {
    const { callTool: mcpTool } = await load('worker/mcp.ts');
    const base3 = { chain: 'base', in: 'WETH', out: 'USDC' };
    const big = JSON.parse('{"a":1000000000000000001}').a; // rounds to 1000000000000000000 as a JS number
    const item = (extra) => parseBatchBody({ requests: [{ ...base3, amountIn: '1000000', ...extra }] });
    // mutant: drop the safe-integer check in parseBatchBody -> rounded or fractional amounts reach the quote
    check('input: batch amountIn/userMinOut as an unsafe or fractional number -> bad_item',
      [{ amountIn: big }, { amountIn: 1.5 }, { amountIn: -1 }, { userMinOut: big }, { userMinOut: 0.5 }].every((e) => { const r = item(e); return !r.ok && r.code === 'bad_item'; }));
    check('input: batch amountIn as a safe integer number or a decimal string, numeric chain -> accepted',
      item({ amountIn: 1000000 }).ok && item({ amountIn: '1000000000000000001' }).ok && item({ chain: 8453, userMinOut: 0 }).ok);
    // The `amount` alias (read by parseQuoteParams when amountIn is absent) gets the same guard.
    const alias = (v) => parseBatchBody({ requests: [{ ...base3, amount: v }] });
    const aliasAmt = (v) => { const r = alias(v); if (!r.ok) return r.code; const p = parseQuoteParams(r.items[0]); return p.ok ? p.params.amountIn : p.code; };
    // mutant: drop `k === 'amount'` from the parseBatchBody guard -> 1000000000000000001 is quoted as 10^18
    check('input: batch amount (alias of amountIn) as an unsafe, fractional or negative number -> 400 bad_item',
      [big, 1.5, -1].every((v) => { const r = alias(v); return !r.ok && r.status === 400 && r.code === 'bad_item'; }));
    check('input: batch amount as a safe integer number or a decimal string -> quoted at that exact amount; "-1" -> bad_amount',
      aliasAmt(1000000) === 1000000n && aliasAmt('1000000000000000001') === 1000000000000000001n && aliasAmt('-1') === 'bad_amount');
    // mutant: drop the safe-integer check in the MCP prepare_quote -> a rounded amount is quoted
    check('input: MCP prepare_quote amountIn/userMinOut as an unsafe number -> error',
      mcpTool('prepare_quote', { ...base3, amountIn: big }).isError && mcpTool('prepare_quote', { ...base3, amountIn: '1000000', userMinOut: big }).isError);
    const mOk = mcpTool('prepare_quote', { ...base3, amountIn: '1000000000000000001' });
    check('input: MCP prepare_quote amountIn as a decimal string or a safe integer -> prepared',
      !mOk.isError && mOk.body.request.amountIn === '1000000000000000001' && !mcpTool('prepare_quote', { ...base3, amountIn: 1000000 }).isError);
  }
  // ── Input validation: MCP prepare_quote reads usd and exact as the REST flags do, and refuses the rest. ──
  {
    const { callTool: mcpT } = await load('worker/mcp.ts');
    const q = (extra) => mcpT('prepare_quote', { chain: 'base', in: 'WETH', out: 'USDC', amountIn: '1000000', ...extra });
    // mutant: accept only true | 'true' | '1' for usd again -> usd: 1 is dropped without a word
    check('input: MCP prepare_quote usd: 1 -> request.usd = true', [1, true, 'true', '1'].every((v) => { const r = q({ usd: v }); return !r.isError && r.body.request.usd === true; }));
    check('input: MCP prepare_quote usd: 0 | false -> no usd block', [0, false, 'false', '0'].every((v) => { const r = q({ usd: v }); return !r.isError && !('usd' in r.body.request); }));
    // mutant: drop the refusal of a value outside the flag set -> usd: 'yes' / exact: 2 quote as if unset
    check('input: MCP prepare_quote usd or exact outside 1/0/true/false -> bad_request',
      [{ usd: 'yes' }, { usd: 2 }, { exact: 2 }, { exact: 'on' }].every((a) => { const r = q(a); return r.isError && r.body.code === 'bad_request'; }));
  }
  // ── Upstream calls: a non-2xx answer's body is cancelled, not left open, before moving on. ──
  {
    const { rpcJson: rpcJ, handleQuoteFirstParty: fpq } = await load('worker/quoteApi.ts');
    const { resolveSymbolViaDex } = await load('src/lib/symbolResolve.ts');
    const realFetch = globalThis.fetch;
    let sent = 0;
    let cancelled = 0;
    globalThis.fetch = async () => { sent++; return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 503 }); };
    const run = async (f) => { sent = 0; cancelled = 0; try { await f(); } catch { /* counted below */ } return sent > 0 && cancelled === sent; };
    try {
      // mutant: drop the body cancel before `continue` in rpcJson -> each refused endpoint's body stays open
      check('upstream: rpcJson cancels the body of every non-2xx endpoint it skips', await run(() => rpcJ(8453, 'eth_blockNumber', [])));
      // mutant: drop the body cancel before `continue` in ethCall -> the first-party quote leaves bodies open
      check('upstream: first-party quote cancels the body of every non-2xx eth_call answer',
        await run(() => fpq(new URL(`https://blazephoenix.xyz/api/quote?chain=base&in=${base.weth}&out=${base.usdc}&amountIn=1000000`))));
      // mutant: drop the body cancel before returning undefined in resolveSymbolViaDex
      check('upstream: resolveSymbolViaDex cancels the body of a non-2xx DexScreener answer', await run(() => resolveSymbolViaDex(8453, 'PEPE')));
      // mutant: drop the body cancel on !res.ok in verify.ts rpcJson -> each refused endpoint's body stays open
      const { handleVerify: hv } = await load('worker/verify.ts');
      const vf = JSON.stringify({ facts: [{ id: 'f1', claim: 'c', proof: "cast call 0x1111111111111111111111111111111111111111 'totalSupply()(uint256)' --rpc-url https://mainnet.base.org" }] });
      check('upstream: /api/verify cancels the body of every non-2xx RPC answer it skips',
        await run(() => hv(new URL('https://blazephoenix.xyz/api/verify?fact=f1'), { ASSETS: { fetch: async () => new Response(vf, { status: 200 }) } })));
    } finally {
      globalThis.fetch = realFetch;
    }
    // The deploy hook's answer is reported by its status alone: the body is never read (any size, any text) and is cancelled.
    {
      const { default: worker } = await load('worker/index.ts');
      const realLog = console.log;
      const realError = console.error;
      const hook = async (status) => {
        let pulled = 0;
        let shut = 0;
        const lines = [];
        globalThis.fetch = async () => new Response(new ReadableStream({
          pull(c) { pulled++; c.enqueue(new TextEncoder().encode('HOOKBODY-91c')); c.close(); },
          cancel() { shut++; },
        }, { highWaterMark: 0 }), { status });
        console.log = (...a) => { lines.push(a.join(' ')); };
        console.error = (...a) => { lines.push(`error: ${a.join(' ')}`); };
        const pending = [];
        try {
          await worker.scheduled({ cron: '0 */6 * * *', scheduledTime: 0 }, { DEPLOY_HOOK_URL: 'https://hook.invalid/x' }, { waitUntil(p) { pending.push(p); } });
          await Promise.all(pending);
        } finally {
          globalThis.fetch = realFetch;
          console.log = realLog;
          console.error = realError;
        }
        return { lines, pulled, shut };
      };
      const bad = await hook(500);
      const ok = await hook(200);
      // mutant: restore `await r.text()` in the deploy hook log -> the body is read and logged
      check('upstream: a non-2xx deploy hook answer is logged by its status alone, its body never read',
        bad.lines.length === 1 && bad.lines[0] === 'deploy hook -> 500' && bad.pulled === 0);
      // mutant: drop `r.body?.cancel()` in the deploy hook -> the answer's body stays open
      check('upstream: the deploy hook cancels the body of its answer, 2xx or not',
        bad.shut === 1 && ok.shut === 1 && ok.pulled === 0 && ok.lines.length === 1 && ok.lines[0] === 'deploy hook -> 200 queued');
    }
  }
  // ── Upstream calls: an answer is read with a byte ceiling (4,000,000 B, as the Hermes plugin), and
  //    a redirect is never followed. Past the ceiling the stream is cancelled and the caller moves on. ──
  {
    const { readJsonCapped, MAX_UPSTREAM_BYTES } = await load('src/lib/upstream.ts');
    const { rpcJson: rpcJ, handleQuoteFirstParty: fpq } = await load('worker/quoteApi.ts');
    const { resolveSymbolViaDex } = await load('src/lib/symbolResolve.ts');
    const { handleVerify } = await load('worker/verify.ts');
    const enc = new TextEncoder();
    const bytesStream = (parts, onCancel = () => {}) => new ReadableStream({
      pull(c) { const p = parts.shift(); if (p === undefined) c.close(); else c.enqueue(p); }, cancel: onCancel });
    const capped = async (text, cap, split = 1) => {
      const b = enc.encode(text); const parts = []; for (let i = 0; i < b.length; i += split) parts.push(b.slice(i, i + split));
      let cancelled = false;
      try { return { v: await readJsonCapped(new Response(bytesStream(parts, () => { cancelled = true; })), cap), cancelled }; }
      catch { return { threw: true, cancelled }; }
    };
    check('upstream cap: the ceiling is 4,000,000 bytes', MAX_UPSTREAM_BYTES === 4_000_000);
    // mutant: ceiling off by one (size > cap + 1) -> a body one byte over parses
    const atCap = await capped('"abcdef"', 8);
    const overCap = await capped('"abcdefg"', 8);
    check('upstream cap: a body of exactly the ceiling parses', atCap.v === 'abcdef');
    // mutant: drop the reader cancel past the ceiling -> the stream is left open
    check('upstream cap: one byte over the ceiling throws and cancels the stream', overCap.threw === true && overCap.cancelled === true);
    // mutant: count characters instead of bytes -> "éé" (4 chars, 6 bytes) passes a 5-byte ceiling. The body
    // arrives as one chunk too: split byte by byte, a per-chunk character count equals the byte count.
    const bySplit = [];
    for (const split of [1, Infinity]) bySplit.push((await capped('"éé"', 5, split)).threw === true && (await capped('"éé"', 6, split)).v === 'éé');
    check('upstream cap: the ceiling counts bytes, not characters', bySplit.length === 2 && bySplit.every(Boolean));

    // Every upstream reader in the worker: an answer that streams past the ceiling is cut there.
    const realFetch = globalThis.fetch;
    const CHUNK = 65_536; // the stream pulls one chunk ahead of the reader, so a capped read pulls at most cap + 2 chunks
    let sent = 0, cancelled = 0, maxPulled = 0;
    const redirects = new Set();
    const endless = () => { let pulled = 0; return new ReadableStream({
      pull(c) {
        if (pulled > MAX_UPSTREAM_BYTES + 16 * CHUNK) { c.close(); return; } // the test's own stop: a reader with no ceiling ends here
        pulled += CHUNK; maxPulled = Math.max(maxPulled, pulled); c.enqueue(new Uint8Array(CHUNK).fill(32));
      },
      cancel() { cancelled++; } }); };
    globalThis.fetch = async (_u, init) => { sent++; redirects.add(init?.redirect); return new Response(endless(), { status: 200 }); };
    const cut = async (f) => { sent = 0; cancelled = 0; maxPulled = 0; try { await f(); } catch { /* counted below */ }
      return sent > 0 && cancelled === sent && maxPulled <= MAX_UPSTREAM_BYTES + 2 * CHUNK; };
    const facts = JSON.stringify({ facts: [{ id: 'f1', claim: 'c', proof: "cast call 0x1111111111111111111111111111111111111111 'totalSupply()(uint256)' --rpc-url https://mainnet.base.org" }] });
    const assets = (body) => ({ ASSETS: { fetch: async () => new Response(body, { status: 200 }) } });
    try {
      // mutant: rpcJson back on res.json() -> the whole stream is read
      check('upstream cap: rpcJson stops each endpoint\'s answer at the ceiling and cancels it', await cut(() => rpcJ(8453, 'eth_blockNumber', [])));
      // mutant: ethCall back on res.json() -> the whole stream is read
      check('upstream cap: the first-party quote stops each eth_call answer at the ceiling and cancels it',
        await cut(() => fpq(new URL(`https://blazephoenix.xyz/api/quote?chain=base&in=${base.weth}&out=${base.usdc}&amountIn=1000000`))));
      // mutant: resolveSymbolViaDex back on res.json()
      check('upstream cap: resolveSymbolViaDex stops a DexScreener answer at the ceiling and cancels it', await cut(() => resolveSymbolViaDex(8453, 'PEPE')));
      // mutant: verify.ts rpcJson back on res.json()
      check('upstream cap: /api/verify stops each RPC answer at the ceiling and cancels it',
        await cut(() => handleVerify(new URL('https://blazephoenix.xyz/api/verify?fact=f1'), assets(facts))));
      // mutant: facts.json back on factsRes.json(), or the over-ceiling throw left uncaught
      const factsCut = await (async () => { cancelled = 0; maxPulled = 0; try { return await handleVerify(new URL('https://blazephoenix.xyz/api/verify'), assets(endless())); } catch { return null; } })();
      check('upstream cap: /api/verify answers 500 facts_unreadable for a facts.json past the ceiling, stream cancelled',
        factsCut?.status === 500 && (await factsCut.json()).code === 'facts_unreadable' && cancelled === 1 && maxPulled <= MAX_UPSTREAM_BYTES + 2 * CHUNK);
      // mutant: any upstream fetch without redirect: 'manual' -> a 3xx is followed to wherever it points
      check('upstream: every upstream fetch above sets redirect: \'manual\' (never follows a 3xx)',
        redirects.size === 1 && redirects.has('manual'));
    } finally {
      globalThis.fetch = realFetch;
    }
  }
  // ── RPC answers: the chain tip is read only from a 0x-prefixed hex quantity. ──
  {
    const { handleTape, handleStats } = await load('worker/quoteApi.ts');
    const realFetch = globalThis.fetch;
    let tipAnswer;
    globalThis.fetch = async (_url, init) => {
      const { method } = JSON.parse(init?.body ?? '{}');
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: method === 'eth_blockNumber' ? tipAnswer : [] }), { status: 200 });
    };
    try {
      const tapeAt = async (tip) => { tipAnswer = tip; try { return (await handleTape(new URL('https://blazephoenix.xyz/api/tape?chain=base'))).status; } catch { return 'threw'; } };
      const odd = [];
      for (const t of ['12', '0x', ' 0x10', '0x10 ', '0xzz', 16]) odd.push(await tapeAt(t));
      // mutant: BigInt(tipHex) without the hex-quantity test in handleTape -> '12' reads as block 12, '0x' throws
      check('rpc: /api/tape with an eth_blockNumber that is not a 0x hex quantity -> 502, never a tip', odd.every((s) => s === 502));
      check('rpc: /api/tape with eth_blockNumber 0x10 -> 200', (await tapeAt('0x10')) === 200);
      const statsAt = async (tip) => { tipAnswer = tip; try { return (await (await handleStats()).json()).chains; } catch { return 'threw'; } };
      const oddStats = [];
      for (const t of ['12', '0x', '0xzz']) oddStats.push(await statsAt(t));
      // mutant: BigInt(tipHex) without the hex-quantity test in chainStats -> '12' is scanned as a tip
      check('rpc: /api/stats with an eth_blockNumber that is not a 0x hex quantity -> every chain ok: false',
        oddStats.every((cs) => Array.isArray(cs) && cs.length > 0 && cs.every((c) => c.ok === false)));
      const goodStats = await statsAt('0x10');
      check('rpc: /api/stats with eth_blockNumber 0x10 -> chains scanned', Array.isArray(goodStats) && goodStats.some((c) => c.ok === true));
    } finally {
      globalThis.fetch = realFetch;
    }
  }
  // ── Honesty: a count that was not read is null, never 0 (5633); every JSON refusal carries its code (5685). ──
  {
    const { toEventSelector } = await import('viem');
    const { handleStats, handleTape } = await load('worker/quoteApi.ts');
    const SWAP = toEventSelector('Swap(address,address,address,uint256,uint256,uint256)');
    const rpc = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
    const realFetch = globalThis.fetch;
    let surplusAnswer;
    let tipAnswer = '0x10';
    globalThis.fetch = async (_url, init) => {
      const { method, params } = JSON.parse(init?.body ?? '{}');
      if (method === 'eth_blockNumber') return rpc(tipAnswer);
      if (params?.[0]?.topics?.[0] === SWAP) return rpc([]);
      return new Response(JSON.stringify(surplusAnswer), { status: 200 });
    };
    const base8453 = CHAINS[8453];
    const savedVersion = base8453.protocolVersion;
    try {
      const stats = async (ans) => { surplusAnswer = ans; return (await handleStats()).json(); };
      const answered = (b) => b.chains.filter((c) => c.ok);
      const unread = await stats({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'query returned more than 10000 results' } });
      // mutant: surplusPayouts starts at 0 -> a surplus that was never read reads as zero payouts
      check('stats: surplus logs not read -> surplusPayouts null on every chain that answered, totalSurplusPayouts null',
        answered(unread).length > 0 && answered(unread).every((c) => c.surplusPayouts === null) && unread.totalSurplusPayouts === null);
      const none = await stats({ jsonrpc: '2.0', id: 1, result: [] });
      // mutant: the total skips a null term (?? 0) -> covered above; mutant: null on an empty read -> red here
      check('stats: surplus logs read and empty -> surplusPayouts 0, totalSurplusPayouts 0',
        answered(none).length > 0 && answered(none).every((c) => c.surplusPayouts === 0) && none.totalSurplusPayouts === 0);
      base8453.protocolVersion = '2.0.0';
      const word = (x) => x.toString(16).padStart(64, '0');
      const beat = { data: `0x${word(100n)}${word(101n)}` };
      const v2read = await stats({ jsonrpc: '2.0', id: 1, result: [beat, { data: `0x${word(100n)}${word(100n)}` }] });
      check('stats 2.x: ExecutionProof realized > quoted counts one payout, realized = quoted none',
        v2read.chains.find((c) => c.chainId === 8453)?.surplusPayouts === 1);
      // mutant: skip a log whose data is too short (continue) -> an unreadable proof counts as no payout
      const v2short = await stats({ jsonrpc: '2.0', id: 1, result: [beat, { data: `0x${word(100n)}` }] });
      check('stats 2.x: an ExecutionProof whose data cannot be read -> surplusPayouts null, totalSurplusPayouts null',
        v2short.chains.find((c) => c.chainId === 8453)?.surplusPayouts === null && v2short.totalSurplusPayouts === null);
      base8453.protocolVersion = savedVersion;
      tipAnswer = null;
      const tape = await handleTape(new URL('https://blazephoenix.xyz/api/tape?chain=base'));
      // mutant: drop code from the tape's rpc-unreachable answer
      check('tape: tip unreadable -> 502 with code rpc_unreachable', tape.status === 502 && (await tape.json()).code === 'rpc_unreachable');
    } finally {
      base8453.protocolVersion = savedVersion;
      globalThis.fetch = realFetch;
    }
    const { default: worker } = await load('worker/index.ts');
    const at = async (path, method) => {
      const r = await worker.fetch(new Request(`https://blazephoenix.xyz${path}`, { method, ...(method === 'POST' ? { body: '{}' } : {}) }), {}, { waitUntil() {} });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const refusals = [await at('/api/quote/batch', 'GET'), await at('/api/quote/decode', 'GET'), await at('/api/quote', 'POST'), await at('/mcp', 'GET')];
    // mutant: drop code from any 405 (index.ts postOnly, index.ts GET-only, mcp.ts) -> red
    check('405: POST-only, GET-only and /mcp refusals carry code method_not_allowed (the ERROR_SCHEMA requires it)',
      refusals.every((r) => r.status === 405 && r.body?.ok === false && r.body.code === 'method_not_allowed' && typeof r.body.error === 'string'));
    // The invariant behind both: no JSON envelope with ok: false is written without a code.
    const uncoded = [];
    for (const f of readdirSync(join(root, 'worker')).filter((x) => x.endsWith('.ts')).map((x) => `worker/${x}`)) {
      const src = read(f);
      for (const m of src.matchAll(/ok: false(?! as const)/g)) {
        const obj = src.slice(m.index, src.indexOf('}', m.index));
        if (!/\bcode\b/.test(obj)) uncoded.push(`${f}@${src.slice(0, m.index).split('\n').length}`);
      }
    }
    check(`errors: every ok:false envelope in the worker carries a code${uncoded.length ? ` (missing: ${uncoded.join(', ')})` : ''}`, uncoded.length === 0);
    // #16: the deploy hook URL is a secret; a failed POST to it is logged without the raw error, which can carry the URL.
    {
      const HOOK = 'https://api.cloudflare.com/client/v4/pages/webhooks/deploy_hooks/SECRET-7d3f';
      const realFetch = globalThis.fetch;
      const realError = console.error;
      const logged = [];
      const pending = [];
      globalThis.fetch = async (u) => { throw new TypeError(`fetch failed: ${String(u?.url ?? u)}`); };
      console.error = (...a) => { logged.push(a.map((x) => (x instanceof Error ? `${x.name}: ${x.message} ${x.stack}` : String(x))).join(' ')); };
      try {
        await worker.scheduled({ cron: '0 */6 * * *', scheduledTime: 0 }, { DEPLOY_HOOK_URL: HOOK }, { waitUntil(p) { pending.push(p); } });
        await Promise.all(pending);
      } finally {
        globalThis.fetch = realFetch;
        console.error = realError;
      }
      // mutant: log `e` raw in the deploy hook catch -> the hook URL reaches the logs
      check('deploy hook: a failed POST is logged (deploy hook failed) without the hook URL',
        logged.length === 1 && logged[0].startsWith('deploy hook failed') && !logged.join(' ').includes('SECRET-7d3f'));
    }
  }
  // ── Input validation: slippageBps and deadlineSec are decimal integers, nothing Number() also reads. ──
  {
    const prepQ = (k, v) => prepareFromParams(new URLSearchParams({ chain: 'base', in: 'WETH', out: 'USDC', amountIn: '1000000', [k]: v }));
    const odd = ['', ' ', '0x32', '5e1', ' 50 ', '50.0', '+50'];
    // mutant: drop the decimal-digits test before Number(slippageBps) -> '' reads as 0 and '0x32' as 50
    check('input: prepare slippageBps not written in decimal digits -> 400 bad_slippage',
      odd.every((v) => { const r = prepQ('slippageBps', v); return !r.ok && r.status === 400 && r.code === 'bad_slippage'; }));
    check('input: prepare slippageBps=50 -> prepared', prepQ('slippageBps', '50').ok);
    // mutant: drop the decimal-digits test before Number(deadlineSec) -> '0x3c' reads as 60
    check('input: prepare deadlineSec not written in decimal digits -> 400 bad_deadline',
      ['', '0x3c', '6e1', ' 60 ', '60.0'].every((v) => { const r = prepQ('deadlineSec', v); return !r.ok && r.status === 400 && r.code === 'bad_deadline'; }));
    check('input: prepare deadlineSec=60 -> prepared', prepQ('deadlineSec', '60').ok);
  }
  // ── Input validation: a chain that is sent must resolve; Base is the tape default only when none is sent. ──
  {
    const { handleTape } = await load('worker/quoteApi.ts');
    const { callTool: mcpTool } = await load('worker/mcp.ts');
    const realFetch = globalThis.fetch;
    const fetched = [];
    globalThis.fetch = async (input) => { fetched.push(String(input?.url ?? input)); return new Response('{}', { status: 503 }); };
    try {
      const tape = async (q) => { const r = await handleTape(new URL(`https://blazephoenix.xyz/api/tape${q}`)); return { status: r.status, body: await r.json() }; };
      const bad = [await tape('?chain=foo'), await tape('?chainId=99999'), await tape('?chain=')];
      // mutant: restore `?? 8453` on an unresolved chain in handleTape -> chain=foo reads Base
      check('input: /api/tape with a chain that does not resolve -> 400 bad_chain, nothing fetched',
        bad.every((t) => t.status === 400 && t.body.code === 'bad_chain') && fetched.length === 0);
      const none = await tape('');
      check('input: /api/tape without a chain still reads Base (not bad_chain)', none.body.code !== 'bad_chain' && fetched.length > 0);
    } finally {
      globalThis.fetch = realFetch;
    }
    // mutant: restore the chain = base default in the MCP prepare_quote -> a call without chain quotes Base
    const noChain = mcpTool('prepare_quote', { in: 'WETH', out: 'USDC', amountIn: '1000000' });
    check('input: MCP prepare_quote without chain (required in its schema) -> bad_chain', noChain.isError && noChain.body.code === 'bad_chain');
  }
  // ── Input validation: the zero address is not a recipient (prepare and decode). ──
  {
    const Z = `0x${'0'.repeat(40)}`;
    const R = '0x00000000000000000000000000000000000000b0';
    const prep = (rcpt) => prepareFromParams(new URLSearchParams({ chain: 'base', in: 'WETH', out: 'USDC', amountIn: '1000000', recipient: rcpt }));
    // mutant: drop the zero-address test in parseQuoteParams -> calldata paying 0x0 is prepared
    check('input: prepare with recipient 0x000…000 -> 400 bad_recipient', [Z, Z.toUpperCase().replace('0X', '0x')].every((z) => { const r = prep(z); return !r.ok && r.status === 400 && r.code === 'bad_recipient'; }));
    check('input: prepare with a non-zero recipient -> prepared', prep(R).ok);
    const dreq = (recipient) => ({ chainId: 8453, version: '1.0.0', fn: 'previewPlan', tokenIn: base.weth, tokenOut: base.usdc, amountIn: '1000000', recipient });
    // mutant: drop the zero-address test in decodeQuote -> a request paying 0x0 gets calldata
    check('input: decode request.recipient 0x000…000 -> 400 bad_recipient', (() => { const d = decodeQuote(dreq(Z), '0x'); return !d.ok && d.status === 400 && d.code === 'bad_recipient'; })());
    check('input: decode request.recipient non-zero passes the recipient check', decodeQuote(dreq(R), '0x').code !== 'bad_recipient');
  }
  // ── Inbound body: counted in bytes as it streams (no content-length when chunked), cut at 512 KiB. ──
  {
    const { readJsonBody } = await load('worker/quoteApi.ts');
    const { handleMcp: mcpH } = await load('worker/mcp.ts');
    const CAP = 512 * 1024;
    const enc = new TextEncoder();
    let cancelled = 0, pulled = 0;
    // A chunked POST: a stream body, so no content-length header is sent.
    const post = (bytes, chunk = 16_384, url = 'https://x/api/quote/batch') => { cancelled = 0; pulled = 0; let at = 0;
      return new Request(url, { method: 'POST', duplex: 'half', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: new ReadableStream({ pull(c) { if (at >= bytes.length) { c.close(); return; } c.enqueue(bytes.slice(at, at + chunk)); at += chunk; pulled = at; }, cancel() { cancelled++; } }) }); };
    const str = (n, ch = 'a') => enc.encode(`"${ch.repeat(n)}"`);
    check('inbound body: a chunked request carries no content-length (the case under test)', post(str(1)).headers.get('content-length') === null);
    // mutant: ceiling off by one (size > cap + 1) -> one byte over parses
    const atCap = await readJsonBody(post(str(CAP - 2)));
    check('inbound body: exactly 524,288 bytes parses', atCap.ok === true && atCap.value.length === CAP - 2);
    const over = await readJsonBody(post(str(CAP - 1)));
    check('inbound body: 524,289 bytes -> too_large', over.ok === false && over.code === 'too_large');
    // mutant: back to request.text() -> a chunked 600 KiB body is read whole (no content-length to refuse on)
    const big = await readJsonBody(post(new Uint8Array(600 * 1024).fill(32)));
    check('inbound body: a chunked 600 KiB body -> too_large, stream cancelled before the end',
      big.ok === false && big.code === 'too_large' && cancelled === 1 && pulled <= CAP + 2 * 16_384);
    // mutant: count characters (text().length) -> 262,145 × "é" is 262,147 chars but 524,292 bytes
    const multi = await readJsonBody(post(str(CAP / 2 + 1, 'é')));
    check('inbound body: 512 KiB counted in bytes, not characters (262,145 × é -> too_large)', multi.ok === false && multi.code === 'too_large');
    const multiOk = await readJsonBody(post(str(CAP / 2 - 1, 'é')));
    check('inbound body: 262,143 × é (524,288 bytes) parses', multiOk.ok === true && multiOk.value.length === CAP / 2 - 1);
    const bad = await readJsonBody(post(enc.encode('{"a":')));
    check('inbound body: malformed JSON under the ceiling -> bad_json, not too_large', bad.ok === false && bad.code === 'bad_json');
    // A lying content-length under the ceiling does not buy a bigger read.
    const lie = new Request('https://x/api/quote/batch', { method: 'POST', duplex: 'half', headers: { 'content-length': '10' }, body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(CAP + 1).fill(32)); c.close(); } }) });
    check('inbound body: a content-length under the ceiling does not lift it', (await readJsonBody(lie)).code === 'too_large');
    // /mcp reads through the same reader: a chunked 600 KiB call is a 413, not a parse.
    const mcpBig = await mcpH(post(new Uint8Array(600 * 1024).fill(32), 16_384, 'https://x/mcp'));
    check('inbound body: /mcp answers a chunked 600 KiB body with 413', mcpBig.status === 413 && cancelled === 1);
  }
  // ── Input validation: amountIn ≤ 2^128-1 (the Router's bound), tokens never the zero address,
  //    reserved tickers never looked up by name, find query ≤ 64 characters. ──
  {
    const { handleQuoteFirstParty: fpq } = await load('worker/quoteApi.ts');
    const { handleFindToken: findH } = await load('worker/findToken.ts');
    const Z = `0x${'0'.repeat(40)}`;
    const U128 = (1n << 128n) - 1n;
    const prepA = (amountIn, extra = {}) => prepareFromParams(new URLSearchParams({ chain: 'base', in: 'WETH', out: 'USDC', amountIn, ...extra }));
    const dreqA = (o) => ({ chainId: 8453, version: '1.0.0', fn: 'previewPlan', tokenIn: base.weth, tokenOut: base.usdc, amountIn: '1000000', ...o });
    // mutant: prepare back to the uint256 bound -> 2^128 is prepared (and reverts at the Router)
    check('input: prepare amountIn 2^128-1 accepted, 2^128 -> 400 bad_amount',
      prepA(U128.toString()).ok && (() => { const r = prepA((U128 + 1n).toString()); return !r.ok && r.status === 400 && r.code === 'bad_amount'; })());
    // mutant: decode back to the uint256 bound -> a forged request at 2^128 gets past validation
    check('input: decode request.amountIn 2^128 -> 400 bad_amount; 2^128-1 passes the amount check',
      (() => { const d = decodeQuote(dreqA({ amountIn: (U128 + 1n).toString() }), '0x'); return !d.ok && d.status === 400 && d.code === 'bad_amount'; })()
      && decodeQuote(dreqA({ amountIn: U128.toString() }), '0x').code !== 'bad_amount');
    // mutant: drop the zero-address token test in parseQuoteParams -> a quote for token 0x0 is prepared
    check('input: prepare tokenIn / tokenOut 0x000…000 -> 400 bad_token_in / bad_token_out',
      (() => { const a = prepareFromParams(new URLSearchParams({ chain: 'base', in: Z, out: 'USDC', amountIn: '1' }));
        const b = prepareFromParams(new URLSearchParams({ chain: 'base', in: 'WETH', out: Z, amountIn: '1' }));
        return !a.ok && a.code === 'bad_token_in' && !b.ok && b.code === 'bad_token_out'; })());
    // mutant: drop the zero-address token test in decodeQuote
    check('input: decode request.tokenIn / tokenOut 0x000…000 -> 400 bad_token_in / bad_token_out',
      decodeQuote(dreqA({ tokenIn: Z }), '0x').code === 'bad_token_in' && decodeQuote(dreqA({ tokenOut: Z }), '0x').code === 'bad_token_out'
      && !['bad_token_in', 'bad_token_out'].includes(decodeQuote(dreqA({}), '0x').code));
    // mutant: only USDC skipped in resolveUnknownSymbols -> BZPX / USDG are searched on DexScreener and a
    // third party's token by that name is quoted
    const realFetch = globalThis.fetch;
    const hosts = [];
    globalThis.fetch = async (u) => { hosts.push(String(u)); return new Response(JSON.stringify({ pairs: [{ chainId: 'base', baseToken: { address: '0x00000000000000000000000000000000000000b2', symbol: 'BZPX' }, liquidity: { usd: 9e9 }, volume: { h24: 9e9 } }] }), { status: 200 }); };
    try {
      for (const sym of ['BZPX', 'bzpx', 'USDG']) {
        hosts.length = 0;
        const r = await fpq(new URL(`https://blazephoenix.xyz/api/quote?chain=base&in=${sym}&out=${base.usdc}&amountIn=1000000`));
        const b = await r.json();
        check(`input: first-party quote in=${sym} on Base is never looked up by name (no DexScreener call, 400 bad_token_in)`,
          r.status === 400 && b.code === 'bad_token_in' && !hosts.some((h) => /dexscreener/.test(h)));
      }
    } finally { globalThis.fetch = realFetch; }
    // mutant: drop the query length bound in handleFindToken -> a 65-character query reaches the indexes
    const seenQ = [];
    const spyF = async (req) => { seenQ.push(req.query); return { ok: true, candidates: [] }; };
    const q65 = await findH(new URL(`https://blazephoenix.xyz/api/token/find?chain=base&query=${'a'.repeat(65)}`), { findToken: spyF });
    await findH(new URL(`https://blazephoenix.xyz/api/token/find?chain=base&query=${'a'.repeat(64)}`), { findToken: spyF }).catch(() => {});
    check('input: find query of 65 characters -> 400 bad_query; 64 reaches the finder',
      q65.status === 400 && (await q65.json()).code === 'bad_query' && seenQ.length === 1 && seenQ[0].length === 64);
  }
  // ── Input validation: a parameter sent empty is refused, never read as absent (7413). The MCP tool
  // dropped '' before the REST parser saw it (userMinOut:'' silently lost the caller's floor); the REST
  // parser read ?recipient= as no recipient. One judge: the REST parser, for both doors. ──
  {
    const { callTool: tool } = await load('worker/mcp.ts');
    const P = { chain: 'base', in: 'WETH', out: 'USDC', amountIn: '1000000000000000000' };
    const code = (args) => { const r = tool('prepare_quote', args); return r.body.ok === false ? r.body.code : 'ok'; };
    // mutant: MCP skips '' again -> the empty userMinOut is dropped and the prepare is ok
    check("input: MCP prepare_quote userMinOut:'' -> bad_min_out (not dropped)", code({ ...P, userMinOut: '' }) === 'bad_min_out');
    check("input: MCP prepare_quote slippageBps:'' -> bad_slippage", code({ ...P, slippageBps: '' }) === 'bad_slippage');
    // mutant: REST `if (rawRcpt)` -> an empty recipient reads as none
    check("input: MCP prepare_quote recipient:'' -> bad_recipient", code({ ...P, recipient: '' }) === 'bad_recipient');
    const rest = prepareFromParams(new URLSearchParams('chain=base&in=WETH&out=USDC&amountIn=1000000000000000000&recipient='));
    check('input: REST ?recipient= (empty) -> 400 bad_recipient', !rest.ok && rest.status === 400 && rest.code === 'bad_recipient');
    // Over-tightening pin: null is absent. For the string params it is absent twice over (the skip and
    // the string/number/boolean filter), so dropping one clause alone is equivalent there; both together
    // turn null into 'null'. For exact/usd only the skip covers it: it is NOT equivalent (next check).
    check('input: MCP prepare_quote userMinOut:null and recipient:undefined stay absent', code({ ...P, userMinOut: null, recipient: undefined }) === 'ok');
    // mutant: MCP skips undefined only -> exact:null / usd:null become bad_request
    check('input: MCP prepare_quote exact:null stays absent', code({ ...P, exact: null }) === 'ok');
    check('input: MCP prepare_quote usd:null stays absent', code({ ...P, usd: null }) === 'ok');
  }
  // ── Input validation: decode never pairs previewAndEncode with nativeIn (registry holding a Base 2.0.0 set). ──
  // The Quoter encodes a token-in swap with value 0, so a request edited to carry both would get a tx
  // that pulls the wrapped token while the request says the native coin is paid.
  {
    const set2 = DEPLOYMENTS.versions.find((v) => v.version === '2.0.0').chains[8453];
    const saved = { ...set2 };
    Object.assign(set2, {
      core: '0x00000000000000000000000000000000000000c0', hub: '0x00000000000000000000000000000000000000a1',
      solver: '0x00000000000000000000000000000000000000a2', router: '0x00000000000000000000000000000000000000a3',
      quoter: '0x00000000000000000000000000000000000000a4',
    });
    try {
      const R = '0x00000000000000000000000000000000000000b0';
      const enc = (fn, nativeIn) => decodeQuote({ chainId: 8453, version: '2.0.0', fn, tokenIn: base.weth, tokenOut: base.usdc,
        amountIn: '1000000', nativeIn, recipient: R, deadline: '9999999999' }, '0x');
      // mutant: drop the nativeIn test from the previewAndEncode guard in parsePreparedRequest -> the pair is decoded
      check('input: decode previewAndEncode/WithMinOut with nativeIn: true -> 400 bad_request',
        ['previewAndEncode', 'previewAndEncodeWithMinOut'].every((fn) => { const d = enc(fn, true); return !d.ok && d.status === 400 && d.code === 'bad_request' && /nativeIn/.test(d.message); }));
      check('input: decode previewAndEncode with nativeIn: false passes the guard',
        ['previewAndEncode', 'previewAndEncodeWithMinOut'].every((fn) => { const d = enc(fn, false); return !/nativeIn/.test(d.message ?? '') && d.code !== 'bad_version'; }));
    } finally {
      Object.assign(set2, saved);
    }
  }
  // ── Staking: two independent deployments, each pinned by (chainId, address, codehash). ──
  // Test chainIds 31337 and 31338 stand for the two deployments; the same address on both is the
  // case CREATE produces from one deployer and nonce, so only the chainId and the code tell them apart.
  try {
    const v = await import('viem');
    const gen = await load('src/abis/staking.generated.ts');
    const { STAKING_ABI } = await load('src/abis/staking.ts');
    const cfg = await load('src/config/staking.ts');
    const { handleVersion } = await load('worker/version.ts');
    const { formatAbiItem } = await import('viem/utils');
    const canon = (abi) => abi.map((x) => (x.type === 'constructor' ? 'constructor' : `${x.type} ${formatAbiItem(x)}`));

    // api_staking_abi_parity_with_src. The generated file is the compiler's ABI of the staking
    // source at STAKING_ABI_SOURCE_REVISION (scripts/gen-staking-abi.mjs --check proves that against
    // a checkout); here: the file is unedited, and the ABI the worker uses is that file, item for item.
    check('staking abi: the generated file hashes to its recorded digest (no hand edit)',
      v.keccak256(v.toBytes(JSON.stringify(gen.STAKING_ABI))) === gen.STAKING_ABI_DIGEST
      && /^[0-9a-f]{40}$/.test(gen.STAKING_ABI_SOURCE_REVISION));
    // api_staking_abi_interface_pin. The digest above is self-attested (a hand edit can rewrite it);
    // this pin is not: the item count and the hash of the whole ABI (names, inputs, outputs,
    // mutability), fixed here and never read from the file. CI recompiles the revision the file
    // names and runs gen-staking-abi.mjs --check; a new interface changes this pin with the file.
    check('staking abi: 174 items whose content hashes to the interface pinned in this suite, not to the file\'s own digest',
      gen.STAKING_ABI.length === 174
      && v.keccak256(v.toBytes(JSON.stringify(gen.STAKING_ABI))) === '0x854d437b9f3e47e55a17eb278017ba2c3f0ef32a6d2bb5577812419ec50309ef');
    const served = canon(STAKING_ABI);
    const fromSrc = canon(gen.STAKING_ABI);
    check('staking abi: the worker ABI is the generated one, no phantom item and none missing',
      served.length === fromSrc.length && served.every((k, i) => k === fromSrc[i])
      && JSON.stringify(STAKING_ABI) === JSON.stringify(gen.STAKING_ABI));
    const errs = (name) => STAKING_ABI.filter((x) => x.type === 'error' && x.name === name).length;
    const decodes = (name) => {
      try { return v.decodeErrorResult({ abi: STAKING_ABI, data: v.toFunctionSelector(`${name}()`) }).errorName === name; } catch { return false; }
    };
    check('staking abi: Staking__AlreadyFunded is not in the source, so not in the ABI',
      errs('Staking__AlreadyFunded') === 0 && !decodes('Staking__AlreadyFunded'));
    check('staking abi: reverts the source can raise decode by name (UtilTooHigh, EnforcedPause, StaleEquity, PaidIntoBreach, EmissionNotEnded)',
      ['Staking__UtilTooHigh', 'EnforcedPause', 'Staking__StaleEquity', 'Staking__PaidIntoBreach', 'Staking__EmissionNotEnded'].every(decodes));
    const report = {
      backing: 2n ** 256n - 1n, owed: 1n, surplus: 0n, deficit: 0n, solvent: true, collateralRatioWad: 10n ** 18n + 1n,
      totalStaked: 10n ** 18n, totalDebt: 0n, rewardReserve: 1n, protocolReserve: 0n, pendingDistribution: 0n, totalBadDebt: 0n, totalUncollectedInterest: 0n,
    };
    const solvencyRet = v.encodeFunctionResult({ abi: STAKING_ABI, functionName: 'solvency', result: report });
    const back = v.decodeFunctionResult({ abi: STAKING_ABI, functionName: 'solvency', data: solvencyRet });
    check('staking abi: solvency() round-trips the SolvencyReport struct (uint256 max, 1 wei)',
      Object.keys(report).every((k) => back[k] === report[k]));

    // staking_config_absent_is_not_zero_address
    const ADDR = '0x00000000000000000000000000000000005fa1e0';
    const CODE_A = '0x6080604052348015600e575f5ffd5b50600a';
    const CODE_B = '0x6080604052348015600e575f5ffd5b50600b';
    const depA = { chainId: 31337, address: ADDR, codehash: v.keccak256(CODE_A) };
    const depB = { chainId: 31338, address: ADDR, codehash: v.keccak256(CODE_B) };
    check('staking config: the published source configures no deployment -> not_deployed, on any chain id',
      Object.keys(cfg.STAKING_DEPLOYMENTS).length === 0
      && [31337, 31338, 1, 0, -1, 2 ** 53, NaN].every((id) => { const r = cfg.stakingDeployment(id); return !r.ok && r.code === 'not_deployed'; })
      && cfg.stakingChainIds().length === 0);
    const bad = (entry, key = entry.chainId) => {
      cfg.STAKING_DEPLOYMENTS[key] = entry;
      try { const r = cfg.stakingDeployment(key); return !r.ok && r.code === 'bad_config'; } finally { delete cfg.STAKING_DEPLOYMENTS[key]; }
    };
    check('staking config: the zero address is never a deployment (absent is not zero)', bad({ ...depA, address: ZERO }));
    check('staking config: a zero codehash, or the codehash of no code, is never a pin',
      bad({ ...depA, codehash: `0x${'0'.repeat(64)}` }) && bad({ ...depA, codehash: v.keccak256('0x') }) && bad({ ...depA, codehash: undefined }));
    check('staking config: an entry whose chainId is not its key is refused', bad(depA, 31338));
    check('staking config: a 19- or 21-byte address, or one nibble short or long, is refused',
      [ADDR.slice(0, -2), `${ADDR}00`, ADDR.slice(0, -1), `${ADDR}0`].every((address) => bad({ ...depA, address })));
    // staking_config_address_checksum (EIP-55). Mixed case must be the checksum case; all-lowercase
    // carries no checksum and is accepted; all-uppercase is not a checksum form and is refused. What
    // the lookup returns is the checksum form, so the manifest never republishes an address a strict
    // consumer refuses. viem's getAddress is the oracle, not the code under test.
    const lower = '0xabcdef0000000000000000000000000000000001';
    const sum = v.getAddress(lower);
    const upper = `0x${lower.slice(2).toUpperCase()}`;
    const flipAt = 2 + sum.slice(2).search(/[a-f]/i);
    const flipped = sum.slice(0, flipAt) + (sum[flipAt] === sum[flipAt].toLowerCase() ? sum[flipAt].toUpperCase() : sum[flipAt].toLowerCase()) + sum.slice(flipAt + 1);
    const okAs = (address, expect) => {
      cfg.STAKING_DEPLOYMENTS[31337] = { ...depA, address };
      try { const r = cfg.stakingDeployment(31337); return r.ok && r.deployment.address === expect; } finally { delete cfg.STAKING_DEPLOYMENTS[31337]; }
    };
    check('staking config: a mixed-case address with a wrong EIP-55 checksum is refused (one letter flipped)',
      flipAt > 1 && flipped !== sum && bad({ ...depA, address: flipped }) && bad({ ...depA, address: '0xAbCdEf0000000000000000000000000000000001' }));
    check('staking config: all-uppercase is not a checksum form and is refused', upper !== sum && bad({ ...depA, address: upper }));
    // Boundary: this address has hex letters where the hash nibble is exactly 8, the lowest that upper-cases.
    const nib8 = '0xabcdef0000000000000000000000000000000006';
    const nib8Hash = v.keccak256(v.stringToBytes(nib8.slice(2))).slice(2);
    check('staking config: all-lowercase and the correct checksum are accepted and both resolve to the checksum form (hash nibble 8 included)',
      okAs(lower, sum) && okAs(sum, sum) && okAs(ADDR, v.getAddress(ADDR))
      && nib8Hash[2] === '8' && nib8Hash[4] === '8' && okAs(nib8, v.getAddress(nib8)) && okAs(v.getAddress(nib8), v.getAddress(nib8)));
    // Seeded PRNG: 64 random addresses; lowercase passes and resolves to viem's checksum, one random
    // letter flipped on the checksum form fails, unless the address has no letter at all.
    let aseed = 0x5eed0055;
    const arnd = () => { aseed = (aseed * 1103515245 + 12345) >>> 0; return aseed; };
    const fuzzAddr = Array.from({ length: 64 }, () => `0x${Array.from({ length: 40 }, () => (arnd() >>> 16 & 15).toString(16)).join('')}`);
    check('staking config: 64 seeded addresses: lowercase -> checksum form; one letter flipped on the checksum form -> refused',
      fuzzAddr.every((a) => {
        const s = v.getAddress(a);
        const letters = [...s.slice(2)].map((c, i) => (/[a-z]/i.test(c) ? i + 2 : -1)).filter((i) => i >= 0);
        if (!okAs(a, s) || !okAs(s, s)) return false;
        if (letters.length === 0) return true;
        const i = letters[arnd() % letters.length];
        const f = s.slice(0, i) + (s[i] === s[i].toLowerCase() ? s[i].toUpperCase() : s[i].toLowerCase()) + s.slice(i + 1);
        return bad({ ...depA, address: f });
      }));
    // staking_config_lookup_is_projected: the lookup hands out {chainId, address, codehash} and
    // nothing else from the entry, so no extra field reaches a reader.
    cfg.STAKING_DEPLOYMENTS[31337] = { ...depA, rpcs: ['http://example.invalid'], name: 'X' };
    try {
      const r = cfg.stakingDeployment(31337);
      check('staking config: the lookup returns exactly {chainId, address, codehash} from an entry with extra fields',
        r.ok && JSON.stringify(Object.keys(r.deployment).sort()) === '["address","chainId","codehash"]');
    } finally { delete cfg.STAKING_DEPLOYMENTS[31337]; }
    Object.assign(cfg.STAKING_DEPLOYMENTS, { 31337: depA, 31338: depB });
    try {
      const a = cfg.stakingDeployment(31337);
      const b = cfg.stakingDeployment(31338);
      check('staking config: two independent deployments at one address resolve each to its own codehash',
        a.ok && b.ok && a.deployment.codehash === depA.codehash && b.deployment.codehash === depB.codehash
        && cfg.stakingChainIds().join() === '31337,31338' && !cfg.stakingDeployment(31339).ok);
    } finally {
      delete cfg.STAKING_DEPLOYMENTS[31337];
      delete cfg.STAKING_DEPLOYMENTS[31338];
    }
    // version_reports_commit_sha. Seeded PRNG: the same 64 SHAs every run.
    let seed = 0x5eed1112;
    const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed; };
    const sha = () => Array.from({ length: 5 }, () => rnd().toString(16).padStart(8, '0')).join('');
    const shas = Array.from({ length: 64 }, sha);
    const served2 = await Promise.all(shas.map(async (s) => (await handleVersion({ COMMIT_SHA: s }).json()).commit));
    check('version: /api/version reports the deploy commit it was given, 64 seeded SHAs',
      served2.every((c, i) => c === shas[i]));
    const s0 = shas[0];
    const refused = [undefined, '', 'main', s0.slice(1), `${s0}0`, `${s0}\n`, ` ${s0}`, s0.toUpperCase(), `0x${s0}`, '0'.repeat(40)];
    const answers = await Promise.all(refused.map(async (s) => { const r = handleVersion({ COMMIT_SHA: s }); return [r.status, await r.json()]; }));
    check('version: absent or malformed COMMIT_SHA -> commit null and commitKnown false, never a guess',
      answers.every(([st, b]) => st === 200 && b.commit === null && b.commitKnown === false));
  } catch (e) {
    check(`staking and version checks ran to the end (${e?.stack ?? e})`, false);
  }

  // ── USD value (worker/usd.ts): Quoter netOuts through one Multicall3 call on the caller's node.
  // Each check names, in its comment, the mutant of worker/usd.ts that turns it red.
  {
    const { prepareUsd, decodeUsd: decodeUsdRaw, MULTICALL3, UINT128_MAX } = await load('worker/usd.ts');
    // A throw is a red check of its own (code 'threw'), never a crash that hides which guard broke.
    const decodeUsd = (req, res, hash) => { try { return decodeUsdRaw(req, res, hash); } catch (e) { return { ok: false, code: 'threw', message: String(e?.message ?? e) }; } };
    const { callTool, MCP_TOOLS } = await load('worker/mcp.ts');
    const { parseAbi, decodeFunctionData: dfd, encodeFunctionResult: efr, decodeFunctionResult: dfr, encodeErrorResult } = await import('viem');
    const MC = parseAbi([
      'struct Call3 { address target; bool allowFailure; bytes callData; }',
      'struct Result { bool success; bytes returnData; }',
      'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
      'function getBlockNumber() view returns (uint256 blockNumber)',
      'function decimals() view returns (uint8)',
    ]);
    const T = '0x00000000000000000000000000000000000000A1';
    const X = (i) => `0x${(0xB0 + i).toString(16).padStart(40, '0')}`;
    const BLOCK = 38_000_000n;
    const ok = (returnData) => ({ success: true, returnData });
    const fail = (returnData = '0x') => ({ success: false, returnData });
    const blockOf = (b = BLOCK) => ok(efr({ abi: MC, functionName: 'getBlockNumber', result: b }));
    const dec = (d) => ok(efr({ abi: MC, functionName: 'decimals', result: d }));
    // A previewPlan answer whose route walks `path` (2+ tokens) and nets `netOut`.
    const pp = (path, amountIn, netOut, hopIns = [], canExecute = netOut > 0n) => {
      const hops = path.slice(1).map((to, i) => ({ tokenIn: path[i], tokenOut: to, amountIn: hopIns[i] ?? amountIn, expectedOut: netOut, legs: [leg(1, hopIns[i] ?? amountIn, netOut)] }));
      const route = { hops, totalOut: netOut, singleOut: netOut, singleOutFloor: 0n, expectedImpactBps: 0n, confidenceWad: 0n, estGas: 1n, hasSurplus: false, isV4Bundle: false };
      const pv = { route, grossOut: netOut, protocolFee: 0n, safetyBuffer: 0n, netOut, ironFloor: 0n, userMinOut: 0n, effectiveMinOut: 0n, estGas: 1n, hops: BigInt(hops.length), legs: BigInt(hops.length), topology: 0, bridgeUsed: ZERO, canExecute };
      return ok(efr({ abi: QUOTER_ABI, functionName: 'previewPlan', result: [pv, route, false] }));
    };
    const agg = (entries) => efr({ abi: MC, functionName: 'aggregate3', result: entries });
    const callsOf = (body) => dfd({ abi: MC, data: body.call.data }).args[0];
    // The reference ladder of the marginal price runs in the LAST calls, each pinned at the block hash of the
    // first one. `ladderAnswer` prices every ladder leg at 1.5 USD per whole T (T -> WETH 5e-4 WETH;
    // WETH -> USDC 3000). `answerPart` answers one prepared later call: a value part (header block,
    // decimals(T), decimals(D)) from `entries` in main's stage-2 layout [block, dT, dD, ...legs of every via],
    // matched by calldata; a ladder part (header block only) with `lad`. `runParts` keeps answering `next`
    // until the sequence completes; decodeUsd2 runs stage 1 at the block hash `hash` and then every part.
    const H0 = `0x${'c1'.repeat(32)}`;
    const WETHS = Object.values(CHAINS).map((c) => c.weth.toLowerCase());
    const ladderAnswer = (c) => {
      const [ti, to, a] = dfd({ abi: QUOTER_ABI, data: c.callData }).args;
      return pp([ti, to], a, WETHS.includes(to.toLowerCase()) ? (a * 5n) / 10_000n : WETHS.includes(ti.toLowerCase()) ? (a * 3_000_000_000n) / ONE : (a * 1_500_000n) / ONE);
    };
    const { encodeFunctionData: efd } = await import('viem');
    const viaLegData = (req) => req.vias.flatMap((v) => (v.path.length === 2 ? [[v.path[0], v.path[1], BigInt(req.amountIn)]]
      : [[v.path[0], v.path[1], BigInt(req.amountIn)], [v.path[1], v.path[2], BigInt(v.ref)]]))
      .map((args) => efd({ abi: QUOTER_ABI, functionName: 'previewPlan', args }).toLowerCase());
    const isValuePart = (nx) => callsOf(nx)[1]?.callData === '0x313ce567';
    const answerPart = (nx, entries, lad = ladderAnswer) => {
      const cs = callsOf(nx);
      const blk = entries?.[0] ?? blockOf(BigInt(nx.request.blockNumber));
      if (!isValuePart(nx)) return agg([blk, ...cs.slice(1).map(lad)]);
      const keys = viaLegData(nx.request);
      return agg([blk, entries[1], entries[2], ...cs.slice(3).map((c) => entries[3 + keys.indexOf(c.callData.toLowerCase())] ?? fail())]);
    };
    const runParts = (out, entries, lad, seen = []) => {
      for (let i = 0; i < 12 && out.ok && out.body.complete === false; i++) {
        seen.push(out.body.next);
        out = decodeUsd(out.body.next.request, answerPart(out.body.next, entries, lad));
      }
      return out;
    };
    const decodeUsd2 = (req, res, hash = H0, lad) => runParts(decodeUsd(req, res, hash), undefined, lad);
    const A = 2n * ONE;
    const p1 = prepareUsd(8453, null, T, A);
    const r1 = p1.body.request;
    // Parity vector, the same numbers as the SDK test: dT 18, dD 6, A 2e18; direct 5000000;
    // T->WETH 1e15, WETH->USDC(1e18) 3000000000 -> WETH via 3000000 -> value 3000000, "3".
    // The unit price is the marginal price read on the reference ladder of the second call, never
    // usdValue / A: with no reference measured it is "not measured" (it was "1.5", the average, in one call).
    const parityEntries = [blockOf(), dec(18), dec(6), pp([T, base.usdc], A, 5_000_000n), pp([T, base.weth], A, 10n ** 15n), pp([base.weth, base.usdc], ONE, 3_000_000_000n)];
    const par1 = decodeUsd(r1, agg(parityEntries));
    // No block hash: the value as before the ladder (one call, complete), the marginal fields "not measured".
    // mutant: a hashless stage 1 returns the ladder at 'latest' (unpinned) or nulls the value
    check('usd parity vector stage 1 without blockHash: complete in one call (as before), value 3000000, unitPrice "not measured" with the blockHash reason',
      par1.ok && par1.body.complete === true && par1.body.usdValue === '3000000' && par1.body.usd === '3' && par1.body.unitPrice === 'not measured'
      && par1.body.marginalUnitPrice === 'not measured' && par1.body.impactBps === null && /blockHash/.test(par1.body.reference?.reason ?? '')
      && par1.body.rpc.requests === 1 && callsOf(p1.body).length === 6);
    const par1h = decodeUsd(r1, agg(parityEntries), H0);
    // mutant: stage 1 completes for a token whose decimals() read (no ladder); mutant: ladder joined to a value call
    check('usd parity vector stage 1 at a block hash: `next` is ladder part 1 of 2 (header block only, 2 rungs x 2 legs), pinned at the hash, prior = [stage-1 hex]',
      par1h.ok && par1h.body.complete === false && par1h.body.next.request.stage === 2 && par1h.body.next.request.vias.length === 2
      && par1h.body.next.request.tokenDecimals === 18 && JSON.stringify(par1h.body.next.rpcRequest.params[1]) === JSON.stringify({ blockHash: H0, requireCanonical: true })
      && par1h.body.next.request.blockNumber === String(BLOCK) && JSON.stringify(par1h.body.next.request.prior) === JSON.stringify([agg(parityEntries)])
      && !isValuePart(par1h.body.next) && callsOf(par1h.body.next).length === 1 + 2 * 2);
    const parNoRef = decodeUsd2(r1, agg(parityEntries), undefined, () => fail());
    // mutant M-j: min -> max over vias (b < a -> b > a); mutant: unitPrice := usdValue / amountIn
    check('usd parity vector, no reference rung measured: value 3000000, usd "3", unitPrice "not measured" (was "1.5"), label USD (via USDC), three requests',
      parNoRef.ok && parNoRef.body.complete && parNoRef.body.usdValue === '3000000' && parNoRef.body.usd === '3' && parNoRef.body.unitPrice === 'not measured'
      && parNoRef.body.marginalUsdValue === null && parNoRef.body.impactBps === null && parNoRef.body.reference?.reason === 'no reference rung measured'
      && parNoRef.body.label === 'USD (via USDC)' && parNoRef.body.rpc.requests === 3 && parNoRef.body.blockNumber === String(BLOCK));
    const par = decodeUsd2(r1, agg(parityEntries));
    check('usd parity vector, ladder at 1.5 USD per T: rung 1 (1e17) final, unitPrice = marginalUnitPrice "1.5", marginalUsd "3", impactBps 0',
      par.ok && par.body.unitPrice === '1.5' && par.body.marginalUnitPrice === '1.5' && par.body.marginalUsd === '3' && par.body.impactBps === 0
      && par.body.reference.chosen === 1 && par.body.reference.final === true && par.body.reference.rungs.map((g) => g.amountIn).join() === [10n ** 14n, 10n ** 17n, A].join());
    // mutant: bps = diff*10000/min instead of /max
    check('usd parity vector: spread {min 3000000, max 5000000, diff 2000000, bps 4000}',
      par.ok && JSON.stringify(par.body.spread) === JSON.stringify({ min: '3000000', max: '5000000', diff: '2000000', bps: '4000' }));
    // mutant: the WETH via scaled by outX*outD without / refX
    check('usd parity vector: WETH via measured at 3000000, scaledFrom 1e18',
      par.ok && par.body.vias[1].status === 'measured' && par.body.vias[1].usd === '3000000' && par.body.vias[1].scaledFrom === String(ONE));
    // mutant: the aggregate3 targets taken from anything but the registry Quoter / Multicall3
    const c1 = callsOf(p1.body);
    check('usd prepare: one aggregate3 to Multicall3 = block, 2 decimals, 3 Quoter previewPlan calls at the registry Quoter',
      p1.body.call.to === MULTICALL3 && c1.length === 6 && c1[0].target === MULTICALL3 && c1.slice(3).every((c) => c.target === DEPLOYMENTS.versions.find((d) => d.version === '1.0.0').chains[8453].quoter)
      && c1.every((c) => c.allowFailure === true) && p1.body.rpcRequest.params[1] === 'latest');
    // agree: both vias equal -> spread bps 0 (mutant: spread only from 3 measured vias)
    const agree = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), pp([T, base.usdc], A, 3_000_000n), pp([T, base.weth], A, 10n ** 15n), pp([base.weth, base.usdc], ONE, 3_000_000_000n)]));
    check('usd agree: two equal vias -> spread bps 0, value 3000000', agree.ok && agree.body.usdValue === '3000000' && agree.body.spread?.bps === '0');
    // one via reverts inside the multicall (mutant: drop the success test -> "undecodable", not the reason)
    const revert = encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: ['no route'] });
    const one = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), fail(revert), pp([T, base.weth], A, 10n ** 15n), pp([base.weth, base.usdc], ONE, 3_000_000_000n)]));
    check('usd one via reverts: not measured with the decoded reason; the value comes from the other via, no spread',
      one.ok && one.body.vias[0].status === 'not measured' && /call reverted: Error\(no route\)/.test(one.body.vias[0].reason)
      && one.body.usdValue === '3000000' && one.body.spread === null);
    // all fail (mutant: no measured via -> 0n instead of null)
    const none = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), fail(), fail(), pp([base.weth, base.usdc], ONE, 3_000_000_000n)]), undefined, () => fail());
    check('usd all vias fail: usdValue null, usd and unitPrice "not measured", never 0',
      none.ok && none.body.usdValue === null && none.body.usd === 'not measured' && none.body.unitPrice === 'not measured' && !JSON.stringify(none.body).includes('"usd":"0"'));
    // empty route and netOut 0 (mutant: drop the netOut === 0 test -> a measured via worth 0)
    const zero = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), pp([T, base.usdc], A, 0n), pp([T, base.weth], A, 10n ** 15n), pp([base.weth, base.usdc], ONE, 0n)]));
    check('usd netOut 0 on every via: not measured (absent is not zero)',
      zero.ok && zero.body.usdValue === null && zero.body.vias.every((v) => v.status === 'not measured' && /netOut is 0/.test(v.reason)));
    // A leg the Quoter itself says cannot execute (canExecute false) is not a measurement of what the token
    // fetches, whatever netOut it reports. mutant: drop the canExecute test in measureLeg -> it is priced
    const noExec = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), pp([T, base.usdc], A, 5_000_000n, [], false),
      pp([T, base.weth], A, 10n ** 15n, [], false), pp([base.weth, base.usdc], ONE, 3_000_000_000n, [], false)]));
    check('usd canExecute false on every leg: not measured (the Quoter\'s own verdict), value null',
      noExec.ok && noExec.body.usdValue === null && noExec.body.usd === 'not measured'
      && noExec.body.vias.length > 0 && noExec.body.vias.every((v) => v.status === 'not measured' && /cannot execute/.test(v.reason)));
    const oneNoExec = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), pp([T, base.usdc], A, 5_000_000n),
      pp([T, base.weth], A, 10n ** 15n, [], false), pp([base.weth, base.usdc], ONE, 3_000_000_000n)]));
    check('usd canExecute false on the T -> WETH leg only: that via is not measured, the others still are',
      oneNoExec.ok && oneNoExec.body.vias.some((v) => v.status === 'not measured' && /cannot execute/.test(v.reason))
      && oneNoExec.body.vias.some((v) => v.status !== 'not measured'));
    const empty = ok(efr({ abi: QUOTER_ABI, functionName: 'previewPlan', result: [{ route: { hops: [], totalOut: 0n, singleOut: 0n, singleOutFloor: 0n, expectedImpactBps: 0n, confidenceWad: 0n, estGas: 0n, hasSurplus: false, isV4Bundle: false }, grossOut: 0n, protocolFee: 0n, safetyBuffer: 0n, netOut: 7n, ironFloor: 0n, userMinOut: 0n, effectiveMinOut: 0n, estGas: 0n, hops: 0n, legs: 0n, topology: 0, bridgeUsed: ZERO, canExecute: false }, { hops: [], totalOut: 0n, singleOut: 0n, singleOutFloor: 0n, expectedImpactBps: 0n, confidenceWad: 0n, estGas: 0n, hasSurplus: false, isV4Bundle: false }, false] }));
    // mutant: drop the hops.length === 0 test (netOut 7 with no route would count)
    const emp = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), empty, fail(), fail()]));
    check('usd empty route: not measured even when netOut is non-zero', emp.ok && emp.body.vias[0].reason === 'empty route' && emp.body.usdValue === null);
    // mutant: drop the routeIsConsistent test (a route for other tokens would be priced)
    const wrong = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), pp([base.weth, base.usdc], A, 5_000_000n), fail(), fail()]));
    check('usd a route that does not connect the leg tokens is not measured', wrong.ok && /does not connect/.test(wrong.body.vias[0].reason) && wrong.body.usdValue === null);
    // A = 0 and A > uint128 (mutant: drop the upper bound)
    check('usd amount 0 and 2^128 refused (bad_amount) at prepare and at decode, never a value of 0',
      [0n, UINT128_MAX + 1n].every((a) => { const p = prepareUsd(8453, null, T, a); const d = decodeUsd({ ...r1, amountIn: a.toString() }, agg(parityEntries)); return !p.ok && p.code === 'bad_amount' && !d.ok && d.code === 'bad_amount'; })
      && prepareUsd(8453, null, T, UINT128_MAX).ok);
    // T = USDC: identity, no Quoter call (mutant: drop the identity branch -> a USDC->USDC via)
    const pU = prepareUsd(8453, null, base.usdc, 10_000_000n);
    const idt = decodeUsd(pU.body.request, agg([blockOf(), dec(6)]));
    const idtNoDec = decodeUsd(pU.body.request, agg([blockOf(), fail()]));
    // mutant: identity unitPrice hard-coded "1" (or usd formatted without the measured decimals)
    check('usd T = USDC unreadable decimals: usd and unitPrice both "not measured", never unitPrice "1" alone',
      idtNoDec.ok && idtNoDec.body.usdValue === '10000000' && idtNoDec.body.usd === 'not measured' && idtNoDec.body.unitPrice === 'not measured');
    check('usd T = USDC: one aggregate3 = block + decimals(USDC), no Quoter call; identity via, usd "10", unitPrice "1", block read',
      callsOf(pU.body).length === 2 && callsOf(pU.body)[1].target === base.usdc && idt.ok && idt.body.blockNumber === String(BLOCK) && idt.body.dollarDecimals === 6 && idt.body.vias.length === 1 && idt.body.vias[0].status === 'identity'
      && idt.body.usdValue === '10000000' && idt.body.usd === '10' && idt.body.unitPrice === '1' && idt.body.spread === null);
    // T = WETH: no via WETH (mutant: drop the T == WETH test -> a WETH->WETH leg)
    const pW = prepareUsd(8453, null, base.weth, ONE);
    check('usd T = WETH: the direct via only (one Quoter call)', callsOf(pW.body).length === 4 && pW.body.request.vias.length === 1);
    // decimals failure (mutant: a failed decimals read defaulting to 18)
    const nodec = decodeUsd(r1, agg([blockOf(), fail(), dec(6), ...parityEntries.slice(3)]));
    check('usd decimals of the token unreadable: tokenDecimals null, unitPrice "not measured", value still measured',
      nodec.ok && nodec.body.tokenDecimals === null && nodec.body.unitPrice === 'not measured' && nodec.body.usdValue === '3000000' && nodec.body.usd === '3');
    // Route-discovered X: direct T -> X0 -> USDC; stage 1, run at block hash HASH, answers with the
    // second call pinned at that hash (EIP-1898, requireCanonical) and at its block number.
    const HASH = `0x${'ab'.repeat(32)}`;
    const discEntries = [blockOf(), dec(18), dec(6), pp([T, X(0), base.usdc], A, 5_000_000n, [A, 40n * ONE]), pp([T, base.weth], A, 10n ** 15n), pp([base.weth, base.usdc], ONE, 3_000_000_000n)];
    const disc = decodeUsd(r1, agg(discEntries), HASH);
    const nx = disc.ok && disc.body.next;
    const pinOf = (h) => JSON.stringify({ blockHash: h, requireCanonical: true });
    // mutant: rpcRequest at 'latest' or at the block number instead of the stage-1 block hash
    // (M-a: stage 2 pinned by number; M-c: requireCanonical false; M-f: decode ignores usd.blockHash)
    check('usd route-discovered X: stage 1 returns `next` with 3 vias, pinned at the stage-1 block hash with requireCanonical, ref = the X spent by the route',
      disc.ok && disc.body.complete === false && nx.request.vias.length === 3 && JSON.stringify(nx.rpcRequest.params[1]) === pinOf(HASH)
      && nx.request.blockHash === HASH && nx.request.blockNumber === String(BLOCK)
      && nx.request.vias[2].path[1].toLowerCase() === X(0).toLowerCase() && nx.request.vias[2].ref === String(40n * ONE) && callsOf(nx).length === 3 + 1 + 2 + 2 && isValuePart(nx));
    const st2 = [blockOf(), dec(18), dec(6), pp([T, X(0), base.usdc], A, 5_000_000n, [A, 40n * ONE]), pp([T, base.weth], A, 10n ** 15n), pp([base.weth, base.usdc], ONE, 3_000_000_000n), pp([T, X(0)], A, 40n * ONE), pp([X(0), base.usdc], 40n * ONE, 4_000_000n)];
    const fin = runParts(disc, st2);
    check('usd stage 2: three vias from one block (one value call of 8, as before the ladder), then 2 ladder calls: rpc.requests 4, value = min (3000000), X via 4000000',
      fin.ok && fin.body.complete && fin.body.rpc.requests === 4 && fin.body.vias.length === 3 && fin.body.vias[2].usd === '4000000' && fin.body.usdValue === '3000000');
    // mutant: drop the pinned-block check
    const stale = decodeUsd(nx.request, agg([blockOf(BLOCK + 1n), ...st2.slice(1)]));
    check('usd stage 2 from another block is refused (result_mismatch), never mixed blocks', !stale.ok && stale.code === 'result_mismatch');
    // caller cannot add a via that is an anchor (mutant: drop the seen-set test)
    const forged = { ...nx.request, vias: [...nx.request.vias.slice(0, 2), { path: [T, base.weth, base.usdc], ref: '1' }] };
    check('usd stage 2 refuses a discovered via through WETH or the dollar token', decodeUsd(forged, answerPart(nx, st2)).code === 'bad_request');
    // cap 8 (mutant: room = MAX_VIAS instead of MAX_VIAS - vias already there)
    const many = [T, ...Array.from({ length: 9 }, (_, i) => X(i)), base.usdc];
    const cap = decodeUsd(r1, agg([blockOf(), dec(18), dec(6), pp(many, A, 5_000_000n), pp([T, base.weth], A, 10n ** 15n), pp([base.weth, base.usdc], ONE, 3_000_000_000n)]), HASH);
    check('usd cap: a route crossing 9 tokens gives 8 vias in all (direct, WETH, 6 discovered)', cap.ok && cap.body.next.request.vias.length === 8);
    // entry count mismatch (mutant: drop the length check)
    check('usd result with a missing entry is refused', decodeUsd(r1, agg(parityEntries.slice(0, 5))).code === 'result_mismatch');
    // a block entry that succeeded with bytes that are not a uint256 (mutant: decode the block without the try)
    check('usd result whose block entry is unreadable is refused (result_mismatch), no throw', decodeUsd(r1, agg([ok('0x'), ...parityEntries.slice(1)])).code === 'result_mismatch');
    // Robinhood: the dollar token is USDG and the label says so (mutant: one label for every chain)
    const rh = DEPLOYMENTS.versions.some((d) => d.chains[4663] && d.chains[4663].quoter !== ZERO);
    check('usd label: USD (via USDG) on Robinhood Chain', !rh || prepareUsd(4663, null, T, A).body.label === 'USD (via USDG)');

    // The block on Arbitrum chains. A node at tag `tag`: on Arbitrum and Robinhood Chain (Orbit)
    // block.number, so Multicall3.getBlockNumber, is the L1 block and ArbSys(0x64).arbBlockNumber()
    // is the block the tag names (measured live 11-20: Arbitrum tag 525778791 -> getBlockNumber
    // 26452919). Elsewhere 0x64 has no code: success with no data. `rest` answers calls 1..n.
    const ARBSYS_ADDR = '0x0000000000000000000000000000000000000064';
    const L1_BLOCK = 26_452_919n;
    const nodeAt = (chainId, body, tag, rest) => {
      const arb = [42161, 4663].includes(chainId);
      return agg(callsOf(body).map((c, i) => {
        if (c.target.toLowerCase() === ARBSYS_ADDR) return arb ? blockOf(tag) : ok('0x');
        if (c.target.toLowerCase() === MULTICALL3.toLowerCase()) return blockOf(arb ? L1_BLOCK : tag);
        return rest[i - 1] ?? ladderAnswer(c);
      }));
    };
    // Arbitrum, two stages (mutant: Multicall3.getBlockNumber on every chain -> stage 1 reports the
    // L1 block 26452919 and pins stage 2 to it)
    {
      const aU = CHAINS[42161].usdc, aW = CHAINS[42161].weth, TAG = 525_778_791n;
      const pa = prepareUsd(42161, null, T, A);
      const s1 = pa.ok ? decodeUsd(pa.body.request, nodeAt(42161, pa.body, TAG, [dec(18), dec(6),
        pp([T, X(0), aU], A, 5_000_000n, [A, 40n * ONE]), pp([T, aW], A, 10n ** 15n), pp([aW, aU], ONE, 3_000_000_000n)]), HASH) : pa;
      const nxa = s1.ok ? s1.body.next : undefined;
      // every later call, the ladder parts included, reads its block from ArbSys (a Multicall3 header answers the L1 block)
      const restA = [dec(18), dec(6), pp([T, X(0), aU], A, 5_000_000n, [A, 40n * ONE]), pp([T, aW], A, 10n ** 15n), pp([aW, aU], ONE, 3_000_000_000n),
        pp([T, X(0)], A, 40n * ONE), pp([X(0), aU], 40n * ONE, 4_000_000n)];
      let s2 = s1;
      for (let i = 0; i < 12 && s2.ok && s2.body.complete === false; i++) {
        s2 = decodeUsd(s2.body.next.request, nodeAt(42161, s2.body.next, TAG, isValuePart(s2.body.next) ? restA : []));
      }
      check('usd Arbitrum: the block is ArbSys.arbBlockNumber (the block RPC tags count), not the L1 block.number; stage 2 is pinned to it and completes there',
        pa.ok && callsOf(pa.body)[0].target.toLowerCase() === ARBSYS_ADDR && callsOf(pa.body)[0].callData === '0xa3b1b31d'
        && s1.ok && s1.body.blockNumber === String(TAG) && nxa?.request.blockNumber === String(TAG) && JSON.stringify(nxa?.rpcRequest.params[1]) === pinOf(HASH)
        && s2.ok && s2.body.complete && s2.body.blockNumber === String(TAG) && s2.body.usdValue === '3000000');
    }
    // Robinhood Chain (Orbit) at a given block (mutant M-i: 4663 left out of ARBSYS_BLOCK_CHAINS)
    if (rh) {
      const rU = CHAINS[4663].usdc;
      const pr = prepareUsd(4663, null, T, A);
      const vr = decodeUsd2(pr.body.request, nodeAt(4663, pr.body, 0x200n, [dec(18), dec(6), pp([T, rU], A, 2_000_000n), fail(), fail()]));
      check('usd Robinhood Chain: the block is read from ArbSys, the reported block is the tag block',
        callsOf(pr.body)[0].target.toLowerCase() === ARBSYS_ADDR && vr.ok && vr.body.blockNumber === '512' && vr.body.usdValue === '2000000');
    }
    // Base keeps Multicall3.getBlockNumber; 0x64 has no code there (mutant: ArbSys on every chain)
    {
      const vb = decodeUsd2(r1, nodeAt(8453, p1.body, BLOCK, parityEntries.slice(1)));
      check('usd Base: the block is Multicall3.getBlockNumber, not ArbSys',
        callsOf(p1.body)[0].target === MULTICALL3 && vb.ok && vb.body.blockNumber === String(BLOCK) && vb.body.usdValue === '3000000');
    }
    // ArbSys answers no data (mutant: the block decode without the try, or an error that names
    // Multicall3 on Arbitrum)
    {
      const pa = prepareUsd(42161, null, T, A);
      const na = decodeUsd(pa.body.request, agg([ok('0x'), dec(18), dec(6), fail(), fail(), fail()]));
      check('usd Arbitrum: ArbSys answers no data -> result_mismatch 422 naming ArbSys.arbBlockNumber, never a value at an unknown block',
        !na.ok && na.code === 'result_mismatch' && na.status === 422 && /ArbSys\.arbBlockNumber/.test(na.message));
    }

    // ── One block hash for both stages (EIP-1898). A pin by block NUMBER reads whatever block holds
    // that height when stage 2 runs: after a reorg at the same height it is another block, and the
    // height check still passes. A mock node: `canon` maps height -> fork of the canonical block,
    // `head` is what 'latest' names, `blockHash` is 'honour' | 'ignore' (answers at head) | 'reject'.
    // `plans(fork)` answers calls 1..n of a body. Hashes: fork byte + height.
    const hashOf = (n, fork = 0) => `0x${fork.toString(16).padStart(2, '0')}${n.toString(16).padStart(62, '0')}`;
    const mockNode = (head, plans, blockHash = 'honour') => {
      const node = { head, canon: new Map([[head, 0]]), blockHash, sent: [] };
      node.run = (prepared) => {
        const tag = prepared.rpcRequest.params[1];
        node.sent.push(tag);
        let n;
        if (tag === 'latest') n = node.head;
        else if (typeof tag === 'string') n = BigInt(tag);
        else {
          if (node.blockHash === 'reject') throw new Error('invalid argument 1: hex string expected');
          if (node.blockHash === 'ignore') n = node.head;
          else {
            const hit = [...node.canon].find(([h, f]) => hashOf(h, f) === tag.blockHash);
            if (!hit) throw new Error('header not found'); // replaced by a reorg: the node no longer serves it as canonical
            n = hit[0];
          }
        }
        const f = node.canon.get(n) ?? 0;
        return agg(callsOf(prepared).map((c, i) => (i === 0 ? blockOf(n) : (isValuePart(prepared) ? plans(f)[i - 1] : undefined) ?? ladderAnswer(c))));
      };
      node.advance = () => { node.head += 1n; node.canon.set(node.head, 0); };
      node.reorg = () => { for (const h of node.canon.keys()) node.canon.set(h, node.canon.get(h) + 1); };
      return node;
    };
    // Fork 0: the direct route crosses X0, X0 via 4000000, value 3000000. Fork 1 (the block that
    // replaced it at the same height): X0 -> USDC answers 1000000, so a mixed read would report less.
    const plansAt = (f) => [dec(18), dec(6), pp([T, X(0), base.usdc], A, 5_000_000n, [A, 40n * ONE]), pp([T, base.weth], A, 10n ** 15n),
      pp([base.weth, base.usdc], ONE, 3_000_000_000n), pp([T, X(0)], A, 40n * ONE), pp([X(0), base.usdc], 40n * ONE, f === 0 ? 4_000_000n : 1_000_000n)];
    const threw = (fn) => { try { fn(); return false; } catch { return true; } };
    {
      // prepare: the optional blockHash pins stage 1 (mutant: blockHash accepted but stage 1 left at 'latest')
      const h0 = hashOf(BLOCK);
      const ph = prepareUsd(8453, null, T, A, h0);
      check('usd prepare with blockHash: stage 1 pinned at {blockHash, requireCanonical: true}, request echoes blockHash',
        ph.ok && JSON.stringify(ph.body.rpcRequest.params[1]) === pinOf(h0) && ph.body.request.blockHash === h0);
      check('usd prepare without blockHash: stage 1 at latest, no blockHash in the request',
        p1.ok && p1.body.rpcRequest.params[1] === 'latest' && !('blockHash' in p1.body.request));
      // mutant: drop the blockHash shape check
      const badH = prepareUsd(8453, null, T, A, '0x1234');
      check('usd prepare with a blockHash that is not 32 bytes: 400 bad_request', !badH.ok && badH.code === 'bad_request' && badH.status === 400);

      // reorg between the two stages (mutant M-a: stage 2 pinned by number -> the replacing block answers, mixed value)
      const n = mockNode(BLOCK, plansAt);
      const s1 = decodeUsd(ph.body.request, n.run(ph.body), h0);
      const nxr = s1.ok ? s1.body.next : undefined;
      n.reorg();
      let r2;
      const lost = !!nxr && threw(() => { r2 = decodeUsd(nxr.request, n.run(nxr), h0); });
      check('usd reorg between stage 1 and stage 2: stage 2 is pinned at the stage-1 hash, the node refuses it, no value from mixed blocks',
        !!nxr && JSON.stringify(nxr.rpcRequest.params[1]) === pinOf(h0) && lost && r2 === undefined);
      // the same flow without a reorg completes at that block, value 3000000 (mutant: ref/min regressions)
      const n0 = mockNode(BLOCK, plansAt);
      const a1 = decodeUsd(ph.body.request, n0.run(ph.body), h0);
      let a2 = a1;
      for (let i = 0; i < 12 && a2.ok && a2.body.complete === false; i++) a2 = decodeUsd(a2.body.next.request, n0.run(a2.body.next), h0);
      check('usd every call at one hash, no reorg: complete, value 3000000, rpc.requests 4 (stage 1, value call, 2 ladder calls), every call pinned at the hash',
        a2.ok && a2.body.complete && a2.body.usdValue === '3000000' && a2.body.rpc.requests === 4 && n0.sent.length === 4 && n0.sent.every((t) => JSON.stringify(t) === pinOf(h0)));

      // missing hash (mutant M-b: fall back to a number pin -> `next` at the block number;
      // mutant M-e: "not measured" with usdValue '0')
      const nh = decodeUsd(r1, agg(discEntries));
      check('usd stage 1 decoded without blockHash and the route needs stage 2: "not measured" result (ok, complete), no `next`, no number pin, never 0',
        nh.ok && nh.body.complete === true && !('next' in nh.body) && nh.body.usdValue === null && nh.body.usd === 'not measured'
        && nh.body.unitPrice === 'not measured' && Array.isArray(nh.body.vias) && nh.body.vias.length === 0 && nh.body.rpc.requests === 1
        && typeof nh.body.reason === 'string' && /blockHash/.test(nh.body.reason));
      // a single-stage value needs no hash: one call is one block (mutant: not measured on every hashless decode)
      check('usd stage 1 without blockHash and no discovered via: still measured (one call is one block)', par.ok && par.body.usdValue === '3000000');
      // a stage-2 request without blockHash (pinned by number) is not measured (mutant M-h: decode it as before)
      const legacy = { ...nx.request }; delete legacy.blockHash;
      const lg = decodeUsd(legacy, answerPart(nx, st2));
      check('usd stage 2 request without blockHash: "not measured" result, never a value read at a number pin',
        lg.ok && lg.body.complete === true && lg.body.usdValue === null && lg.body.usd === 'not measured' && lg.body.vias.length === 0);
      // stage-2 blockHash malformed (mutant: drop the stage-2 hash shape check)
      check('usd stage 2 request with a malformed blockHash: 400 bad_request', decodeUsd({ ...nx.request, blockHash: '0xzz' }, answerPart(nx, st2)).code === 'bad_request');
      // request.blockHash and usd.blockHash disagree (mutant M-g: one silently wins)
      const clash = decodeUsd(ph.body.request, agg(discEntries), hashOf(BLOCK, 9));
      check('usd decode: usd.blockHash differs from request.blockHash -> 400 bad_request', !clash.ok && clash.code === 'bad_request');
      // request.blockHash alone is the echo of the prepared pin (mutant: only usd.blockHash read)
      const echo = decodeUsd(ph.body.request, agg(discEntries));
      check('usd decode: the blockHash echoed in the prepared request pins stage 2', echo.ok && JSON.stringify(echo.body.next?.rpcRequest.params[1]) === pinOf(h0));

      // header of another block: the caller read the header of BLOCK, ran stage 1 at latest = BLOCK+1
      // (mutant M-d: drop the stage-2 block check -> a value from two blocks)
      const nm = mockNode(BLOCK, plansAt);
      nm.advance();
      const m1 = decodeUsd(r1, nm.run(p1.body), hashOf(BLOCK));
      const m2 = m1.ok && m1.body.next ? decodeUsd(m1.body.next.request, nm.run(m1.body.next)) : m1;
      check('usd blockHash of another block than stage 1 ran at: stage 2 reads that block, result_mismatch 422, no value',
        m1.ok && m1.body.next?.request.blockNumber === String(BLOCK + 1n) && !m2.ok && m2.code === 'result_mismatch' && m2.status === 422);

      // node without blockHash support: ignores the object and answers at its head, or rejects it
      const ni = mockNode(BLOCK, plansAt, 'ignore');
      const i1 = decodeUsd(ph.body.request, ni.run(ph.body), h0);
      ni.advance();
      const i2 = i1.ok && i1.body.next ? decodeUsd(i1.body.next.request, ni.run(i1.body.next)) : i1;
      check('usd node that ignores blockHash and moved on: stage 2 refused (result_mismatch), no value from two blocks',
        i1.ok && !!i1.body.next && !i2.ok && i2.code === 'result_mismatch');
      const nr = mockNode(BLOCK, plansAt, 'reject');
      const ok1 = decodeUsd(r1, nr.run(p1.body));
      check('usd node that rejects blockHash: stage 1 at latest decodes to "not measured" without a hash, stage 2 is never pinned by number',
        threw(() => nr.run(ph.body)) && ok1.ok && ok1.body.usd === 'not measured' && !('next' in ok1.body) && nr.sent.every((t) => typeof t !== 'string' || t === 'latest'));
    }

    // Wiring: REST prepare (usd=1 only), decode { usd }, MCP tools.
    const sp = (q) => new URLSearchParams(q);
    const plain = prepareFromParams(sp('chain=base&in=WETH&out=USDC&amountIn=1000000000000000000'));
    const withUsd = prepareFromParams(sp('chain=base&in=WETH&out=USDC&amountIn=1000000000000000000&usd=1'));
    check('usd REST: prepare without usd=1 is unchanged (no usd block, request.usd absent)', plain.ok && !('usd' in plain.body) && !('usd' in plain.body.request));
    check('usd REST: prepare with usd=1 adds usd.in (Multicall3 call for the input) and request.usd = true',
      withUsd.ok && withUsd.body.usd.in.call.to === MULTICALL3 && withUsd.body.request.usd === true && withUsd.body.usd.in.request.token === base.weth);
    const tool = MCP_TOOLS.find((t) => t.name === 'decode_usd_value');
    const viaMcp1 = callTool('decode_usd_value', { request: r1, result: agg(parityEntries), blockHash: H0 });
    let viaMcp = viaMcp1, mcpCalls = 1;
    for (; mcpCalls < 12 && !viaMcp.isError && viaMcp.body.complete === false; mcpCalls++) {
      viaMcp = callTool('decode_usd_value', { request: viaMcp.body.next.request, result: answerPart(viaMcp.body.next) });
    }
    check('usd MCP: decode_usd_value is listed and returns the parity value in three calls at a block hash (the last two carry the ladder), unitPrice the marginal "1.5"',
      !!tool && !viaMcp1.isError && viaMcp1.body.complete === false && mcpCalls === 3 && !viaMcp.isError && viaMcp.body.usdValue === '3000000'
      && viaMcp.body.unitPrice === '1.5' && viaMcp.body.impactBps === 0 && viaMcp.body.rpc.requests === 3);
    const prepMcp = callTool('prepare_quote', { chain: 'base', in: 'WETH', out: 'USDC', amountIn: '1000000000000000000', usd: true });
    const qpv = preview(oneHop([3_000_000_000n], 0n), pack(oneHop([3_000_000_000n], 0n), down));
    const dq = callTool('decode_quote', { request: prepMcp.body.request, result: encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlan', result: [qpv, qpv.route, false] }) });
    check('usd MCP: prepare_quote usd:true -> decode_quote carries usdOut valuing tokenOut at amountOut',
      !prepMcp.isError && !dq.isError && dq.body.usdOut?.request?.token === base.usdc && dq.body.usdOut.request.amountIn === dq.body.amountOut);
    // The batch form of /api/quote/decode answers each item as the single form does.
    // mutant: return r.body without attachUsdOut in the handleDecode items branch -> no usdOut per item
    const qres = encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlan', result: [qpv, qpv.route, false] });
    const batchDec = async (req) => (await handleDecode(new Request('https://blazephoenix.xyz/api/quote/decode',
      { method: 'POST', body: JSON.stringify({ items: [{ request: req, result: qres }] }) }))).json();
    const bU = (await batchDec(withUsd.body.request)).results?.[0];
    check('usd REST: decode items[] with request.usd = true -> each item carries usdOut valuing tokenOut at amountOut',
      bU?.ok === true && bU.usdOut?.request?.token === base.usdc && bU.usdOut.request.amountIn === bU.amountOut);
    const bP = (await batchDec(plain.body.request)).results?.[0];
    check('usd REST: decode items[] without request.usd -> no usdOut', bP?.ok === true && !('usdOut' in bP));
    // blockHash on every surface (mutant: REST/MCP drop the blockHash)
    const hh = `0x${'cd'.repeat(32)}`;
    const withH = prepareFromParams(sp(`chain=base&in=WETH&out=USDC&amountIn=1000000000000000000&usd=1&blockHash=${hh}`));
    check('usd REST: prepare usd=1&blockHash pins usd.in at that hash', withH.ok && JSON.stringify(withH.body.usd.in.rpcRequest.params[1]) === pinOf(hh));
    const badRest = prepareFromParams(sp('chain=base&in=WETH&out=USDC&amountIn=1000000000000000000&usd=1&blockHash=0x12'));
    check('usd REST: a malformed blockHash -> 400 bad_request', !badRest.ok && badRest.code === 'bad_request');
    const prepH = callTool('prepare_quote', { chain: 'base', in: 'WETH', out: 'USDC', amountIn: '1000000000000000000', usd: true, blockHash: hh });
    check('usd MCP: prepare_quote blockHash pins usd.in', !prepH.isError && JSON.stringify(prepH.body.usd?.in?.rpcRequest?.params[1]) === pinOf(hh));
    const decH = callTool('decode_usd_value', { request: r1, result: agg(discEntries), blockHash: hh });
    check('usd MCP: decode_usd_value blockHash pins `next` at that hash', !decH.isError && JSON.stringify(decH.body.next?.rpcRequest.params[1]) === pinOf(hh));
    const decTool = MCP_TOOLS.find((t) => t.name === 'decode_usd_value');
    check('usd MCP: decode_usd_value declares blockHash', !!decTool?.inputSchema?.properties?.blockHash);
    const httpH = await handleDecode(new Request('https://blazephoenix.xyz/api/quote/decode', { method: 'POST', body: JSON.stringify({ usd: { request: r1, result: agg(discEntries), blockHash: hh } }) }));
    const httpB = await httpH.json();
    check('usd REST: decode { usd: { blockHash } } pins `next` at that hash', httpH.status === 200 && JSON.stringify(httpB.next?.rpcRequest.params[1]) === pinOf(hh));
    // ── CodeRabbit review of 46f56ba. Each check names the mutant of the fix that turns it red.
    // chainId: a JSON object whose toString is null makes Number() throw (mutant M-k: drop the primitive check -> 'threw')
    const objChain = decodeUsd({ ...r1, chainId: { toString: null } }, agg(parityEntries));
    check('usd decode: an object chainId (null toString) -> bad_chain, no throw', !objChain.ok && objChain.code === 'bad_chain');
    const objHttp = await handleDecode(new Request('https://blazephoenix.xyz/api/quote/decode', { method: 'POST', body: JSON.stringify({ usd: { request: { ...r1, chainId: { toString: null } }, result: agg(parityEntries) } }) }));
    check('usd REST: an object chainId -> 400 bad_chain', objHttp.status === 400 && (await objHttp.json()).code === 'bad_chain');
    check('usd decode: chainId as the number prepare wrote and as a decimal string still decode',
      typeof r1.chainId === 'number' && decodeUsd(r1, agg(parityEntries)).ok && decodeUsd({ ...r1, chainId: '8453' }, agg(parityEntries)).ok);
    // mutant: usd.request.chainId via Number() of any primitive -> true, '0x2105', ' 8453' read as a chain
    const uc = (chainId) => decodeUsd({ ...r1, chainId }, agg(parityEntries));
    check('input: usd decode chainId true, 1.5, "0x2105", " 8453" -> bad_chain',
      [true, 1.5, '0x2105', ' 8453'].every((c) => uc(c).code === 'bad_chain'));
    // Spend bound (mutant M-l: drop the overspends test in measureLeg): a leg route that spends more than the leg amount
    // is not this leg's answer, so it is "not measured", never valued as the requested amount.
    const over = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), pp([T, base.usdc], 2n * A, 9_000_000n), pp([T, base.weth], A, 10n ** 15n), pp([base.weth, base.usdc], ONE, 3_000_000_000n)]));
    check('usd direct leg spending 2A for a request of A: not measured (spends more), value from the WETH via',
      over.ok && over.body.vias[0].status === 'not measured' && /spends more/.test(over.body.vias[0].reason) && over.body.usdValue === '3000000');
    const overRef = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), pp([T, base.usdc], A, 5_000_000n), pp([T, base.weth], A, 10n ** 15n), pp([base.weth, base.usdc], ONE + 1n, 3_000_000_000n)]));
    check('usd X -> dollar leg spending refX + 1 wei: that via not measured, value from the direct via',
      overRef.ok && overRef.body.vias[1].status === 'not measured' && /spends more/.test(overRef.body.vias[1].reason) && overRef.body.usdValue === '5000000');
    const partial = decodeUsd2(r1, agg([blockOf(), dec(18), dec(6), pp([T, base.usdc], A, 5_000_000n, [A - 1n]), pp([T, base.weth], A, 10n ** 15n), pp([base.weth, base.usdc], ONE, 3_000_000_000n)]));
    check('usd partial fill (hop 0 commits A - 1 wei) is still measured', partial.ok && partial.body.vias[0].status === 'measured' && partial.body.usdValue === '3000000');
    // Stage 2 re-reads the direct route at the pinned block; it must cross the tokens stage 1 found with the same refs
    // (mutant M-m: drop the stage-2 route check; M-n: compare the tokens but not the refs).
    const otherX = [blockOf(), ...st2.slice(1, 3), pp([T, X(1), base.usdc], A, 5_000_000n, [A, 40n * ONE]), ...st2.slice(4)];
    const mixX = decodeUsd(nx.request, agg(otherX));
    check('usd stage 2 whose direct route crosses another token than stage 1 found -> result_mismatch 422, never a mixed value',
      !mixX.ok && mixX.code === 'result_mismatch' && mixX.status === 422);
    const otherRef = [blockOf(), ...st2.slice(1, 3), pp([T, X(0), base.usdc], A, 5_000_000n, [A, 40n * ONE + 1n]), ...st2.slice(4)];
    const mixRef = decodeUsd(nx.request, agg(otherRef));
    check('usd stage 2 whose direct route moves another amount of X (ref + 1 wei) -> result_mismatch', !mixRef.ok && mixRef.code === 'result_mismatch');
    const goneDirect = decodeUsd(nx.request, agg([blockOf(), ...st2.slice(1, 3), fail(), ...st2.slice(4)]));
    check('usd stage 2 whose direct route reverts (stage 1 measured it) -> result_mismatch', !goneDirect.ok && goneDirect.code === 'result_mismatch');
    // ── Marginal price (worker/usd.ts usdMarginal): test/fixtures/usd-marginal-parity.json, the same file as the SDK
    // and Hermes plugin tests; its expected values come from an independent exact-rational oracle, not from this code.
    // Mutant that must die on the 1M WETH case: marginal := usdValue / amountIn (the amount's own quote).
    {
      const { usdMarginal, viaReading, usdReferenceSizes, USD_PROBE_DIVISOR, USD_LADDER_STEP, USD_LADDER_RUNGS } = await load('worker/usd.ts');
      const { parseUnits } = await import('viem');
      const vec = JSON.parse(read('test/fixtures/usd-marginal-parity.json'));
      check('usd marginal parity: the fixture constants are the API ladder',
        vec.constants.probeDivisor === String(USD_PROBE_DIVISOR) && vec.constants.ladderStep === String(USD_LADDER_STEP) && vec.constants.ladderRungs === USD_LADDER_RUNGS);
      const legRead = (l) => (l === undefined ? { reason: 'absent' } : l.error !== undefined ? { reason: l.error } : l.hops === 0 || l.netOut === '0' ? { reason: 'netOut is 0' } : { out: BigInt(l.netOut) });
      const viaOf = (v) => viaReading({ path: v.path, ...(v.legs.length === 2 ? { ref: BigInt(v.legs[1].amountIn) } : {}) },
        v.legs.map((l) => ({ tokenIn: l.tokenIn, tokenOut: l.tokenOut, amountIn: BigInt(l.amountIn) })), v.legs.map(legRead));
      const outcome = (b) => [b.usdValue, b.reference?.chosen ?? null, b.reference?.final ?? false,
        b.marginalUnitPrice === 'not measured' ? null : parseUnits(b.marginalUnitPrice, 18).toString(), b.marginalUsdValue, b.impactBps];
      const expected = (c) => [c.expect.usdValue, c.expect.chosen, c.expect.final, c.expect.marginalPriceE18, c.expect.marginalUsdValue, c.expect.impactBps];
      // Through the pure function: every case (case 10, sizes that are not the derived ones, is only expressible here).
      for (const c of vec.cases) {
        const r = c.readings;
        const main = r.vias.map(viaOf);
        const got = main.filter((v) => v.usd !== null).map((v) => v.usd);
        const usdValue = got.length ? got.reduce((a, b) => (b < a ? b : a)) : null;
        const m = usdMarginal({ identity: false, tokenDecimals: r.tokenDecimals, dollarDecimals: r.dollarDecimals, amountIn: BigInt(r.amountIn), usdValue,
          rungs: r.reference.map((g) => ({ amountIn: BigInt(g.amountIn), vias: g.vias.map(viaOf) })) });
        check(`usd marginal parity (pure): ${c.name}`, JSON.stringify(outcome({ ...m, usdValue: usdValue === null ? null : usdValue.toString() })) === JSON.stringify(expected(c)));
      }
      // End to end: prepare -> stage 1 at the block hash H0 -> every ladder call (sized by the API from decimals()); stage 1
      // answered at the fixture readings by position, each ladder leg by its (tokenOut, amountIn); a via the fixture does not
      // read answers a revert. `hash` undefined: stage 1 without a block hash (one call, the marginal fields "not measured").
      const fx = (c, hash = H0) => {
        const r = c.readings, T0 = r.token;
        const find = (vs, n) => vs.find((v) => v.path.length === n);
        const ans = (l) => (l === undefined ? fail() : l.error !== undefined ? fail() : pp([l.tokenIn, l.tokenOut], BigInt(l.amountIn), BigInt(l.netOut)));
        const head = [blockOf(), r.tokenDecimals === null ? fail() : dec(r.tokenDecimals), dec(r.dollarDecimals)];
        const isW = T0.toLowerCase() === base.weth.toLowerCase();
        const mainEntries = [ans(find(r.vias, 2)?.legs[0]), ...(isW ? [] : [ans(find(r.vias, 3)?.legs[0]), find(r.vias, 3) ? ans(find(r.vias, 3).legs[1]) : pp([base.weth, base.usdc], ONE, 3_000_000_000n)])];
        const lad = (cl) => {
          const [, to, a] = dfd({ abi: QUOTER_ABI, data: cl.callData }).args;
          const g = r.reference.find((x) => BigInt(x.amountIn) === a);
          return ans(g && find(g.vias, to.toLowerCase() === base.weth.toLowerCase() ? 3 : 2)?.legs[0]);
        };
        const p = prepareUsd(8453, null, T0, BigInt(r.amountIn));
        if (!p.ok) return { p };
        const s1 = decodeUsd(p.body.request, agg([...head, ...mainEntries]), hash);
        const nx = s1.ok && s1.body.complete === false ? s1.body.next : undefined;
        const seen = [];
        const s2 = runParts(s1, undefined, lad, seen);
        return { p, s1, nx, s2, seen };
      };
      for (const c of vec.cases.slice(0, 9)) {
        const { s1, s2, seen } = fx(c);
        const decOk = c.readings.tokenDecimals !== null;
        check(`usd marginal parity (decode, ${decOk ? 'stage 1 then the ladder calls' : 'one call: no decimals, no ladder'}): ${c.name}`,
          !!s2 && s2.ok && s2.body.complete === true && (decOk ? s1.body.complete === false && seen.length >= 1 && s2.body.rpc.requests === 1 + seen.length : s2.body.rpc.requests === 1)
          && s2.body.unitPrice === s2.body.marginalUnitPrice && s2.body.unitPrice !== '0' && s2.body.marginalUsd !== '0'
          && JSON.stringify(outcome(s2.body)) === JSON.stringify(expected(c)));
      }
      // The ladder call of 1 WETH: the WETH via is absent (T is WETH), one leg per rung, 3 legs in one call, pinned at the hash.
      const w1 = fx(vec.cases[0]);
      check('usd marginal WETH at a block hash: `next` is one ladder call (header block + 1e14, 1e17, 1e18, one T -> USDC leg each) pinned at the hash and its block number',
        !!w1.nx && JSON.stringify(w1.nx.rpcRequest.params[1]) === pinOf(H0) && w1.nx.request.blockNumber === String(BLOCK) && w1.seen.length === 1
        && callsOf(w1.nx).length === 1 + 3 && JSON.stringify(w1.s2.body.reference.rungs.map((g) => g.amountIn)) === JSON.stringify(['100000000000000', '100000000000000000', '1000000000000000000']));
      // Stage 1 of WETH at a block hash (no discovered via): `next` pinned at that hash and its block number.
      const HW = `0x${'cd'.repeat(32)}`;
      const pw = prepareUsd(8453, null, base.weth, ONE, HW);
      const ws1 = decodeUsd(pw.body.request, agg([blockOf(), dec(18), dec(6), pp([base.weth, base.usdc], ONE, 3_000_000_000n)]));
      check('usd marginal WETH at a block hash: stage 1 returns `next` (was complete), pinned at {blockHash, requireCanonical} and its block number',
        ws1.ok && ws1.body.complete === false && JSON.stringify(ws1.body.next.rpcRequest.params[1]) === JSON.stringify({ blockHash: HW, requireCanonical: true })
        && ws1.body.next.request.blockNumber === String(BLOCK));
      // Ladder-only second call from another block than its pin (mutant: drop the pinned-block check for ladder-only calls)
      check('usd marginal ladder-only second call pinned at a block: a result from another block is refused (result_mismatch)',
        ws1.ok && decodeUsd(ws1.body.next.request, answerPart(ws1.body.next, [blockOf(BLOCK + 1n)])).code === 'result_mismatch');
      // The ladder-only second call has no discovered via, so it needs no hash (mutant: the hash rule for every stage 2)
      // Without a hash no ladder runs: the calls could read other blocks (mutant: the ladder at 'latest' for a hashless stage 1)
      const w0 = fx(vec.cases[0], null);
      check('usd marginal WETH: at a hash the ladder measures unitPrice 1644.57; without a hash one call, value measured, unitPrice "not measured" (blockHash reason)',
        !!w1.s2 && w1.s2.ok && w1.s2.body.usdValue === '1643301971' && w1.s2.body.unitPrice === '1644.57'
        && w0.s2.ok && w0.s2.body.complete && w0.seen.length === 0 && w0.s2.body.usdValue === '1643301971' && w0.s2.body.unitPrice === 'not measured'
        && /blockHash/.test(w0.s2.body.reference?.reason ?? ''));
      // Caller lies about tokenDecimals (19 for an 18-decimal token): the ladder is sized for another token.
      // mutant: drop the decoder's tokenDecimals == decimals() check (the size check then answers with another reason)
      const lie = { ...w1.nx.request, tokenDecimals: 19 };
      const lieCalls = usdReferenceSizes(19, ONE).map((s) => pp([base.weth, base.usdc], s, (s * 1_644_570_000n) / ONE));
      const lied = decodeUsd(lie, agg([blockOf(), ...lieCalls])); // the ladder call sized for 19 decimals; decimals() re-read from prior[0]
      check('usd marginal: request tokenDecimals 19 for an 18-decimal token -> marginal fields "not measured" with the tokenDecimals reason, usdValue still measured',
        lied.ok && lied.body.usdValue === '1643301971' && lied.body.unitPrice === 'not measured' && lied.body.marginalUsdValue === null && lied.body.impactBps === null
        && /tokenDecimals is not the decimals\(\) read in this call/.test(lied.body.reference?.reason ?? ''));
      // ── The ladder runs in the LAST calls, each call under the gas budget. EIP-7825 caps a transaction at
      // 2^24 = 16,777,216 gas; with 10% headroom the budget is 15,099,494. G = 2,954,370 is the largest marginal
      // gas of one previewPlan leg measured on Base (17 tokens, block 64498121, AERO at 1e21): 5 legs per call.
      // The numbers are literal here so the oracle is not usd.ts. (mutant: any constant changed)
      const U = await load('worker/usd.ts');
      check('usd gas: budget 15099494, G 2954370, 5 previewPlan legs per call',
        U.USD_CALL_GAS_BUDGET === 15_099_494 && U.USD_PREVIEW_GAS === 2_954_370 && U.USD_LEGS_PER_CALL === 5);
      const PP_SEL = efd({ abi: QUOTER_ABI, functionName: 'previewPlan', args: [T, T, 1n] }).slice(0, 10);
      const legsIn = (nx) => callsOf(nx).filter((c) => c.callData.startsWith(PP_SEL)).length;
      const pinH0 = JSON.stringify({ blockHash: H0, requireCanonical: true });
      const big = 10n ** 24n; // four distinct rungs: 1e14, 1e17, 1e20, 1e23
      const seqOf = (token, entries, st2, lad) => {
        const seen = []; const p = prepareUsd(8453, null, token, big);
        return { p, seen, out: runParts(decodeUsd(p.body.request, agg(entries), H0), st2, lad, seen) };
      };
      const sA = seqOf(T, [blockOf(), dec(18), dec(6), pp([T, base.usdc], big, 1_400_000n * 10n ** 6n), pp([T, base.weth], big, 5n * 10n ** 20n), pp([base.weth, base.usdc], ONE, 3_000_000_000n)]);
      const sW = seqOf(base.weth, [blockOf(), dec(18), dec(6), pp([base.weth, base.usdc], big, 2_000_000_000n * 10n ** 6n)]);
      const many6 = [T, ...Array.from({ length: 9 }, (_, i) => X(i)), base.usdc];
      const e6 = [blockOf(), dec(18), dec(6), pp(many6, big, 1_000_000n * 10n ** 6n), pp([T, base.weth], big, 5n * 10n ** 20n), pp([base.weth, base.usdc], ONE, 3_000_000_000n)];
      const st6 = [...e6, ...Array.from({ length: 6 }, (_, i) => [pp([T, X(i)], big, big), pp([X(i), base.usdc], big, 2_000_000n * 10n ** 6n)]).flat()];
      const s6 = seqOf(T, e6, st6);
      const shape = (s) => s.seen.map((nx) => `${isValuePart(nx) ? 'v' : 'l'}${legsIn(nx)}`).join(',');
      // mutant: legs per call not derived (all rungs in one call, as the single second call before); mutant: packed by count, not by legs
      check('usd gas: sequences are value calls then ladder calls, 5 legs at most each: T [l4,l4], WETH [l4], 6 discovered [v5,v4,v4,v2,l4,l4]',
        shape(sA) === 'l4,l4' && shape(sW) === 'l4' && shape(s6) === 'v5,v4,v4,v2,l4,l4'
        && [...sA.seen, ...sW.seen, ...s6.seen, sA.p.body, s6.p.body].every((nx) => legsIn(nx) * 2_954_370 <= 15_099_494));
      check('usd sequences complete: value measured, rpc.requests = calls made (3, 2, 7), unitPrice measured',
        [[sA, 3], [sW, 2], [s6, 7]].every(([s, n]) => s.out.ok && s.out.body.complete && s.out.body.rpc.requests === n && s.seen.length === n - 1
          && s.out.body.usdValue !== null && s.out.body.unitPrice !== 'not measured')
        && s6.out.body.vias.length === 8 && s6.out.body.vias.every((v) => v.status === 'measured'));
      // mutant: a later call at 'latest' (unpinned) instead of the stage-1 block hash
      check('usd every later call is pinned at the stage-1 block hash (requireCanonical), stage = index, prior = every earlier result',
        [...sA.seen, ...sW.seen, ...s6.seen].every((nx, i) => JSON.stringify(nx.rpcRequest.params[1]) === pinH0 && nx.request.blockHash === H0
          && nx.request.prior.length === nx.request.stage - 1 && nx.request.prior.every((h) => /^0x[0-9a-f]*$/i.test(h))));
      const lastA = sA.seen[1];
      const ansA = answerPart(lastA);
      const okA = decodeUsd(lastA.request, ansA);
      const priorBlock = { ...lastA.request, prior: [lastA.request.prior[0], answerPart(sA.seen[0], [blockOf(BLOCK + 1n)])] };
      const priorStage1 = { ...lastA.request, prior: [agg([blockOf(BLOCK + 1n), ...dfr({ abi: MC, functionName: 'aggregate3', data: lastA.request.prior[0] }).slice(1)]), lastA.request.prior[1]] };
      // mutant: the block check skipped on prior results
      check('usd a prior result from another block (ladder part or stage 1) is refused (result_mismatch)',
        okA.ok && decodeUsd(priorBlock, ansA).code === 'result_mismatch' && decodeUsd(priorStage1, ansA).code === 'result_mismatch');
      // mutant: prior count not checked; mutant: stage beyond the derived plan accepted
      check('usd prior count must be stage - 1, stage within the derived plan, prior entries 0x hex -> bad_request',
        decodeUsd({ ...lastA.request, prior: lastA.request.prior.slice(1) }, ansA).code === 'bad_request'
        && decodeUsd({ ...lastA.request, stage: 4, prior: [...lastA.request.prior, ansA] }, ansA).code === 'bad_request'
        && decodeUsd({ ...lastA.request, prior: [lastA.request.prior[0], 'zz'] }, ansA).code === 'bad_request'
        && decodeUsd({ ...lastA.request, prior: 'x' }, ansA).code === 'bad_request');
      // A prior with the wrong number of entries is refused, never read at a shifted index
      check('usd a prior result with a missing entry is refused (result_mismatch)',
        decodeUsd({ ...lastA.request, prior: [lastA.request.prior[0], agg(dfr({ abi: MC, functionName: 'aggregate3', data: lastA.request.prior[1] }).slice(0, 4))] }, ansA).code === 'result_mismatch');
      // Body size: the largest sequence (8 vias, 4 rungs) with 4-hop routes on every leg fits the 512 KiB body limit.
      const hop4 = (ti, to, a, out) => pp([ti, X(20), X(21), X(22), to], a, out);
      const st6w = [...e6.slice(0, 4), hop4(T, base.weth, big, 5n * 10n ** 20n), hop4(base.weth, base.usdc, ONE, 3_000_000_000n),
        ...Array.from({ length: 6 }, (_, i) => [hop4(T, X(i), big, big), hop4(X(i), base.usdc, big, 2_000_000n * 10n ** 6n)]).flat()];
      const lad4 = (c) => { const [ti, to, a] = dfd({ abi: QUOTER_ABI, data: c.callData }).args; return hop4(ti, to, a, 10n ** 6n); };
      const sBig = seqOf(T, e6, st6w, lad4);
      const lastBig = sBig.seen[sBig.seen.length - 1];
      const bodyBytes = lastBig ? Buffer.byteLength(JSON.stringify({ usd: { request: lastBig.request, result: answerPart(lastBig, undefined, lad4) } })) : Infinity;
      check(`usd body: the last call of the largest sequence (8 vias + 4 rungs, 4-hop routes) is ${bodyBytes} bytes, under 512 KiB`,
        sBig.out.ok && sBig.out.body.complete && bodyBytes < 512 * 1024);
      // Request shape: tokenDecimals out of range, missing, or null with no discovered via (mutants: drop each guard)
      const bad2 = [{ ...w1.nx.request, tokenDecimals: 78 }, { ...w1.nx.request, tokenDecimals: 1.5 }, { ...w1.nx.request, tokenDecimals: '18' },
        (({ tokenDecimals, ...rest }) => rest)(w1.nx.request), { ...w1.nx.request, tokenDecimals: null }];
      check('usd marginal: stage 2 tokenDecimals 78, 1.5, "18", missing, or null with no discovered via -> bad_request',
        bad2.every((q) => decodeUsd(q, agg([])).code === 'bad_request'));
      // Stage 2 cannot drop below the default vias; the request is otherwise a valid ladder call (mutant: r.vias.length < base.length accepted)
      const fewer = decodeUsd({ ...par1h.body.next.request, vias: [par1h.body.next.request.vias[0]] }, agg([]));
      check('usd marginal: stage 2 with fewer vias than the defaults -> bad_request naming the vias', fewer.code === 'bad_request' && /usd\.request\.vias: 2-8 entries/.test(fewer.message));
      // The dollar token has no second call; the request carries block, hash and prior, so only that guard answers
      // (mutant: drop the identity test of stage 2 -> the stage bound refuses it with another reason; the reason is pinned)
      const idS2 = decodeUsd({ ...prepareUsd(8453, null, base.usdc, 1n).body.request, stage: 2, tokenDecimals: 6, blockNumber: String(BLOCK), blockHash: H0,
        prior: [agg([blockOf(), dec(6)])] }, agg([]));
      check('usd marginal: a stage-2 request for the dollar token -> bad_request, the dollar token has no second call',
        idS2.code === 'bad_request' && /the dollar token has no second call/.test(idS2.message));
      // Identity: price 1, marginal value = amount, impact 0, no reference; one call.
      const pU2 = prepareUsd(8453, null, base.usdc, 10_000_000n);
      const id2 = decodeUsd(pU2.body.request, agg([blockOf(), dec(6)]));
      check('usd marginal identity (T = USDC): unitPrice "1", marginalUsd "10", impactBps 0, reference null, complete in one call',
        id2.ok && id2.body.complete && id2.body.unitPrice === '1' && id2.body.marginalUsdValue === '10000000' && id2.body.marginalUsd === '10' && id2.body.impactBps === 0 && id2.body.reference === null);
      // Token decimals unreadable: one call, value measured, marginal not measured with the decimals reason
      const nd = fx(vec.cases[8]);
      check('usd marginal: decimals() fails -> complete in one call, reference reason names decimals()',
        nd.s2.ok && nd.s2.body.reference?.reason === "the token's decimals() failed: no reference size" && nd.s2.body.reference.rungs.length === 0);
      // A rung worth exactly USD_LADDER_STEP base units is final (mutant: >= STEP -> > STEP picks the next rung)
      const dv = (size, out) => viaReading({ path: [T, base.usdc] }, [{ tokenIn: T, tokenOut: base.usdc, amountIn: size }], [{ out }]);
      const atStep = usdMarginal({ identity: false, tokenDecimals: 18, dollarDecimals: 6, amountIn: ONE, usdValue: 9_000_000n,
        rungs: [{ amountIn: 10n ** 14n, vias: [dv(10n ** 14n, 1_000n)] }, { amountIn: 10n ** 17n, vias: [dv(10n ** 17n, 1_200_000n)] }, { amountIn: ONE, vias: [dv(ONE, 11_000_000n)] }] });
      check('usd marginal: a rung of exactly 1000 base units (USD_LADDER_STEP) is final: chosen 0, unit "10", impactBps 1000',
        atStep.reference.chosen === 0 && atStep.reference.final === true && atStep.marginalUnitPrice === '10' && atStep.impactBps === 1000);
      // A rung's WETH via reuses the main WETH -> USDC leg (1 WETH), not the main T -> WETH leg (mutant: measured[2] -> measured[1])
      const onlyWeth = decodeUsd2(r1, agg(parityEntries), undefined, (c) => (dfd({ abi: QUOTER_ABI, data: c.callData }).args[1].toLowerCase() === base.usdc.toLowerCase() ? fail() : ladderAnswer(c)));
      check('usd marginal: ladder with every T -> USDC rung leg reverting prices through WETH with the main 1 WETH -> USDC reading: unit "1.5", rung vias[1] measured',
        onlyWeth.ok && onlyWeth.body.unitPrice === '1.5' && onlyWeth.body.reference.rungs[1].vias[0].status === 'not measured' && onlyWeth.body.reference.rungs[1].vias[1].status === 'measured');
      // Ranges of the ladder: decimals 0, 4, 6, 18; amount below, at and above the probe (+-1); 1 base unit.
      const J = (x) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
      check('usdReferenceSizes: 18 decimals 1 WETH / 1M WETH', J(usdReferenceSizes(18, ONE)) === J([10n ** 14n, 10n ** 17n, ONE]) && J(usdReferenceSizes(18, 10n ** 24n)) === J([10n ** 14n, 10n ** 17n, 10n ** 20n, 10n ** 23n]));
      check('usdReferenceSizes: probe - 1, probe, probe + 1', J([usdReferenceSizes(18, 10n ** 14n - 1n), usdReferenceSizes(18, 10n ** 14n), usdReferenceSizes(18, 10n ** 14n + 1n)])
        === J([[10n ** 14n - 1n], [10n ** 14n], [10n ** 14n, 10n ** 14n + 1n]]));
      check('usdReferenceSizes: 1 base unit is its own reference; 6, 0 and 4 decimals',
        J(usdReferenceSizes(18, 1n)) === J([1n]) && J(usdReferenceSizes(6, 10n ** 12n)) === J([100n, 100_000n, 100_000_000n, 100_000_000_000n])
        && J(usdReferenceSizes(0, 10n ** 9n)) === J([100n, 100_000n]) && J(usdReferenceSizes(4, 10n ** 12n)) === J([1n, 1000n, 1_000_000n, 1_000_000_000n]));
      check('usdReferenceSizes: decimals 256 or not an integer -> no size', usdReferenceSizes(256, ONE).length === 0 && usdReferenceSizes(1.5, ONE).length === 0);
    }
    // OpenAPI (mutants M-o: drop required on usd; M-p: 200 declares the quote schema only)
    const { OPENAPI } = await load('worker/openapi.ts');
    const dec0 = OPENAPI.paths['/api/quote/decode'].post;
    const usdIn = dec0.requestBody.content['application/json'].schema.properties.usd;
    check('openapi: decode `usd` requires request and result, blockHash optional',
      JSON.stringify(usdIn.required) === '["request","result"]' && !!usdIn.properties.blockHash);
    const variants = dec0.responses['200'].content['application/json'].schema.oneOf ?? [];
    const usdVar = variants.find((v) => JSON.stringify(v.properties?.mode?.enum) === '["usd"]');
    const quoteVar = variants.find((v) => JSON.stringify(v.properties?.mode?.enum) === '["preview","exact"]');
    const declares = (v, body) => !!v && Object.keys(body).every((k) => k in v.properties);
    const nm = decodeUsd(r1, agg(discEntries));
    check('openapi: decode 200 has a USD variant declaring every key of a complete value, a `next` answer and a "not measured" one',
      declares(usdVar, fin.body) && declares(usdVar, disc.body) && nm.ok && nm.body.usd === 'not measured' && declares(usdVar, nm.body));
    check('openapi: decode 200 quote variant declares usd and usdOut', !!quoteVar && 'usd' in quoteVar.properties && 'usdOut' in quoteVar.properties);
    // 5657: the schema says what the handlers answer.
    const batchVar = variants.find((v) => !!v.properties?.results);
    const batchBody = await (await handleDecode(new Request('https://blazephoenix.xyz/api/quote/decode',
      { method: 'POST', body: JSON.stringify({ items: [{ request: {}, result: '0x' }] }) }))).json();
    // mutant: drop the batch variant from the decode 200 oneOf -> an items answer matches no declared shape
    check('openapi: decode 200 has an items variant declaring every key of a batch answer, each result a quote or an error',
      declares(batchVar, batchBody) && batchVar.required.every((k) => k in batchBody)
      && batchVar.properties.results.items.oneOf.some((v) => JSON.stringify(v.required) === '["ok","code","error"]')
      && Object.keys(batchBody.results[0]).every((k) => ['ok', 'code', 'error'].includes(k)));
    // mutant: drop recipient (or deadline) from QUOTE_SCHEMA -> the decode answers a key its schema does not declare
    check('openapi: decode 200 quote variant declares the tx siblings recipient and deadline', !!quoteVar && 'recipient' in quoteVar.properties && 'deadline' in quoteVar.properties);
    const amountPattern = new RegExp(OPENAPI.paths['/api/quote'].get.parameters.find((q) => q.name === 'amountIn').schema.pattern);
    const MAX_IN = (1n << 128n) - 1n;
    const prepAmount = (a) => prepareFromParams(new URLSearchParams({ chain: 'base', in: 'WETH', out: 'USDC', amountIn: a }));
    // mutant: restore the 77-digit pattern -> a 40-digit amount the Router refuses validates against the schema
    check('openapi: amountIn pattern takes 2^128-1 (prepared) and no 40-digit amount; 2^128 is refused bad_amount by the handler',
      amountPattern.test(MAX_IN.toString()) && prepAmount(MAX_IN.toString()).ok
      && !amountPattern.test((10n ** 39n).toString()) && prepAmount((MAX_IN + 1n).toString()).code === 'bad_amount');
    // Docs (mutant: the old wording back)
    const llmsTxt = read('llms.txt');
    check('docs: llms.txt counts legs per via, not hops', !/at most 2 hops each/.test(llmsTxt) && /at most 2 legs each/.test(llmsTxt));
    check('docs: llms.txt calls a via through X a scaled estimate, not the output received',
      !/net output actually received/.test(llmsTxt) && /scaled estimate/.test(llmsTxt));
    const usdDesc = MCP_TOOLS.find((t) => t.name === 'decode_usd_value').description;
    check('MCP: decode_usd_value says prepare_quote blockHash pins usd.in only and usdOut must be pinned by the caller',
      /pins usd\.in only/.test(usdDesc) && /usdOut of decode_quote is prepared at latest[^.]*blockHash/.test(usdDesc));
    const discNote = (await handleDiscovery().json()).endpoints.usdValue.note;
    check('discovery: usdValue note shows prepare with blockHash, the hash-pinned call, and a fresh hash after a reorg',
      /&blockHash=/.test(discNote) && /hash-pinned usd\.in\.rpcRequest/.test(discNote) && /prepare again with a fresh hash/.test(discNote));
    const dq0 = callTool('decode_quote', { request: plain.body.request, result: encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlan', result: [qpv, qpv.route, false] }) });
    check('usd MCP: decode_quote without request.usd has no usdOut', !dq0.isError && !('usdOut' in dq0.body));
  }
  // ── Token finder (worker/findToken.ts): unverified proposals from the SDK's index lookups, no chain
  // read, no RPC taken. Each check names, in its comment, the mutant of worker/findToken.ts that turns it red.
  {
    const { handleFindToken } = await load('worker/findToken.ts');
    const { findToken: sdkFindToken, WARNINGS } = await import('@blazephoenix/sdk/find');
    const A = '0x00000000000000000000000000000000000000a1';
    const B = '0x00000000000000000000000000000000000000b2';
    const WETH_BASE = '0x4200000000000000000000000000000000000006';
    const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    /** Index stub: CoinGecko proposes A, Dexscreener proposes A and B on Base (and a WETH quote token that does not match). */
    const indexes = (opts = {}) => {
      const seen = [];
      const fn = async (input) => {
        const u = String(input instanceof Request ? input.url : input);
        seen.push(u);
        if (u.startsWith('https://api.coingecko.com/api/v3/search')) return answer({ coins: [{ id: 'pepe', symbol: 'PEPE', name: 'Pepe' }] });
        if (u.startsWith('https://api.coingecko.com/api/v3/coins/pepe')) return answer({ platforms: { base: A } });
        if (u.startsWith('https://api.dexscreener.com/latest/dex/search')) {
          if (opts.dexDown) return answer({ error: 'down' }, 500);
          return answer({ pairs: [
            { chainId: 'base', baseToken: { address: B, symbol: 'PEPE', name: 'Pepe' }, quoteToken: { address: WETH_BASE, symbol: 'WETH', name: 'Wrapped Ether' } },
            { chainId: 'base', baseToken: { address: A, symbol: 'PEPE', name: 'Pepe' }, quoteToken: { address: WETH_BASE, symbol: 'WETH', name: 'Wrapped Ether' } },
          ] });
        }
        return answer({ error: 'unexpected' }, 599);
      };
      return { fn, seen };
    };
    // Any request outside the index stub (a node, a host the caller named) lands here.
    const realFetch = globalThis.fetch;
    const stray = [];
    globalThis.fetch = async (input) => { stray.push(String(input instanceof Request ? input.url : input)); return answer({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'stub' } }); };
    try {
      const run = async (qs, opts) => {
        const ix = indexes(opts);
        const res = await handleFindToken(new URL(`https://blazephoenix.xyz/api/token/find?${qs}`), { findToken: sdkFindToken, fetch: ix.fn });
        return { res, body: await res.json(), seen: ix.seen };
      };
      const ok = await run('chain=base&query=PEPE');
      const byAddr = new Map((ok.body.candidates ?? []).map((c) => [c.address.toLowerCase(), c]));
      // mutant: candidates mapped without `sources` (or proposals merged per index) -> red
      check('find: 200 unverified proposals, A from both indexes and B from Dexscreener, chainId on each',
        ok.res.status === 200 && ok.body.status === 'unverified proposals' && byAddr.size === 2
        && JSON.stringify(byAddr.get(A)?.sources?.slice().sort()) === '["coingecko","dexscreener"]'
        && JSON.stringify(byAddr.get(B)?.sources) === '["dexscreener"]'
        && (ok.body.candidates ?? []).every((c) => c.chainId === 8453));
      // mutant: candidates returned as the SDK's (`...c`: rank, label, depth, liquidity) -> red
      check('find: a candidate carries address, chainId and sources only (no rank, label, depth, liquidity)',
        (ok.body.candidates ?? []).every((c) => JSON.stringify(Object.keys(c).sort()) === '["address","chainId","sources"]'));
      // mutant: WARNINGS.mostLiquid or WARNINGS.trust added to the warnings -> red
      check('find: no "most liquid", no ranking and no claim of an on-chain read in the answer',
        !/most liquid|"rank"|read on your RPC\./i.test(JSON.stringify(ok.body)));
      // mutant: proposed = r.candidates.length - r.omitted or 0; drop WARNINGS.notSafety -> red
      check('find: warnings are exactly the ticker warning with N = 2 and liquidity is not safety',
        JSON.stringify(ok.body.warnings) === JSON.stringify([WARNINGS.dyor(2), WARNINGS.notSafety])
        && ok.body.warnings[0] === '2 tokens use this ticker; impostors copy tickers; do your own research.'
        && /^Liquidity is not safety/.test(ok.body.warnings[1]));
      // mutant: `verify` dropped, or it names neither the SDK findToken nor the MCP find_token -> red
      check('find: verify points to findToken in @blazephoenix/sdk/find and the local MCP find_token',
        /findToken/.test(ok.body.verify?.sdk ?? '') && /@blazephoenix\/sdk\/find/.test(ok.body.verify?.sdk ?? '')
        && /find_token/.test(ok.body.verify?.mcp ?? ''));
      // mutant: reader: NO_READ dropped (the SDK then wants an rpc -> 400) or any chain read wired in -> red
      check('find: only the two index hosts are fetched, nothing reaches any other host',
        ok.seen.length > 0 && ok.seen.every((u) => /^https:\/\/api\.(coingecko|dexscreener)\.com\//.test(u)) && stray.length === 0);
      // mutant: `sources: 'centralized'` dropped from the findToken call (SDK >= 1.8.0 then defaults to its
      // on-chain index, which wants an rpc -> 400 bad_request) or `measured` dropped -> red
      const calls = [];
      const spy = async (req) => { calls.push(req); return sdkFindToken(req); };
      const spied = await handleFindToken(new URL('https://blazephoenix.xyz/api/token/find?chain=base&query=PEPE'), { findToken: spy, fetch: indexes().fn });
      const spiedBody = await spied.json();
      check("find: findToken runs with sources 'centralized' and no rpc; the answer says not measured on-chain and points to findToken on your RPC",
        spied.status === 200 && calls.length === 1 && calls[0].sources === 'centralized' && !('rpc' in calls[0])
        && spiedBody.measured === 'not measured on-chain' && ok.body.measured === 'not measured on-chain'
        && /findToken\(\{[^}]*rpc: '<your RPC>', sources: 'both' \}/.test(spiedBody.verify?.sdk ?? ''));
      // BZPX: coming soon. Its ticker is never sent to an index: a third party's token by that
      // name would come back as a proposal for the project's own ticker (6821).
      // mutant: drop the BZPX refusal in handleFindToken -> the ticker reaches the indexes
      // mutant: compare case-sensitively -> 'bzpx' reaches the indexes
      // mutant: compare without trim -> ' BZPX ' reaches the indexes
      for (const q of ['BZPX', 'bzpx', ' BZPX ']) {
        const ixB = indexes();
        const rb = await handleFindToken(new URL(`https://blazephoenix.xyz/api/token/find?chain=base&query=${encodeURIComponent(q)}`), { findToken: sdkFindToken, fetch: ixB.fn });
        const bb = await rb.json();
        check(`find: query=${JSON.stringify(q)} -> 400 bad_query with the coming-soon refusal, no index fetched`,
          rb.status === 400 && bb.code === 'bad_query' && bb.error === BZPX_COMING_SOON && ixB.seen.length === 0 && stray.length === 0);
      }
      // mutant: refuse every query that contains BZPX -> a longer name reaches no index
      { const ixP = indexes(); const rp = await handleFindToken(new URL('https://blazephoenix.xyz/api/token/find?chain=base&query=BZPXL'), { findToken: sdkFindToken, fetch: ixP.fn });
        check('find: query=BZPXL is not the ticker -> 200, the indexes are asked', rp.status === 200 && ixP.seen.length > 0); }
      // mutant: cache-control removed or set to a max-age -> red
      check('find: answer is never cached (no-store) and open CORS', ok.res.headers.get('cache-control') === 'no-store'
        && ok.res.headers.get('access-control-allow-origin') === '*');

      // mutant: the rpc guard dropped and `rpc: p.get('rpc')` passed to findToken instead of NO_READ (fetch to the caller's URL) -> red
      const evil = await run('chain=base&query=PEPE&rpc=' + encodeURIComponent('https://evil.example/key123'));
      check('find: an rpc parameter -> 400 rpc_not_accepted, and the caller URL is never fetched',
        evil.res.status === 400 && evil.body.code === 'rpc_not_accepted' && evil.seen.length === 0
        && !stray.some((u) => /evil\.example/.test(u)));

      const down = await run('chain=base&query=PEPE', { dexDown: true });
      // mutant: failedSources filtered on s.ok, or the partial-count warning dropped -> red
      check('find: a failed index is named in failedSources and sources, its error kept, the count said to be partial',
        down.res.status === 200 && JSON.stringify(down.body.failedSources) === '["dexscreener"]'
        && (down.body.sources ?? []).some((s) => s.name === 'dexscreener' && s.ok === false && /HTTP 500/.test(s.error ?? ''))
        && down.body.candidates?.length === 1 && (down.body.warnings ?? []).some((w) => /only the indexes that answered; failed: dexscreener/.test(w)));
      const rh = await run('chain=robinhood&query=PEPE');
      // mutant: failedSources removed -> red; no index fetched for a chain neither index covers
      check('find: Robinhood Chain, neither index covers it: both named as failed, 0 is said to be partial, nothing fetched',
        rh.res.status === 200 && JSON.stringify(rh.body.failedSources) === '["coingecko","dexscreener"]'
        && rh.body.candidates?.length === 0 && rh.seen.length === 0 && (rh.body.warnings ?? []).some((w) => /failed: coingecko, dexscreener/.test(w)));

      // More proposals than the SDK cap (10): 13 addresses from Dexscreener on Base, 3 left out and named.
      const FLOOD = Array.from({ length: 13 }, (_, i) => '0x' + (0xe000 + i).toString(16).padStart(40, '0'));
      const floodIx = async (input) => {
        const u = String(input instanceof Request ? input.url : input);
        if (u.startsWith('https://api.coingecko.com/api/v3/search')) return answer({ coins: [] });
        if (u.startsWith('https://api.dexscreener.com/latest/dex/search')) return answer({ pairs: FLOOD.map((a) => (
          { chainId: 'base', baseToken: { address: a, symbol: 'PEPE', name: 'Pepe' }, quoteToken: { address: WETH_BASE, symbol: 'WETH', name: 'Wrapped Ether' } })) });
        return answer({ error: 'unexpected' }, 599);
      };
      const flood = await (await handleFindToken(new URL('https://blazephoenix.xyz/api/token/find?chain=base&query=PEPE'), { findToken: sdkFindToken, fetch: floodIx })).json();
      const readF = new Set((flood.candidates ?? []).map((c) => c.address.toLowerCase()));
      const leftF = FLOOD.filter((a) => !readF.has(a));
      // mutant: `omittedAddresses` dropped from the answer (only the count is left) -> red
      check('find: proposals past the cap are named in omittedAddresses, every one that is not a candidate and only those',
        flood.candidates?.length === 10 && flood.omitted === 3 && flood.omittedAddresses?.length === 3
        && leftF.every((a) => flood.omittedAddresses.some((o) => o.toLowerCase() === a)));
      // mutant: `omittedNotMeasured` dropped from the answer -> red
      check('find: nothing is measured here, so every omitted proposal is in omittedNotMeasured',
        flood.omittedNotMeasured?.length === 3 && flood.omittedNotMeasured.every((a) => (flood.omittedAddresses ?? []).includes(a)));
      // mutant: the omitted warning dropped, or pushed with omitted = 0 too, or with notMeasured = 0 -> red
      check('find: the SDK omitted warning sits between the ticker warning and liquidity is not safety, only when omitted > 0',
        JSON.stringify(flood.warnings) === JSON.stringify([WARNINGS.dyor(13), WARNINGS.omitted(3, 3), WARNINGS.notSafety])
        && !(ok.body.warnings ?? []).some((w) => /omittedAddresses/.test(w)));
      // mutant: `omittedNotMeasured: r.omittedAddresses` (the two lists merged or swapped) -> red
      const stub = async ({ query, chainId }) => ({ query, chainId, mode: 'centralized', discovery: null, candidates: [], sources: [],
        omitted: 2, omittedAddresses: [B, A], omittedNotMeasured: [A], warnings: [], basis: '' });
      const passed = await (await handleFindToken(new URL('https://blazephoenix.xyz/api/token/find?chain=base&query=PEPE'), { findToken: stub })).json();
      check('find: omittedAddresses and omittedNotMeasured pass through as the SDK gives them, in queue order',
        JSON.stringify(passed.omittedAddresses) === JSON.stringify([B, A]) && JSON.stringify(passed.omittedNotMeasured) === JSON.stringify([A]));

      // mutant: chain guard dropped (the SDK's bad_chain has another message) -> red
      const badChain = await run('chain=solana&query=PEPE');
      check('find: unknown chain -> 400 bad_chain with the chain list, nothing fetched',
        badChain.res.status === 400 && badChain.body.code === 'bad_chain' && /use one of/.test(badChain.body.error) && badChain.seen.length === 0);
      // mutant: query guard dropped (the SDK answers bad_request) -> red
      const noQuery = await run('chain=base&query=%20');
      check('find: blank query -> 400 bad_query, nothing fetched', noQuery.res.status === 400 && noQuery.body.code === 'bad_query' && noQuery.seen.length === 0);

      // ── Hosted MCP: find_token and get_abi as served at POST https://blazephoenix.xyz/mcp (7050, 7039).
      const { handleMcp: mcpH, MCP_TOOLS: tools } = await load('worker/mcp.ts');
      const mcpCall = async (name, args, find) => {
        const r = await mcpH(new Request('https://x/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }) }), find);
        return (await r.json()).result;
      };
      // mutant: drop find_token from MCP_TOOLS -> red
      check('mcp: tools/list names the six tools the hosted endpoint serves, find_token included',
        JSON.stringify(tools.map((t) => t.name)) === JSON.stringify(['prepare_quote', 'decode_quote', 'decode_usd_value', 'get_deployments', 'get_abi', 'find_token']));
      // mutant: drop the BZPX refusal in findTokenProposals -> the ticker reaches the indexes
      for (const q of ['BZPX', 'bzpx', ' BZPX ']) {
        const ixM = indexes();
        const rm = await mcpCall('find_token', { chain: 'base', query: q, sources: 'centralized' }, { findToken: sdkFindToken, fetch: ixM.fn });
        check(`mcp find_token: query=${JSON.stringify(q)} -> bad_query with the coming-soon refusal, no index fetched`,
          rm?.isError === true && rm.structuredContent.code === 'bad_query' && rm.structuredContent.error === BZPX_COMING_SOON && ixM.seen.length === 0 && stray.length === 0);
      }
      // mutant: default sources to 'centralized' -> the indexes are asked without an opt-in
      { const ixD = indexes(); const rd = await mcpCall('find_token', { chain: 'base', query: 'PEPE' }, { findToken: sdkFindToken, fetch: ixD.fn });
        check('mcp find_token: no sources -> onchain_discovery_unavailable, no index fetched',
          rd?.isError === true && rd.structuredContent.code === 'onchain_discovery_unavailable' && ixD.seen.length === 0 && stray.length === 0); }
      // mutant: drop the rpc refusal -> red
      { const ixR = indexes(); const rr = await mcpCall('find_token', { chain: 'base', query: 'PEPE', sources: 'centralized', rpc: 'https://evil.example' }, { findToken: sdkFindToken, fetch: ixR.fn });
        check('mcp find_token: an rpc argument -> rpc_not_accepted, nothing fetched',
          rr?.isError === true && rr.structuredContent.code === 'rpc_not_accepted' && ixR.seen.length === 0 && stray.length === 0); }
      // mutant: accept any sources value -> red
      { const rs = await mcpCall('find_token', { chain: 'base', query: 'PEPE', sources: 'both' }, { findToken: sdkFindToken, fetch: indexes().fn });
        check('mcp find_token: sources outside onchain|centralized -> bad_sources', rs?.structuredContent?.code === 'bad_sources'); }
      // mutant: drop `onchain` or label the answer measured -> red
      { const ixC = indexes(); const rc = await mcpCall('find_token', { chain: 'base', query: 'PEPE', sources: 'centralized' }, { findToken: sdkFindToken, fetch: ixC.fn });
        const b = rc?.structuredContent ?? {};
        check('mcp find_token: sources centralized -> unverified proposals A and B, onchain NOT_MEASURED, verify, no stray fetch',
          rc?.isError === false && b.status === 'unverified proposals' && b.onchain?.status === 'NOT_MEASURED' && !!b.verify
          && JSON.stringify(b.candidates.map((x) => x.address.toLowerCase()).sort()) === JSON.stringify([A, B].sort()) && ixC.seen.length > 0 && stray.length === 0); }
      // One judge for the ticker: GET /api/token/find and find_token both call isBzpxTicker.
      // mutant: inline a second comparison in either file -> red
      check('find: REST and MCP refuse BZPX through the one exported isBzpxTicker',
        /export function isBzpxTicker/.test(read('worker/quoteApi.ts')) && /isBzpxTicker\(query\)/.test(read('worker/findToken.ts'))
        && /isBzpxTicker\(query\)/.test(read('worker/mcpFind.ts')) && !/toUpperCase\(\) === 'BZPX'/.test(read('worker/findToken.ts') + read('worker/mcpFind.ts')));
      // The judge reads the query as the SDK sends it (tokenText): hidden or control characters around
      // or inside BZPX are removed or spaced before the index lookup, so they are removed here first.
      // mutant: isBzpxTicker back to query.trim() -> each of these reaches the indexes as BZPX -> red
      for (const q of ['BZPX\u0000', '​BZPX', 'BZPX­', 'BZ\u{E0042}PX']) {
        const ixH = indexes();
        const rh = await mcpCall('find_token', { chain: 'base', query: q, sources: 'centralized' }, { findToken: sdkFindToken, fetch: ixH.fn });
        const ixR = indexes();
        const rr = await handleFindToken(new URL(`https://blazephoenix.xyz/api/token/find?chain=base&query=${encodeURIComponent(q)}`), { findToken: sdkFindToken, fetch: ixR.fn });
        const br = await rr.json();
        check(`find: query=${JSON.stringify(q)} (BZPX once the SDK strips it) -> bad_query on MCP and REST, no index fetched`,
          rh?.isError === true && rh.structuredContent.code === 'bad_query' && rh.structuredContent.error === BZPX_COMING_SOON && ixH.seen.length === 0
          && rr.status === 400 && br.code === 'bad_query' && br.error === BZPX_COMING_SOON && ixR.seen.length === 0 && stray.length === 0);
      }
      // mutant: strip every control character instead of spacing it -> 'BZ PX' is refused and never searched -> red
      { const ixS = indexes(); const rs = await mcpCall('find_token', { chain: 'base', query: 'BZ\u0000PX', sources: 'centralized' }, { findToken: sdkFindToken, fetch: ixS.fn });
        check('mcp find_token: query "BZ\\u0000PX" is "BZ PX" to the SDK, not the ticker -> the indexes are asked',
          rs?.isError === false && ixS.seen.length > 0); }
      // mutant: `args.sources ?? 'onchain'` (an explicit null defaults to onchain) -> onchain_discovery_unavailable -> red
      { const ixN = indexes(); const rn = await mcpCall('find_token', { chain: 'base', query: 'PEPE', sources: null }, { findToken: sdkFindToken, fetch: ixN.fn });
        check('mcp find_token: sources null -> bad_sources, no index fetched',
          rn?.isError === true && rn.structuredContent.code === 'bad_sources' && ixN.seen.length === 0 && stray.length === 0); }
      // A centralized proposal is verified only if the user's findToken asks the indexes too: its default,
      // sources 'onchain', discovers on chain only and never sees an index-only address.
      // mutant: drop `sources: 'both'` from VERIFY.sdk, or give find_token its own verify text -> red
      { const rv = await mcpCall('find_token', { chain: 'base', query: 'PEPE', sources: 'centralized' }, { findToken: sdkFindToken, fetch: indexes().fn });
        const rf = await mcpCall('find_token', { chain: 'base', query: 'PEPE', sources: 'onchain' }, { findToken: sdkFindToken, fetch: indexes().fn });
        check("mcp find_token: verify asks findToken for sources 'both', the same verify as GET /api/token/find, on answers and refusals",
          /findToken\(\{[^}]*rpc: '<your RPC>', sources: 'both' \}/.test(rv?.structuredContent?.verify?.sdk ?? '')
          && JSON.stringify(rv?.structuredContent?.verify) === JSON.stringify(spiedBody.verify)
          && JSON.stringify(rf?.structuredContent?.verify) === JSON.stringify(spiedBody.verify)); }

      // get_abi answers the generation it serves and the live versions, and answers `version` (7039).
      const { handleAbi: abiH } = await load('worker/quoteApi.ts');
      const liveVersions = DEPLOYMENTS.versions.filter((v) => v.status === 'live').map((v) => v.version);
      // mutant: drop the version info from get_abi -> red
      { const g = (await mcpCall('get_abi', { contract: 'quoter' })).structuredContent;
        check('mcp get_abi: names the generation 2.0.0 and the live versions, no requestedVersion when none asked',
          g.ok === true && g.generation === '2.0.0' && JSON.stringify(g.live) === JSON.stringify(liveVersions) && liveVersions.length > 0
          && !('requestedVersion' in g) && !('versionNote' in g)); }
      // mutant: versionNote on every requested version, or on none -> red
      { const g1 = (await mcpCall('get_abi', { contract: 'quoter', version: '1.0.0' })).structuredContent;
        const g2 = (await mcpCall('get_abi', { contract: 'quoter', version: '2.0.0' })).structuredContent;
        check('mcp get_abi: version 1.0.0 gets requestedVersion and the older-generation note; 2.0.0 gets no note',
          g1.ok === true && g1.requestedVersion === '1.0.0' && typeof g1.versionNote === 'string' && g1.versionNote.length > 0
          && g2.ok === true && g2.requestedVersion === '2.0.0' && !('versionNote' in g2)); }
      // mutant: ignore an unknown version -> red
      { const gb = await mcpCall('get_abi', { contract: 'quoter', version: '9.9.9' });
        check('mcp get_abi: an unknown version -> bad_version, never ignored', gb.isError === true && gb.structuredContent.code === 'bad_version'); }
      // mutant: a second producer for the version answer in mcp.ts -> red (same body as GET /api/abi)
      { const strip = ({ abi, ...rest }) => rest;
        const viaMcp = strip((await mcpCall('get_abi', { contract: 'quoter', version: '1.0.0' })).structuredContent);
        const viaRest = strip(await abiH(new URL('https://blazephoenix.xyz/api/abi?contract=quoter&version=1.0.0')).json());
        check('get_abi: MCP and GET /api/abi give the same answer, from the one abiVersionInfo',
          JSON.stringify(viaMcp) === JSON.stringify(viaRest) && /abiVersionInfo\(/.test(read('worker/mcp.ts')) && /export function abiVersionInfo/.test(read('worker/quoteApi.ts'))); }
      // mutant: drop find_token (or any tool) from the llms.txt list -> red
      { const line = read('llms.txt').split('\n').find((l) => l.startsWith('Remote MCP tools:')) ?? '';
        const named = [...line.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).filter((n) => tools.some((t) => t.name === n));
        check('docs: llms.txt "Remote MCP tools" names every tool of MCP_TOOLS, in order',
          JSON.stringify([...new Set(named)]) === JSON.stringify(tools.map((t) => t.name))); }
    } finally {
      globalThis.fetch = realFetch;
    }
    // mutant: route registered before the GET-only guard, or left out of API_PATHS -> red
    const idx = read('worker/index.ts');
    const route = idx.indexOf("if (path === '/api/token/find') return mark(await handleFindToken(url));");
    check('find: /api/token/find is in API_PATHS and routed after the GET-only guard (POST -> 405)',
      /API_PATHS = \[[^\]]*'\/api\/token\/find'/.test(idx) && route > idx.indexOf("if (request.method !== 'GET') {"));
    // mutant: OpenAPI describes a POST, or an rpc parameter -> red
    const { OPENAPI } = await load('worker/openapi.ts');
    const op = OPENAPI.paths['/api/token/find'];
    check('find: OpenAPI has GET only, parameters chain and query, no rpc',
      !!op?.get && !op.post && JSON.stringify(op.get.parameters.map((x) => x.name)) === '["chain","query"]');
    // mutant: drop the BZPX line from the OpenAPI query parameter or from llms.txt -> red
    check('find: OpenAPI query parameter and llms.txt say BZPX answers 400 bad_query and is sent to no index',
      /BZPX \(any case\) answers 400 bad_query, BZPX: coming soon, and is sent to no index/.test(op?.get?.parameters?.find((x) => x.name === 'query')?.description ?? '')
      && /`query=BZPX` \(any case\) answers `400 bad_query` with "BZPX: coming soon" and is sent to no index/.test(read('llms.txt')));
    // mutant: `measured` left out of the OpenAPI 200 answer -> red
    check('find: OpenAPI 200 answer requires measured and says not measured on-chain',
      op?.get?.responses?.['200']?.content?.['application/json']?.schema?.required?.includes('measured')
      && /measured "not measured on-chain"/.test(op?.get?.responses?.['200']?.description ?? ''));
    // mutant: omittedAddresses or omittedNotMeasured left out of the OpenAPI 200 answer -> red
    check('find: OpenAPI 200 answer requires omittedAddresses and omittedNotMeasured and describes them',
      ['omittedAddresses', 'omittedNotMeasured'].every((k) => op?.get?.responses?.['200']?.content?.['application/json']?.schema?.required?.includes(k)
        && (op?.get?.responses?.['200']?.description ?? '').includes(k)));
    check('find: README and llms.txt say unverified proposals, no RPC taken, verify on your own node',
      /unverified proposals/.test(read('README.md')) && /takes no RPC/.test(read('README.md'))
      && /unverified proposals/.test(read('llms.txt')) && /rpc_not_accepted/.test(read('llms.txt')));
  }
} catch (e) {
  check(`behaviour checks ran to the end (${e?.stack ?? e})`, false);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
// canExecute is swap math, not the token transfer. Every surface that hands out
// calldata must say so and point to the Router eth_call from the payer, and must not
// call the bytes ready to send.
const oapi = read('worker/openapi.ts');
check('no surface calls the calldata ready-to-send / signable / ready for sendTransaction',
  ![api, codec, mcp, oapi].some((s) => /ready-to-send|ready-to-broadcast|ready-to-sign|signable calldata|ready for sendTransaction/.test(s)));
// "verified calldata" alone reads as verified-to-execute; the verification is against the request.
const readme = read('README.md');
check('no surface says bare "verified calldata" (it is verified against the request, and swap math only)',
  ![api, codec, mcp, oapi, readme].some((s) => /verified calldata/.test(s)));
check('one TX_SCOPE text names the Router eth_call from the payer and the token cases',
  /export const TX_SCOPE = [^;]*eth_call to the Router from the paying address[^;]*tax, cap a wallet or exempt/.test(codec));
check('decode preview carries TX_SCOPE beside every tx',
  /executeWith: \{ router: contracts\.router, chainId: req\.chainId, \.\.\.\(tx \? \{ note: TX_SCOPE \} : \{\}\) \}/.test(codec));
check('/api/quote carries TX_SCOPE in executeWith.note when it emits tx',
  /tx \? ` \$\{TX_SCOPE\}` : ''/.test(api));
check('hosted MCP recipient, decode_quote and instructions point to a simulation from the payer',
  /recipient:[^\n]*simulate it as an eth_call to the Router from the payer/.test(mcp)
  && /simulate it as an eth_call to the Router from the paying address/.test(mcp)
  && /simulate that calldata from the paying address/.test(mcp));

// The calldata contract is written where integrators read it: the OpenAPI parameters, README and llms.txt.
const llms = read('llms.txt');
check('docs: OpenAPI userMinOut is required for calldata (min_required) and exact emits none',
  /name: 'userMinOut'[^\n]*\n\s*description: '[^\n]*required for calldata[^\n]*min_required/.test(oapi)
  && /name: 'exact'[^\n]*\n\s*description: '[^\n]*emits no calldata/.test(oapi));
check('docs: README and llms.txt say calldata needs userMinOut (min_required) and exact emits none',
  [readme, llms].every((d) => /userMinOut/.test(d) && /min_required/.test(d) && /exact=1` never emits calldata/.test(d)));

// /api/version is routed like every other API path and is handed the Worker env.
const index = read('worker/index.ts');
check('/api/version is an API path, answered by handleVersion(env)',
  /API_PATHS = \[[^\]]*'\/api\/version'/.test(index) && /path === '\/api\/version'\) return mark\(handleVersion\(env\)\)/.test(index));

// api_staking_abi_check_compares_content. scripts/gen-staking-abi.mjs --check is the guard that
// recompiles the staking source (CI job staking-abi). Run the real script on a stand-in solc that
// returns a given ABI: the ABI the file was generated from matches; a difference of the same
// length (one letter of one name, one nibble of the revision) is red, as is one item fewer; and
// --check never writes the file.
{
  const gen = await load('src/abis/staking.generated.ts');
  const genPath = join(root, 'src/abis/staking.generated.ts');
  const before = readFileSync(genPath);
  const tmp = mkdtempSync(join(tmpdir(), 'staking-abi-check-'));
  try {
    mkdirSync(join(tmp, 'node_modules', 'solc'), { recursive: true });
    mkdirSync(join(tmp, 'staking', 'src'), { recursive: true });
    for (const f of ['BlazePhoenixStaking.sol', 'BlazePhoenixMathLib.sol']) writeFileSync(join(tmp, 'staking', 'src', f), '// stand-in\n');
    writeFileSync(join(tmp, 'node_modules', 'solc', 'package.json'), '{"type":"commonjs","main":"index.js"}');
    writeFileSync(join(tmp, 'node_modules', 'solc', 'index.js'), `const abi = require(process.env.STANDIN_ABI);
module.exports = { version: () => ${JSON.stringify(gen.STAKING_ABI_COMPILER.replace(/^solc /, ''))},
  compile: () => JSON.stringify({ contracts: { 'src/BlazePhoenixStaking.sol': { BlazePhoenixStaking: { abi } } } }) };
`);
    let n = 0;
    const runCheck = (abi, rev = gen.STAKING_ABI_SOURCE_REVISION) => {
      const abiFile = join(tmp, `abi-${n++}.json`);
      writeFileSync(abiFile, JSON.stringify(abi));
      try {
        const out = execFileSync(process.execPath, [join(root, 'scripts/gen-staking-abi.mjs'), join(tmp, 'staking'), '--check'], {
          env: { ...process.env, NODE_MODULES: join(tmp, 'node_modules'), STAKING_REV: rev, STANDIN_ABI: abiFile },
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { code: 0, out };
      } catch (e) { return { code: e.status, out: String(e.stderr ?? '') }; }
    };
    const abi = JSON.parse(JSON.stringify(gen.STAKING_ABI));
    const same = runCheck(abi);
    check('staking abi --check: the ABI the file was generated from matches (exit 0)', same.code === 0 && /matches/.test(same.out));
    const i = abi.findIndex((x) => x.type === 'function');
    const name = abi[i].name;
    const letter = abi.map((x, k) => (k === i ? { ...x, name: name.slice(0, -1) + (name.endsWith('a') ? 'b' : 'a') } : x));
    check('staking abi --check: one letter of one function name changed (same file length) is red (exit 1)',
      runCheck(letter).code === 1);
    const rev = gen.STAKING_ABI_SOURCE_REVISION;
    check('staking abi --check: the file names another revision (one nibble, same file length) is red (exit 1)',
      runCheck(abi, rev.slice(0, -1) + (rev.endsWith('0') ? '1' : '0')).code === 1);
    check('staking abi --check: one item fewer is red (exit 1)', runCheck(abi.slice(1)).code === 1);
    // CI passes the checkout as a relative path (`staking`); createRequire refuses a relative one.
    const relAbi = join(tmp, `abi-${n++}.json`);
    writeFileSync(relAbi, JSON.stringify(abi));
    let rel;
    try {
      rel = { code: 0, out: execFileSync(process.execPath, [join(root, 'scripts/gen-staking-abi.mjs'), 'staking', '--check'], {
        cwd: tmp, env: { ...process.env, NODE_MODULES: 'node_modules', STAKING_REV: gen.STAKING_ABI_SOURCE_REVISION, STANDIN_ABI: relAbi },
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) { rel = { code: e.status, out: String(e.stderr ?? '') }; }
    check('staking abi --check: a relative checkout and node_modules path, as CI passes them, matches (exit 0)', rel.code === 0 && /matches/.test(rel.out));
    check('staking abi --check: never writes the generated file', readFileSync(genPath).equals(before));
  } finally {
    if (!readFileSync(genPath).equals(before)) writeFileSync(genPath, before);
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ci_staking_abi_job. The workflow is what runs --check against the staking source, and nothing
// else reads it: a step removed, --check dropped, continue-on-error or an if: would stay green.
// Read as text (no YAML dependency): a job is its 4-space block, a step its 6-space "- " item.
const ciYml = read('.github/workflows/ci.yml');
const ciBlock = (re) => (re.exec(ciYml) ?? [])[1] ?? '';
const ciSteps = (block) => block.split(/^ {6}- /m).slice(1)
  .map((s) => s.split('\n').filter((l, k) => k === 0 || l === '' || /^ {8}/.test(l)).join('\n'));
const ciOn = ciBlock(/^on:\n((?:(?: {2,}.*)?\n)*)/m);
const abiJob = ciBlock(/^ {2}staking-abi:\n((?:(?: {4,}.*)?\n)*)/m);
const abiSteps = ciSteps(abiJob);
check('ci: staking-abi runs on push to main and on every pull request',
  /^ {2}push:\n {4}branches: \[main\]$/m.test(ciOn) && /^ {2}pull_request:/m.test(ciOn));
check('ci: staking-abi runs gen-staking-abi.mjs --check at the repository root, with no if:, continue-on-error or STAKING_REV',
  abiSteps.some((s) => /^run: node scripts\/gen-staking-abi\.mjs staking --check\s*$/m.test(s) && !/working-directory/.test(s))
  && !/^\s*(?:- )?(?:if|continue-on-error):/m.test(abiJob) && !/STAKING_REV/.test(abiJob));
const revStep = abiSteps.find((s) => /^\s*id: rev\s*$/m.test(s)) ?? '';
const stakingCheckout = abiSteps.find((s) => /^\s*repository: blazephoenixxyz-crypto\/Blaze-Phoenix-Staking\s*$/m.test(s)) ?? '';
let revOut = '';
const revTmp = mkdtempSync(join(tmpdir(), 'ci-rev-'));
try {
  writeFileSync(join(revTmp, 'out'), '');
  execFileSync('bash', ['-c', (/^\s*run: (.*)$/m.exec(revStep) ?? [])[1] ?? 'false'],
    { cwd: root, env: { ...process.env, GITHUB_OUTPUT: join(revTmp, 'out') }, stdio: 'ignore' });
  revOut = readFileSync(join(revTmp, 'out'), 'utf8');
} catch { /* red below */ } finally { rmSync(revTmp, { recursive: true, force: true }); }
const namedRev = (/^export const STAKING_ABI_SOURCE_REVISION = '([0-9a-f]{40})' as const;$/m.exec(read('src/abis/staking.generated.ts')) ?? [])[1];
check('ci: staking-abi checks out the staking repository at the revision the generated file names',
  !!namedRev && revOut === `rev=${namedRev}\n`
  && /^\s*ref: \$\{\{ steps\.rev\.outputs\.rev \}\}\s*$/m.test(stakingCheckout) && /^\s*path: staking\s*$/m.test(stakingCheckout));
// ci_token_read_only. The jobs run code from two lockfiles (the API's and the staking checkout's):
// the workflow token is read-only and no checkout leaves it in .git/config.
const ciCode = ciYml.replace(/^\s*#.*$/gm, '');
const checkouts = ciSteps(ciYml.replace(/^ {2}\S.*$/gm, '')).filter((s) => /^\s*uses: actions\/checkout@/m.test(s));
check('ci: the workflow token is read-only (top-level permissions: contents: read; no write anywhere)',
  /^permissions:\n {2}contents: read\n(?! )/m.test(ciCode) && !/write/.test(ciCode));
check('ci: every actions/checkout sets persist-credentials: false',
  checkouts.length > 0 && checkouts.length === (ciCode.match(/uses: actions\/checkout@/g) ?? []).length
  && checkouts.every((s) => /^\s*persist-credentials: false\s*$/m.test(s)));

console.log(failed === 0 ? `✅ ${passed} passed, 0 failed` : `❌ ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
