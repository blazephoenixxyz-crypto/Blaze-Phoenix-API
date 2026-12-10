// =============================================================================
//  REMOTE MCP ENDPOINT — POST /mcp (streamable-HTTP, stateless). ZERO RPC.
//
//  Agents quote on THEIR OWN RPC. The full toolset (get_quote, build_swap,
//  simulate_swap, check_solvency, …) is the LOCAL MCP server:
//
//      claude mcp add blazephoenix -e BLAZEPHOENIX_RPC_BASE=<your node> -- npx -y @blazephoenix/mcp
//
//  which runs on the user's machine and reads the chain through the user's
//  nodes. This hosted endpoint never performs an RPC call: it serves the
//  versioned deployment registry, the generated ABIs, and the pure codec —
//  prepare_quote returns the exact eth_call to run on your node, decode_quote
//  turns your node's answer into the quote, the Phoenix Check and verified
//  calldata. Same contract as the REST API (worker/codec.ts); never throws.
// =============================================================================

import { CORS_HEADERS, abiVersionInfo, prepareFromParams, readJsonBody } from './quoteApi';
import { decodeQuote, registryDocument } from './codec';
import { attachUsdOut, decodeUsd } from './usd';
import { findTokenProposals, QUERY_MAX, type FindDeps } from './mcpFind';
import { QUOTER_ABI, ROUTER_ABI, SOLVER_ABI, HUB_ABI, CORE_ABI, BLAZE_ERRORS_ABI, ABI_SOURCE_REVISION } from '../src/abis/blaze';

/** Protocol revisions this server speaks, newest first. initialize echoes the
 *  client's version when it is listed here and answers with the newest
 *  otherwise. Everything served (tools only, stateless, no sessions, no
 *  server-to-client requests) means the same thing in all four. 2026-07-28
 *  is NOT listed: it replaces initialize with per-request _meta and
 *  server/discover, which this endpoint does not implement yet. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === 'string' && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested : LATEST_PROTOCOL_VERSION;
}

/** The REST CORS set plus the headers a browser MCP client sends. Stateless:
 *  no Mcp-Session-Id is ever issued, so there is nothing to expose. */
export const MCP_CORS_HEADERS: Record<string, string> = {
  ...CORS_HEADERS,
  'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id, authorization',
};

const LOCAL_SERVER =
  'For one-step quotes and swaps on your own RPC, run the local server: '
  + 'claude mcp add blazephoenix -e BLAZEPHOENIX_RPC_BASE=<your node> -- npx -y @blazephoenix/mcp';

const QUOTE_PARAMS = {
  chain: { type: 'string', description: 'base | eth | optimism | arbitrum | robinhood (or a chain id)' },
  in: { type: 'string', description: 'input token — 0x address, or ETH / WETH / USDC (BZPX: coming soon, pass a token address)' },
  out: { type: 'string', description: 'output token — 0x address, or ETH / WETH / USDC (BZPX: coming soon, pass a token address)' },
  amountIn: { type: 'string', description: 'input amount in base units (wei-style integer string)' },
  recipient: { type: 'string', description: 'optional 0x address; with it, decode_quote returns unsigned calldata that clears the swap math; simulate it as an eth_call to the Router from the payer before sending' },
  slippageBps: { type: 'integer', description: '0–5000 (default 50); never below the on-chain floor' },
  userMinOut: { type: 'string', description: 'minimum output, base units, from a price you trust; required for calldata (without it decode_quote returns a txError, min_required)' },
  deadlineSec: { type: 'integer', description: 'deadline horizon in seconds, 10–3600 (default 120)' },
  exact: { type: 'boolean', description: 'true → previewPlanExact: every leg dry-run on its own venue in this block (no calldata). No tokens move from a holder, so a token that blocks or taxes its own transfer still quotes; simulate the swap from the holder to test that' },
  version: { type: 'string', description: 'protocol version: latest (default) | 1 | 2 | 2.0.0' },
  usd: { type: 'boolean', description: 'true → also `usd.in`: the eth_call valuing amountIn in USD (via USDC; USDG on Robinhood Chain), to decode with decode_usd_value; decode_quote then returns `usdOut`, the call valuing the output' },
  blockHash: { type: 'string', description: 'with usd: the hash of the block to pin usd.in at ({blockHash, requireCanonical: true}); read it with eth_getBlockByNumber and pass it to decode_usd_value too' },
} as const;

