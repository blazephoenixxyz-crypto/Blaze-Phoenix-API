// =============================================================================
//  GET /api/openapi.json — machine-readable spec of the public integration
//  surface. Lets integrators codegen clients and lets AI agents discover and
//  wire the API without reading a docs page (pairs with /llms.txt).
// =============================================================================

import { CORS_HEADERS, MAX_BATCH, MAX_PREPARE_BATCH } from './quoteApi';

const ERROR_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', enum: [false] },
    code: { type: 'string', description: 'stable machine code (bad_*, not_deployed, no_route, decode_failed, result_mismatch, rpc_required…)' },
    error: { type: 'string' },
  },
  required: ['ok', 'code', 'error'],
} as const;

const QUOTE_SCHEMA = {
  type: 'object',
  description:
    'A quote decoded from YOUR node\'s eth_call answer (Quoter.previewPlan / previewAndEncode). Numeric fields travel as decimal strings.',
  properties: {
    ok: { type: 'boolean', enum: [true] },
    mode: { type: 'string', enum: ['preview', 'exact'] },
    chainId: { type: 'integer' },
    protocolVersion: { type: 'string', description: 'deployment version that answered (1.0.0 | 2.0.0)' },
    tokenIn: { type: 'string' },
    tokenOut: { type: 'string' },
    amountIn: { type: 'string' },
    amountOut: {
      type: 'string',
      description: 'net output after the protocol fee — compare THIS across venues',
    },
    grossAmountOut: {
      type: 'string',
      description: 'output before the protocol fee (same as quote.grossOut); amountOut + quote.protocolFee. Absent on a 2.x exact quote: amountOut is the Quoter\'s net figure, the fee taken where the Router takes it (quote.feeTakenOn: the anchor hop\'s input on a multi-hop route; on a single hop the output when it ends in a bridge, else the input)',
    },
    quote: {
      type: 'object',
      properties: {
        grossOut: { type: 'string' },
        protocolFee: { type: 'string' },
        netOut: { type: 'string' },
        ironFloor: { type: 'string' },
        effectiveMinOut: { type: 'string' },
        impactBps: { type: 'integer', maximum: 10000 },
        estGas: { type: 'string' },
        hops: { type: 'integer' },
        legs: { type: 'integer' },
        canExecute: { type: 'boolean' },
        hasSurplus: { type: 'boolean' },
        feeBps: { type: 'integer' },
      },
    },
    route: {
      type: 'object',
      description: 'full executable route struct — pass verbatim to Router.swapExactIn',
    },
    checks: {
      type: 'object',
      description:
        'Phoenix Check — deterministic quote invariants for agents and answer engines. '
        + 'Fails closed (verdict: blocked | danger | caution | ok).',
      properties: {
        verdict: { type: 'string', enum: ['blocked', 'danger', 'caution', 'ok'] },
        priceImpact: {
          type: 'object',
          properties: {
            bps: { type: 'integer' },
            verdict: { type: 'string', enum: ['blocked', 'danger', 'caution', 'ok'] },
            hardLineBps: { type: 'integer', description: '2000 = 20%, the bad-fill line' },
          },
        },
        ironFloor: {
          type: 'object',
          properties: {
            enforcedOnChain: { type: 'boolean' },
            armed: { type: 'boolean' },
            ironFloor: { type: 'string' },
            effectiveMinOut: { type: 'string' },
          },
        },
        crossCheck: {
          type: 'object',
          properties: {
            basis: { type: 'string' },
            reproducible: { type: 'boolean' },
          },
        },
      },
    },
    tx: {
      type: 'object',
      description: 'present when `recipient` and a non-zero `userMinOut` were prepared and the route can execute (preview mode only: `exact=1` never emits calldata): unsigned; it clears the swap math (canExecute), not the token transfer, so simulate it as an eth_call to the Router from the paying address before sending (executeWith.note). On 2.x the bytes are the Quoter\'s own (previewAndEncode), verified field by field.',
      properties: {
        to: { type: 'string', description: 'the Router of this version (re-resolved from the registry, never from the request)' },
        data: { type: 'string' },
        value: { type: 'string', description: '"0", or amountIn for swapExactInNative (2.x native ETH input)' },
      },
    },
    minOut: { type: 'string', description: 'minimum encoded in tx: the greatest of your userMinOut, netOut − slippage and the on-chain floor' },
    recipient: { type: 'string', description: 'with tx: the address the calldata pays (the prepared request.recipient)' },
    deadline: { type: 'string', description: 'with tx: the unix deadline encoded in the calldata (the prepared request.deadline)' },
    entry: { type: 'string', enum: ['swapExactIn', 'swapExactInNative'] },
    encodedBy: { type: 'string', enum: ['quoter', 'site'] },
    approval: { type: 'object', description: 'ERC-20 input: approve the Router for tokenIn before sending tx' },
    txError: { type: 'object', description: 'why no tx was emitted (not_executable, calldata_mismatch, wrap_required, deadline_passed, deadline_too_far (more than 3600 s ahead), min_above_quote (userMinOut above the quoted netOut, where an honest swap reverts), min_required —decode is pure and cannot authenticate your node, so a tx needs a userMinOut pinned by the caller; a recipient without one answers min_required)' },
    exact: {
      type: 'object',
      description: 'mode exact only: what the pool dry-run measures (`tested`) and what it does not (`notTested`)',
      properties: { tested: { type: 'string' }, notTested: { type: 'string' } },
    },
    wrapRequired: { type: 'boolean', description: 'in=ETH on a 1.x Router — wrap to WETH before swapping' },
    unwrapAfter: { type: 'boolean', description: 'out=ETH — the Router delivers WETH' },
    meta: {
      type: 'object',
      properties: {
        decodedBy: { type: 'string' },
        rpc: { type: 'string', enum: ['yours'] },
        version: { type: 'string' },
      },
    },
  },
  required: ['ok', 'mode', 'chainId', 'tokenIn', 'tokenOut', 'amountIn', 'amountOut', 'route'],
} as const;

