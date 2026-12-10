// =============================================================================
//  find_token on the hosted MCP endpoint: UNVERIFIED proposals for a name or
//  ticker, the addresses two third-party indexes (CoinGecko, Dexscreener)
//  propose on one chain, and which index proposed each. Nothing more.
//
//  This endpoint performs no RPC: it reads no chain and takes no RPC URL (an
//  `rpc` argument is refused, never fetched). The only outbound requests are
//  the SDK's own index lookups. Proposals are not ranked by liquidity and none
//  is labelled; the answer carries `verify`, how to read each candidate on the
//  user's own node (findToken from @blazephoenix/sdk/find, or the find_token
//  tool of the local MCP server). Same shape as GET /api/token/find of the API.
//
//  The index lookups are the SDK's, unchanged: findToken runs with sources
//  'centralized' and a reader that refuses every chain read, so only its
//  proposal step does any work.
// =============================================================================

import { BlazeError } from '@blazephoenix/sdk';
import { findToken as sdkFindToken, WARNINGS, type FindReader } from '@blazephoenix/sdk/find';
import { resolveChainParam } from '../src/lib/chainAlias';
import { CHAIN_ORDER, isDexLive } from '../src/config/chains';
import { BZPX_COMING_SOON, isBzpxTicker } from './quoteApi';

export interface FindDeps {
  findToken: typeof sdkFindToken;
  /** fetch for the indexes (default: the SDK's, globalThis.fetch). */
  fetch?: typeof fetch;
}

export const STATUS = 'unverified proposals';
/** Where candidates come from. On-chain discovery is the default; it needs an RPC, which this endpoint never
 *  calls, so the `sources === 'onchain'` branch below points to the SDK on the user's RPC. The third-party
 *  indexes are an explicit opt-in. */
export const SOURCES = ['onchain', 'centralized'] as const;
export const CENTRALIZED = 'centralized: CoinGecko and Dexscreener search, third-party indexes you opted into with sources: "centralized"';
export const ONCHAIN_PENDING = 'On-chain candidate discovery (the default, sources: "onchain") reads the chain, and this endpoint performs no RPC. '
  + "Run findToken({ query, chainId, rpc: '<your RPC>' }) from @blazephoenix/sdk/find on YOUR RPC: it discovers candidates on chain and measures each one there. "
  + 'Or pass sources: "centralized" to opt into unverified proposals from two third-party, centralized indexes (CoinGecko, Dexscreener search).';
export const QUERY_MAX = 64;
/** What this endpoint did not do, said in the answer: the candidates were proposed, never measured on chain. */
export const ONCHAIN = {
  status: 'NOT_MEASURED',
  reason: 'The candidates come from two centralized, third-party indexes (CoinGecko, Dexscreener search) and were not measured on chain: '
    + 'this endpoint performs no RPC, so no code, symbol, decimals, balance or depth of any candidate was read.',
  path: "On-chain: findToken({ query, chainId, rpc: '<your RPC>' }) from @blazephoenix/sdk/find runs on YOUR RPC (sources \"onchain\" is its default): "
    + 'it discovers candidates on chain and measures each one there.',
} as const;
/** The ticker count when nothing was read: absent is not zero, so no number of tokens is claimed. */
export const DYOR_NONE_PROPOSED = "How many tokens use this ticker is NOT_MEASURED: the indexes proposed no candidate and no symbol was read here; impostors copy tickers; do your own research.";

export const VERIFY = {
  note: 'Nothing here was read on chain: an index can propose any address. Read each candidate on YOUR RPC before using it.',
  sdk: "findToken({ query, chainId, rpc: '<your RPC>' }) from @blazephoenix/sdk/find: code, symbol, name, decimals, look-alike check, depth measured by the Quoter, venue balances",
  mcp: 'the find_token tool of the local MCP server (npx -y @blazephoenix/mcp, reading your node from BLAZEPHOENIX_RPC_URL or BLAZEPHOENIX_RPC_<CHAIN>)',
} as const;

/** Refuses every chain read: the proposals are returned as proposed, never read here. */
const refuse = async (): Promise<never> => { throw new Error('not read here: verify on your RPC'); };
export const NO_READ: FindReader = { hasCode: refuse, erc20: refuse, balanceOf: refuse, usdValue: refuse };

type Json = Record<string, unknown>;
const fail = (code: string, error: string): Json => ({ ok: false, code, error, verify: VERIFY });

export async function findTokenProposals(args: Json, deps: FindDeps = { findToken: sdkFindToken }): Promise<Json> {
  if (Object.prototype.hasOwnProperty.call(args, 'rpc')) {
    return fail('rpc_not_accepted', 'this endpoint takes no RPC and reads no chain: run findToken or find_token on your own node to verify');
  }
  const c = args.chain;
  const chainId = resolveChainParam(typeof c === 'string' || typeof c === 'number' ? String(c) : null);
  if (!chainId) return fail('bad_chain', `unknown chain — use one of: ${CHAIN_ORDER.join(', ')} (or base/eth/optimism/arbitrum/robinhood)`);
  if (!isDexLive(chainId)) return fail('chain_not_live', 'DEX not deployed on this chain yet');
  const query = typeof args.query === 'string' ? args.query : '';
  if (query.trim() === '') return fail('bad_query', 'query: a name or ticker');
  if (query.length > QUERY_MAX) return fail('bad_query', `query: at most ${QUERY_MAX} characters`);
  // Same judge as GET /api/token/find: BZPX is never sent to an index, whatever the sources.
  if (isBzpxTicker(query)) return fail('bad_query', BZPX_COMING_SOON);
  const sources = args.sources ?? 'onchain';
  if (!(SOURCES as readonly unknown[]).includes(sources)) return fail('bad_sources', `sources: one of ${SOURCES.join(', ')}`);
  if (sources === 'onchain') return fail('onchain_discovery_unavailable', ONCHAIN_PENDING);

  try {
    const r = await deps.findToken({ query, chainId, sources: 'centralized', reader: NO_READ, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
    const proposed = r.candidates.length + r.omitted;
    const failedSources = r.sources.filter((s) => !s.ok).map((s) => s.name);
    // Absent is not zero: with an index down, the count covers only the indexes that answered.
    // No symbol is read here, so the ticker count is NOT_MEASURED: every proposal counts as not read, never as a token using the ticker.
    const dyor = proposed > 0 ? WARNINGS.dyor(0, proposed) : DYOR_NONE_PROPOSED;
    const partial = failedSources.length > 0 ? [`The count covers only the indexes that answered; failed: ${failedSources.join(', ')}.`] : [];
    return {
      ok: true,
      status: STATUS,
      candidateSource: CENTRALIZED,
      onchain: ONCHAIN,
      query: r.query,
      chainId: r.chainId,
      candidates: r.candidates.map((x) => ({ address: x.address, chainId: r.chainId, sources: x.sources })),
      omitted: r.omitted,
      sources: r.sources,
      failedSources,
      verify: VERIFY,
      warnings: [dyor, ...partial, WARNINGS.notSafety],
    };
  } catch (e) {
    if (e instanceof BlazeError && (e.code === 'bad_request' || e.code === 'bad_chain')) return fail(e.code, e.message);
    return fail('find_failed', e instanceof Error ? e.message : String(e));
  }
}