// outputSchema: the exact top-level shape each tool returns (nested objects are
// typed, not spelled out, to keep tools/list small). ok:false carries code+error.
const S = { type: 'string' } as const;
const O = { type: 'object' } as const;
const B = { type: 'boolean' } as const;
const I = { type: 'integer' } as const;
const ERR = { code: S, error: S } as const;
const outSchema = (properties: Record<string, unknown>) =>
  ({ type: 'object', required: ['ok'], properties: { ok: { type: 'boolean', description: 'false: see code, error' }, ...properties } }) as const;

export const MCP_TOOLS = [
  {
    name: 'prepare_quote',
    title: 'Prepare an on-chain quote',
    description:
      'Prepare an on-chain BlazePhoenix quote to run on YOUR OWN RPC. Returns the exact eth_call (Quoter address + calldata, '
      + 'as a ready JSON-RPC request and a curl line) plus a `request` object. Run the call on your node, then pass '
      + '`request` and the result hex to decode_quote. This server performs no RPC.',
    inputSchema: { type: 'object', required: ['chain', 'in', 'out', 'amountIn'], properties: QUOTE_PARAMS },
    outputSchema: outSchema({
      mode: { const: 'prepare' }, chainId: I, protocolVersion: S, contracts: O, call: O, rpcRequest: O, curl: S,
      request: O, decode: O, note: S, usd: O, ...ERR,
    }),
    annotations: { title: 'Prepare an on-chain quote', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'decode_quote',
    title: 'Decode a quote result',
    description:
      'Decode the eth_call result YOUR node returned for a prepare_quote call: net output after the 0.28% fee, price impact, '
      + 'the Phoenix Check verdict (ok / caution / danger / blocked — fails closed) and, in preview mode, the on-chain floor the '
      + 'Quoter reports for the route (ironFloor, effectiveMinOut). With a recipient and a userMinOut, it also returns unsigned '
      + 'calldata verified against the request, with a minimum output of the greater of your userMinOut and this quote net of '
      + 'slippageBps (a recipient without userMinOut returns a txError instead). It clears the swap math, not the token transfer: '
      + 'before sending, simulate it as an eth_call to the Router from the paying address (a token can tax, cap a wallet or exempt addresses). Pure computation.',
    inputSchema: {
      type: 'object',
      required: ['request', 'result'],
      properties: {
        request: { type: 'object', description: 'the `request` object prepare_quote returned, verbatim' },
        result: { type: 'string', description: 'the 0x hex result of the eth_call on your node' },
      },
    },
    outputSchema: outSchema({
      mode: { enum: ['preview', 'exact'] }, chainId: I, protocolVersion: S, tokenIn: S, tokenOut: S, amountIn: S,
      amountOut: S, grossAmountOut: S, quote: O, route: O, checks: O, exact: O, tx: O, minOut: S, deadline: S, entry: S,
      encodedBy: S, txError: O, approval: O, wrapRequired: B, unwrapAfter: B, executeWith: O, meta: O, usdOut: O, ...ERR,
    }),
    annotations: { title: 'Decode a quote result', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'decode_usd_value',
    title: 'Decode a USD value',
    description:
      'Decode the eth_call result YOUR node returned for a USD value (`usd.in` of prepare_quote with usd:true, or `usdOut` of '
      + 'decode_quote): the amount in USD (via USDC; USDG on Robinhood Chain; the dollar token counts as 1 USD), measured as Quoter '
      + 'netOut after the 0.28% fee, including price impact. Each via (direct, via WETH, via the tokens the direct route crosses; '
      + 'at most 8) is listed; the value is the minimum over measured vias, with the spread when two or more are measured. A via '
      + 'that reverts, finds no route or nets 0 is "not measured"; with none measured the value is "not measured", never 0. Unless '
      + 'the token is the dollar token, an answer at a block hash is `next`: the next eth_call (the vias the '
      + 'direct route discovers, then the reference ladder of the marginal price, omitted only if decimals() fails; at most 7 calls in all, at most 5 previewPlan legs '
      + 'each); run it and decode that one until complete. unitPrice is the marginal price (USD per whole '
      + 'token at the reference size, = marginalUnitPrice), not usdValue / amountIn; marginalUsdValue is amountIn at that price and '
      + 'impactBps the price impact of the amount (signed). Every `next` is pinned at the block hash of the first call (EIP-1898, '
      + 'requireCanonical) and carries the earlier results in request.prior. That needs blockHash, the hash of the block the first call ran at (read the '
      + 'header with eth_getBlockByNumber and pin the call there, or pass blockHash to prepare_quote, which pins usd.in only). usdOut of '
      + 'decode_quote is prepared at latest: replace latest with {blockHash, requireCanonical: true} of a header you read, run it, and '
      + 'pass that hash here as blockHash. Without a hash a route that crosses other tokens is "not measured", any other value comes '
      + 'from the first call with unitPrice "not measured" (the dollar token itself: 1), never a call pinned by number. If your node answers an error for the hash, start again. Pure computation.',
    inputSchema: {
      type: 'object',
      required: ['request', 'result'],
      properties: {
        request: { type: 'object', description: 'the `request` object of the USD call (usd.in, usdOut or next), verbatim' },
        result: { type: 'string', description: 'the 0x hex result of that eth_call on your node' },
        blockHash: { type: 'string', description: 'the hash of the block the first USD call ran at (optional; needed when the route crosses other tokens)' },
      },
    },
    outputSchema: outSchema({
      mode: { const: 'usd' }, complete: B, next: O, chainId: I, version: S, label: S, dollarToken: S,
      dollarDecimals: { type: ['integer', 'null'] }, token: S, amountIn: S, tokenDecimals: { type: ['integer', 'null'] },
      blockNumber: S, usdValue: { type: ['string', 'null'] }, usd: S, unitPrice: S, marginalUnitPrice: S,
      marginalUsdValue: { type: ['string', 'null'] }, marginalUsd: S, impactBps: { type: ['integer', 'null'] }, reference: { type: ['object', 'null'] }, vias: { type: 'array' },
      spread: { type: ['object', 'null'] }, reason: S, rpc: O, basis: S, ...ERR,
    }),
    annotations: { title: 'Decode a USD value', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_deployments',
    title: 'Deployment registry',
    description:
      'The versioned BlazePhoenix deployment registry: Core, Hub, Solver, Quoter and Router addresses per chain and protocol '
      + 'version, each version with its status, and the version each chain resolves to as latest (`active`: the newest '
      + 'non-deprecated version deployed on that chain).',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: outSchema({ schema: I, updatedAt: S, versions: { type: 'array' }, active: O, localServer: S }),
    annotations: { title: 'Deployment registry', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_abi',
    title: 'Contract ABI',
    description:
      'The JSON ABI of one BlazePhoenix contract, generated from the Solidity sources, with the source revision it was built '
      + 'from. Use it to encode your own calls to the addresses get_deployments returns, or pass `errors` to decode a revert '
      + 'reason from a failed swap or quote. Returns { contract, revision, generation, live, abi } (plus requestedVersion and '
      + 'versionNote when `version` is given); an unknown name or version returns ok:false with the accepted list. Pure lookup, no RPC.',
    inputSchema: {
      type: 'object',
      required: ['contract'],
      properties: {
        contract: {
          type: 'string',
          enum: ['quoter', 'router', 'solver', 'hub', 'core', 'errors'],
          description: 'quoter (quotes and previews) | router (swap entry point) | solver | hub | core | errors (the protocol custom-error set, for decoding reverts)',
        },
        version: {
          type: 'string',
          description: 'Optional protocol version (see get_deployments). Answered, never ignored: a known version returns the generation served and a note when it differs; an unknown one returns ok:false bad_version',
        },
      },
    },
    outputSchema: outSchema({ contract: S, revision: S, generation: S, live: { type: 'array' }, requestedVersion: S, versionNote: S, abi: { type: 'array' }, ...ERR }),
    annotations: { title: 'Contract ABI', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'find_token',
    title: 'Find a token by name or ticker (unverified proposals)',
    description:
      'UNVERIFIED proposals for a name or ticker on one chain. `sources` picks where candidates come from: "onchain" (the '
      + 'default; this endpoint performs no RPC, so it answers onchain_discovery_unavailable with the SDK call to run on your RPC) or "centralized", an explicit opt-in to two '
      + 'third-party, centralized indexes (CoinGecko, Dexscreener search) that returns the addresses they propose and which '
      + 'index proposed each. No RPC and no chain read here: nothing about a candidate is checked, '
      + 'the proposals are not ranked by liquidity, none is labelled and none is chosen. An index that fails is named in '
      + 'failedSources. N tokens use a ticker, impostors copy tickers, and liquidity is not safety: the answer carries '
      + '`verify`, how to read each candidate on your own node before using it.',
    inputSchema: {
      type: 'object',
      required: ['chain', 'query'],
      additionalProperties: false,
      properties: {
        chain: { type: ['string', 'integer'], description: 'base | eth | optimism | arbitrum | robinhood, or a numeric chain id' },
        query: { type: 'string', minLength: 1, maxLength: QUERY_MAX, description: 'a name or ticker, for example PEPE' },
        sources: { type: 'string', enum: ['onchain', 'centralized'], default: 'onchain', description: 'onchain (default; runs on your RPC through findToken of @blazephoenix/sdk/find, not here) | centralized (CoinGecko and Dexscreener search, third-party indexes)' },
      },
    },
    outputSchema: outSchema({
      status: S, candidateSource: S, onchain: O, query: S, chainId: I, candidates: { type: 'array' }, omitted: I, sources: { type: 'array' },
      failedSources: { type: 'array' }, verify: O, warnings: { type: 'array' }, ...ERR,
    }),
    annotations: { title: 'Find a token by name or ticker (unverified proposals)', readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  },
] as const;

type Json = Record<string, unknown>;

const json = (body: Json, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...MCP_CORS_HEADERS },
  });

const rpcResult = (id: unknown, result: Json) => json({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string, status = 200, data?: Json) =>
  json({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }, status);

const ABIS: Record<string, readonly unknown[]> = {
  quoter: QUOTER_ABI, router: ROUTER_ABI, solver: SOLVER_ABI, hub: HUB_ABI, core: CORE_ABI, errors: BLAZE_ERRORS_ABI,
};

/** Every tool here is pure: no fetch, no RPC (find_token, the one tool that reaches the two indexes, is
 *  answered in handleMcp). isError mirrors the payload's ok flag; body is the same object as text, for structuredContent. */
export function callTool(name: string, args: Json): { text: string; isError: boolean; body: Json } {
  const out = (body: Json) => ({ text: JSON.stringify(body), isError: body.ok === false, body });
  if (name === 'prepare_quote') {
    const sp = new URLSearchParams();
    for (const k of Object.keys(QUOTE_PARAMS)) {
      const v = args[k];
      // '' is sent, not absent: the REST parser below refuses it as it refuses ?userMinOut= (7413).
      if (v === undefined || v === null) continue;
      if (k === 'exact' || k === 'usd') {
        const on = v === true || v === 1 || v === 'true' || v === '1';
        if (!on && v !== false && v !== 0 && v !== 'false' && v !== '0') return out({ ok: false, code: 'bad_request', error: `${k} must be true or false` });
        if (on) sp.set(k, '1');
        continue;
      }
      if ((k === 'amountIn' || k === 'userMinOut') && typeof v === 'number' && !(Number.isSafeInteger(v) && v >= 0)) {
        return out({ ok: false, code: k === 'amountIn' ? 'bad_amount' : 'bad_min_out', error: `${k} as a number must be a safe integer; send larger amounts as a decimal string` });
      }
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') sp.set(k, String(v));
    }
    const r = prepareFromParams(sp);
    return out(r.ok ? r.body : { ok: false, code: r.code, error: r.message });
  }
  if (name === 'decode_quote') {
    const r = decodeQuote(args.request, args.result);
    return out(r.ok ? attachUsdOut(args.request, r.body) : { ok: false, code: r.code, error: r.message });
  }
  if (name === 'decode_usd_value') {
    const r = decodeUsd(args.request, args.result, args.blockHash);
    return out(r.ok ? r.body : { ok: false, code: r.code, error: r.message });
  }
  if (name === 'get_deployments') {
    return out({ ok: true, ...registryDocument(), localServer: LOCAL_SERVER });
  }
  if (name === 'get_abi') {
    const c = String(args.contract ?? '').toLowerCase();
    const abi = Object.prototype.hasOwnProperty.call(ABIS, c) ? ABIS[c] : undefined; // own keys only
    // `version` is answered like GET /api/abi does (the same producer): never silently ignored.
    const vi = abiVersionInfo(args.version ?? undefined);
    if (!vi.ok) return out({ ok: false, code: vi.code, error: vi.error });
    return out(abi ? { ok: true, contract: c, revision: ABI_SOURCE_REVISION, ...vi.info, abi } : { ok: false, code: 'bad_contract', error: `contract must be one of: ${Object.keys(ABIS).join(', ')}` });
  }
  return out({ ok: false, code: 'unknown_tool', error: `unknown tool: ${name}. Quoting on your own RPC lives in the local server — ${LOCAL_SERVER}` });
}

/** find_token reaches the two indexes (no RPC); every other tool is callTool, pure. `find` is injected in tests. */
export async function handleMcp(request: Request, find?: FindDeps): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
  // Stateless server: no SSE stream to offer on GET (the spec allows 405 here).
  if (request.method !== 'POST') {
    return json({ ok: false, code: 'method_not_allowed', error: 'MCP streamable-HTTP: POST JSON-RPC to this endpoint. Docs: https://blazephoenix.xyz/agents' }, 405);
  }

  let msg: { jsonrpc?: string; id?: unknown; method?: string; params?: Json };
  // Same body ceiling as the REST endpoints (512 KiB), applied before anything is parsed.
  const body = await readJsonBody(request);
  if (!body.ok) {
    return body.code === 'too_large'
      ? rpcError(null, -32600, body.message, 413)
      : rpcError(null, -32700, 'parse error');
  }
  msg = body.value as typeof msg;
  if (Array.isArray(msg)) return rpcError(null, -32600, 'batching not supported');

  const { id, method, params } = msg;
  // Streamable HTTP: an unsupported MCP-Protocol-Version header is a 400. A
  // missing header is allowed (pre-2025-06-18 clients, and initialize itself).
  // The error shape (-32022 + supported list) is the one 2026-07-28 clients
  // use to fall back; older clients only need the 400.
  const hdr = request.headers.get('mcp-protocol-version');
  if (hdr !== null && !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(hdr.trim())) {
    return rpcError(id ?? null, -32022, `unsupported MCP-Protocol-Version: ${hdr.slice(0, 40)}`, 400,
      { supported: [...SUPPORTED_PROTOCOL_VERSIONS], requested: hdr.slice(0, 40) });
  }
  // Notifications (no id) are acknowledged without a body.
  if (id === undefined || id === null) return new Response(null, { status: 202, headers: MCP_CORS_HEADERS });

  try {
    if (method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: { name: 'blazephoenix', title: 'BlazePhoenix registry + codec (zero RPC)', version: '2.0.0' },
        instructions:
          'BlazePhoenix on-chain DEX aggregator (Base, Ethereum, Optimism, Arbitrum, Robinhood Chain). Quotes run on the '
          + 'user\'s OWN RPC — this hosted endpoint performs no RPC: prepare_quote gives the exact eth_call to run on the '
          + 'user\'s node, decode_quote turns the result into the quote, the Phoenix Check and calldata verified against the request; '
          + 'simulate that calldata from the paying address before sending.',
      });
    }
    if (method === 'ping') return rpcResult(id, {});
    if (method === 'tools/list') return rpcResult(id, { tools: MCP_TOOLS as unknown as Json[] });
    if (method === 'tools/call') {
      const name = (params?.name as string) ?? '';
      const args = (params?.arguments as Json) ?? {};
      const { text, isError, body } = name === 'find_token'
        ? await findTokenProposals(args, find).then((b) => ({ text: JSON.stringify(b), isError: b.ok === false, body: b }))
        : callTool(name, args);
      return rpcResult(id, { content: [{ type: 'text', text }], structuredContent: body, isError });
    }
    return rpcError(id, -32601, `method not found: ${method}`);
  } catch {
    return rpcError(id, -32603, 'internal error');
  }
}