/** POST /api/quote/decode with `usd` alone: the USD value (complete) or the next call to run (`next`). */
const USD_SCHEMA = {
  type: 'object',
  description: 'A USD value decoded from YOUR node\'s aggregate3 answer: complete (usdValue, or "not measured" with a reason, never 0) '
    + 'or complete false with `next`: the next call (every via again when the route discovers more, then the reference ladder of the marginal price; '
    + 'at most 7 calls, at most 5 previewPlan legs each), pinned at the first call\'s block hash, with the earlier results in request.prior. '
    + 'Without a block hash no later call runs (unitPrice "not measured", except the dollar token: 1).',
  properties: {
    ok: { type: 'boolean', enum: [true] },
    mode: { type: 'string', enum: ['usd'] },
    complete: { type: 'boolean' },
    next: { type: 'object', description: 'complete false only: the prepared next call (stage 2 and up), decoded the same way' },
    chainId: { type: 'integer' },
    version: { type: 'string' },
    label: { type: 'string', description: 'USD (via USDC) | USD (via USDG)' },
    dollarToken: { type: 'string' },
    dollarDecimals: { type: ['integer', 'null'] },
    token: { type: 'string' },
    amountIn: { type: 'string' },
    tokenDecimals: { type: ['integer', 'null'] },
    blockNumber: { type: 'string' },
    usdValue: { type: ['string', 'null'], description: 'minimum over measured vias, in dollar-token units; null when none is measured' },
    usd: { type: 'string', description: 'usdValue in dollars, or "not measured"' },
    unitPrice: { type: 'string', description: 'dollars per whole token at the reference size (the marginal price, = marginalUnitPrice), or "not measured" '
      + '(also when decoded without a block hash, except for the dollar token: the reference ladder runs only in calls pinned at it); not usdValue / amountIn, which falls with the size of the amount' },
    marginalUnitPrice: { type: 'string', description: 'dollars per whole token at the reference size, 18 decimals, or "not measured"' },
    marginalUsdValue: { type: ['string', 'null'], description: 'amountIn at the marginal price, in dollar-token units (rounded down); null when not measured' },
    marginalUsd: { type: 'string', description: 'marginalUsdValue in dollars, or "not measured"' },
    impactBps: { type: ['integer', 'null'], description: 'price impact of the amount: 1 - usdValue / (amountIn * referenceUsd / referenceSize), in basis points, signed, truncated toward zero; '
      + 'the denominator is the unrounded value of amountIn at the marginal price (marginalUsdValue is that value rounded down), with referenceSize and '
      + 'referenceUsd the amountIn and usdValue of the chosen rung of reference (amountIn itself for the dollar token); '
      + 'both readings carry the same fee; null when either side is not measured' },
    reference: { type: ['object', 'null'], description: 'the reference ladder (rungs: amountIn, usdValue = min over its vias, vias), chosen rung, final, '
      + 'and reason when no marginal price; null for the dollar token itself' },
    vias: { type: 'array', items: { type: 'object' } },
    spread: { type: ['object', 'null'] },
    reason: { type: 'string', description: 'why the value is "not measured" when no via could be measured at a block hash' },
    rpc: { type: 'object', properties: { requests: { type: 'integer', minimum: 1, maximum: 7 } } },
    basis: { type: 'string' },
  },
  required: ['ok', 'mode', 'complete'],
} as const;

/** GET /api/token/find: unverified index proposals, nothing read on chain. */
const FIND_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    status: { type: 'string' },
    measured: { type: 'string' },
    query: { type: 'string' },
    chainId: { type: 'integer' },
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        properties: { address: { type: 'string' }, chainId: { type: 'integer' }, sources: { type: 'array', items: { type: 'string' } } },
        required: ['address', 'chainId', 'sources'],
      },
    },
    omitted: { type: 'integer', minimum: 0 },
    omittedAddresses: { type: 'array', items: { type: 'string' } },
    omittedNotMeasured: { type: 'array', items: { type: 'string' } },
    sources: { type: 'array', items: { type: 'object' } },
    failedSources: { type: 'array', items: { type: 'string' } },
    verify: { type: 'object', properties: { note: { type: 'string' }, sdk: { type: 'string' }, mcp: { type: 'string' } } },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'status', 'measured', 'query', 'chainId', 'candidates', 'omitted', 'omittedAddresses', 'omittedNotMeasured', 'sources', 'failedSources', 'verify', 'warnings'],
} as const;

/** A decoded quote; with `usd` in the body it also carries that USD value (or its error), and with `usd: true`
 *  in its request the prepared call valuing its output. */
const QUOTE_WITH_USD_SCHEMA = {
  ...QUOTE_SCHEMA,
  properties: {
    ...QUOTE_SCHEMA.properties,
    usd: { oneOf: [USD_SCHEMA, ERROR_SCHEMA], description: 'the USD value sent as `usd` beside request and result' },
    usdOut: { type: 'object', description: 'request.usd true: the prepared eth_call valuing amountOut (prepared at latest; pin it at a block hash yourself)' },
  },
} as const;

/** A decode sent as `items`: one entry per item, in order, each a decoded quote or its error. */
const DECODE_BATCH_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', enum: [true] },
    count: { type: 'integer' },
    results: { type: 'array', items: { oneOf: [QUOTE_WITH_USD_SCHEMA, ERROR_SCHEMA] } },
  },
  required: ['ok', 'count', 'results'],
} as const;

const QUOTE_PARAMS = [
  {
    name: 'chain', in: 'query', required: true,
    description: 'chain id or name: 8453/base · 1/eth · 10/optimism · 42161/arbitrum · 4663/robinhood',
    schema: { type: 'string' },
  },
  {
    name: 'in', in: 'query', required: true,
    description: 'input token: 0x-address or ETH/WETH/USDC (BZPX: coming soon; anything else by address — the API never guesses a token)',
    schema: { type: 'string' },
  },
  {
    name: 'out', in: 'query', required: true,
    description: 'output token: 0x-address or ETH/WETH/USDC (BZPX: coming soon)',
    schema: { type: 'string' },
  },
  {
    name: 'amountIn', in: 'query', required: true,
    description: 'input amount in the token’s base units (integer, wei-style), at most 2^128−1 (the Router limit; above it: 400 bad_amount)',
    schema: { type: 'string', pattern: '^[0-9]{1,39}$' },
  },
  {
    name: 'recipient', in: 'query', required: false,
    description: '0x-address — with a non-zero userMinOut, the decoded response includes unsigned tx calldata (preview mode only; swap math only: simulate it from the payer before sending); without userMinOut it carries txError min_required instead',
    schema: { type: 'string' },
  },
  {
    name: 'slippageBps', in: 'query', required: false,
    description: '0–5000 (default 50); the tx minOut is the greatest of userMinOut, netOut − slippage and the on-chain floor',
    schema: { type: 'integer', minimum: 0, maximum: 5000 },
  },
  {
    name: 'userMinOut', in: 'query', required: false,
    description: 'minimum output in tokenOut base units, from a price you trust; required for calldata (decode cannot authenticate your node\'s answer, so a recipient without it gets txError min_required); the tx minOut is never below it; at most 2^256-1',
    schema: { type: 'string', pattern: '^[0-9]{1,78}$' },
  },
  {
    name: 'version', in: 'query', required: false,
    description: 'protocol version: latest (default) | 1 | 2 | 2.0.0 — see /api/deployments',
    schema: { type: 'string' },
  },
  {
    name: 'deadlineSec', in: 'query', required: false,
    description: 'tx deadline horizon in seconds, 10–3600 (default 120)',
    schema: { type: 'integer', minimum: 10, maximum: 3600 },
  },
  {
    name: 'exact', in: 'query', required: false,
    description: 'exact=1 → previewPlanExact: every leg dry-run on its own venue in this block (slower). No tokens move from a holder, so a token that blocks or taxes its own transfer still quotes. Exact mode emits no calldata: prepare a preview with recipient and userMinOut for a transaction',
    schema: { type: 'string', enum: ['1'] },
  },
  {
    name: 'usd', in: 'query', required: false,
    description: 'usd=1 adds `usd.in`: one Multicall3 eth_call (block, decimals, Quoter previewPlan netOuts) that values amountIn in "USD (via USDC)" (USDG on Robinhood Chain); the dollar token counts as 1 USD, no oracle. Send its answer to /api/quote/decode as `usd: { request, result }`; the decoded quote then carries `usdOut`, the same call for amountOut. Decode returns `next`, the next eth_call (discovered vias, then the reference ladder of the marginal unitPrice), each pinned at the block hash of the first (EIP-1898, requireCanonical): that needs the hash (blockHash here, or usd.blockHash on decode); without it a route that crosses other tokens is "not measured" and any other value has unitPrice "not measured", never a call pinned by number.',
    schema: { type: 'string', enum: ['1', '0', 'true', 'false'] },
  },
  {
    name: 'blockHash', in: 'query', required: false,
    description: 'with usd=1: the hash of the block to run `usd.in` at (read it with eth_getBlockByNumber); the call is pinned at { blockHash, requireCanonical: true } and the hash travels in usd.in.request, so every later call is pinned at the same block. A malformed hash is 400 bad_request',
    schema: { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' },
  },
] as const;

export const OPENAPI = {
  openapi: '3.1.0',
  info: {
    title: 'BlazePhoenix Integration API (your RPC)',
    version: '2.0.0',
    description:
      'On-chain DEX-aggregator integration for Base, Ethereum, Optimism, Arbitrum and Robinhood Chain. '
      + 'Quotes run on YOUR RPC: this API performs no RPC for integrators. prepare → run the returned '
      + 'eth_call on your node → decode (pure) gives the quote, the Phoenix Check and, with `recipient` and `userMinOut`, '
      + 'verified unsigned Router calldata (preview mode). /api/deployments publishes the versioned contract registry. '
      + 'No API key, no signup, open CORS. In-process instead: npm i @blazephoenix/sdk viem, or the local '
      + 'MCP server (npx -y @blazephoenix/mcp). Playground: https://blazephoenix.xyz/?tab=api',
    contact: { email: 'contact@blazephoenix.xyz', url: 'https://blazephoenix.xyz/?tab=api' },
  },
  servers: [{ url: 'https://blazephoenix.xyz' }],
  paths: {
    '/api/quote/prepare': {
      get: {
        operationId: 'prepareQuote',
        summary: 'The eth_call to run on YOUR node (zero RPC here)',
        parameters: QUOTE_PARAMS,
        responses: {
          '200': { description: 'prepared call + request to echo to decode', content: { 'application/json': { schema: {
                  type: 'object',
                  properties: {
                    ok: { type: 'boolean', enum: [true] },
                    mode: { type: 'string', enum: ['prepare'] },
                    protocolVersion: { type: 'string' },
                    call: { type: 'object', description: '{ to: Quoter, data, function, signature }' },
                    rpcRequest: { type: 'object', description: 'ready JSON-RPC eth_call body for your node' },
                    curl: { type: 'string' },
                    request: { type: 'object', description: 'echo verbatim to /api/quote/decode' },
                  },
                } } } },
          '400': { description: 'invalid parameter (bad_*) or version not deployed (not_deployed)', content: { 'application/json': { schema: ERROR_SCHEMA } } },
        },
      },
      post: {
        operationId: 'prepareQuoteBatch',
        summary: `Up to ${MAX_PREPARE_BATCH} prepared calls as ONE JSON-RPC batch for your node`,
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            properties: { requests: { type: 'array', maxItems: MAX_PREPARE_BATCH, items: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } } } },
            required: ['requests'],
          } } },
        },
        responses: {
          '200': { description: '{ rpcBatch, items } — ids in rpcBatch are item indexes', content: { 'application/json': {} } },
          '400': { description: 'invalid envelope', content: { 'application/json': { schema: ERROR_SCHEMA } } },
        },
      },
    },
    '/api/quote/decode': {
      post: {
        operationId: 'decodeQuote',
        summary: 'Your node\'s eth_call answer → quote, Phoenix Check, calldata verified against the request (pure; simulate it from the payer before sending)',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            properties: {
              request: { type: 'object', description: 'the `request` from /api/quote/prepare, verbatim' },
              result: { type: 'string', description: '0x hex result from your node' },
              items: { type: 'array', maxItems: MAX_PREPARE_BATCH, description: 'or many: [{ request, result }]' },
              usd: { type: 'object', required: ['request', 'result'], description: 'USD value: { request, result, blockHash? } — request is usd.in.request (or a `next.request`) verbatim, result your node\'s hex; blockHash is the hash of the block the first USD call ran at (needed when the route crosses other tokens and prepare had no blockHash; if both are given they must agree, else 400)',
                properties: {
                  request: { type: 'object' },
                  result: { type: 'string' },
                  blockHash: { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' },
                } },
            },
          } } },
        },
        responses: {
          '200': { description: 'decoded quote (with `usd` and `usdOut` when asked), or the USD value alone when the body has only `usd`',
            content: { 'application/json': { schema: { oneOf: [QUOTE_WITH_USD_SCHEMA, USD_SCHEMA, DECODE_BATCH_SCHEMA] } } } },
          '400': { description: 'invalid request/result', content: { 'application/json': { schema: ERROR_SCHEMA } } },
          '422': { description: 'empty result (no_route), not a Quoter answer (decode_failed), or not the Quoter answer to this request (result_mismatch)', content: { 'application/json': { schema: ERROR_SCHEMA } } },
        },
      },
    },
    '/api/deployments': {
      get: {
        operationId: 'getDeployments',
        summary: 'Versioned registry: Core/Hub/Solver/Quoter/Router per chain and version (what SDK 1.x and the MCP server resolve against)',
        responses: { '200': { description: 'registry (schema 1)', content: { 'application/json': {} } } },
      },
    },
    '/api/abi': {
      get: {
        operationId: 'getAbi',
        summary: 'Generated ABI of a protocol contract (quoter | router | solver | hub | core | errors)',
        parameters: [
          { name: 'contract', in: 'query', required: false, schema: { type: 'string' } },
          { name: 'version', in: 'query', required: false, schema: { type: 'string' }, description: 'a registry version (e.g. 1.0.0); the served generation is 2.0.0, and an older version is answered with a versionNote. Unknown → 400 bad_version' },
        ],
        responses: { '200': { description: 'abi', content: { 'application/json': {} } }, '400': { description: 'bad_contract | bad_version' } },
      },
    },
    '/api/quote': {
      get: {
        operationId: 'getQuote',
        deprecated: true,
        summary: 'Retired relay: answers 400 rpc_required with the prepared call inline — quotes run on your RPC',
        parameters: QUOTE_PARAMS,
        responses: {
          '400': { description: 'rpc_required (+ prepared) or a bad_* parameter', content: { 'application/json': { schema: ERROR_SCHEMA } } },
        },
      },
    },
    '/api/quote/batch': {
      post: {
        operationId: 'getQuoteBatch',
        deprecated: true,
        summary: `Retired relay (max ${MAX_BATCH}): answers 400 rpc_required with the prepared calls — use POST /api/quote/prepare`,
        responses: {
          '400': { description: 'rpc_required (+ prepared)', content: { 'application/json': { schema: ERROR_SCHEMA } } },
        },
      },
    },
    '/api/manifest': {
      get: {
        operationId: 'getManifest',
        summary: 'Machine-readable protocol manifest (contracts, token, event topics)',
        responses: { '200': { description: 'manifest', content: { 'application/json': {} } } },
      },
    },
    '/api': {
      get: {
        operationId: 'getDiscovery',
        summary: 'Discovery root — the API describes itself (endpoints, docs, SDK, contact)',
        responses: { '200': { description: 'discovery index', content: { 'application/json': {} } } },
      },
    },
    '/api/health': {
      get: {
        operationId: 'getHealth',
        summary: 'Service health + per-chain live flags (no upstream calls — poll freely)',
        responses: { '200': { description: 'health', content: { 'application/json': {} } } },
      },
    },
    '/api/stats': {
      get: {
        operationId: 'getStats',
        summary: 'Live protocol stats: fills + unique traders per chain from on-chain Swap events (reproducible; cached ~5min). Read totalFills TOGETHER with chainsOk/chainsTotal: it sums only the chains that answered, so with chainsOk=0 it is the sum of nothing, not a measured zero. `measured` is the boolean shortcut for chainsOk > 0.',
        responses: { '200': { description: 'stats', content: { 'application/json': {} } } },
      },
    },
    '/api/badge': {
      get: {
        operationId: 'getBadge',
        summary: 'shields.io endpoint JSON for the staking badge. Proof-of-solvency: coming soon — the badge answers status coming_soon and reads no contract',
        responses: { '200': { description: 'badge (schemaVersion 1)', content: { 'application/json': {} } } },
      },
    },
    '/api/token/find': {
      get: {
        operationId: 'findTokenProposals',
        summary: 'UNVERIFIED proposals for a name or ticker on one chain: the addresses two third-party indexes (CoinGecko, Dexscreener) propose, '
          + 'each with the index that proposed it. No chain is read and no RPC is taken (an rpc parameter is refused, never fetched); nothing is '
          + 'ranked by liquidity or labelled, and nothing here picks a token. `verify` says how to read each candidate on YOUR node. Never cached',
        parameters: [
          { name: 'chain', in: 'query', required: true, schema: { type: 'string' }, description: 'chain id or name (base, eth, optimism, arbitrum, robinhood)' },
          { name: 'query', in: 'query', required: true, schema: { type: 'string' }, description: 'a name or ticker, e.g. PEPE' },
        ],
        responses: {
          '200': {
            description: 'status "unverified proposals"; measured "not measured on-chain" (index proposals only; the on-chain index runs in findToken on your RPC); candidates (address, chainId, sources: the indexes that proposed it); omitted (proposals past the SDK '
              + 'cap of 10), omittedAddresses (those proposals, named, in queue order) and omittedNotMeasured (those of them with no '
              + 'complete measure: here, all of them); sources (each index ok, or its error) and failedSources (the name of every index that failed); verify (findToken from '
              + '@blazephoenix/sdk/find, or the find_token tool of the local MCP, both on your RPC); warnings (always: N tokens use this ticker, impostors '
              + 'copy tickers, do your own research; liquidity is not safety; when omitted > 0, the SDK omitted warning)',
            content: { 'application/json': { schema: FIND_SCHEMA } },
          },
          '400': { description: 'rpc_not_accepted, bad_chain, chain_not_live, bad_query or bad_request', content: { 'application/json': { schema: ERROR_SCHEMA } } },
          '502': { description: 'find_failed: the search did not complete', content: { 'application/json': { schema: ERROR_SCHEMA } } },
        },
      },
    },
    '/api/verify': {
      get: {
        operationId: 'verifyFact',
        summary: 'Re-execute a proof-carrying fact from /facts.json live on-chain (zero-argument reads only) and return the value with its block height; without ?fact, lists the verifiable fact ids',
        parameters: [{
          name: 'fact', in: 'query', required: false,
          description: 'fact id from /facts.json (e.g. leg-floor)',
          schema: { type: 'string' },
        }],
        responses: {
          '200': { description: 'the read and its block height, stated in `verifies`; `ok` attests that read only, and `claim` is context (or the list of verifiable ids)', content: { 'application/json': {} } },
          '404': { description: 'unknown fact id', content: { 'application/json': { schema: ERROR_SCHEMA } } },
          '422': { description: 'fact carries a prose proof, not a zero-argument call — reproduce by hand', content: { 'application/json': { schema: ERROR_SCHEMA } } },
          '502': { description: 'all upstream RPCs failed', content: { 'application/json': { schema: ERROR_SCHEMA } } },
        },
      },
    },
  },
} as const;

export function handleOpenapi(): Response {
  return new Response(JSON.stringify(OPENAPI), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=3600',
      ...CORS_HEADERS,
    },
  });
}
