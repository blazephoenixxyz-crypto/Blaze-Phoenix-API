# BlazePhoenix API

Source of the BlazePhoenix HTTP API and remote MCP endpoint, published so that
security researchers can read exactly what they are testing.

The API is served from **https://blazephoenix.xyz** (`/api/*` and `/mcp`). It runs
as a Cloudflare Worker; this repository holds the Worker source and the small set
of modules it imports.

## Design property: your RPC, not ours

The quote path performs **no RPC on our side**. `GET /api/quote/prepare` returns the
exact `eth_call` to run on *your* node, and `POST /api/quote/decode` is a pure
function that turns your node's answer into the quote, the Phoenix Check verdict
and calldata verified against the request (it clears the swap math, not the token transfer:
simulate it from the paying address before sending). Calldata needs `recipient` and a
non-zero `userMinOut` on `prepare`, a minimum you pin from a price you trust, because decode
cannot authenticate your node's answer; without it `decode` answers `txError.min_required`.
The calldata minimum is the greatest of `userMinOut`, the quote net of `slippageBps` and the
on-chain floor, and `exact=1` never emits calldata. The SDK and the local MCP server do both
steps in-process.

The legacy relay endpoints (`GET /api/quote`, `POST /api/quote/batch`) are retired:
they answer `400 rpc_required` with the prepared call inline.

## Networks and versions

Protocol V1 is live on Base (8453), Ethereum (1), Optimism (10), Arbitrum (42161) and
Robinhood Chain (4663). V2 (Router, Solver, Hub, Quoter and Gate, with the Core and Math
libraries) is pending, so `GET /api/deployments` lists it as pending; it
targets Ethereum, Base, Optimism, Arbitrum, Robinhood Chain and Avalanche C-Chain. `prepare` takes an optional `version` (`latest`, `1`, `2` or a full version
such as `2.0.0`); without it, each chain uses its newest deployed version.

## Cost, what you bring, limits

- **Free and keyless.** No API key, no signup, open CORS.
- **You bring the RPC node for quotes.** `prepare` hands you the `eth_call`; you run it
  on your own node and send the answer to `decode`. The SDK and the local MCP server read
  their node URL from your configuration (`BLAZEPHOENIX_RPC_URL` or
  `BLAZEPHOENIX_RPC_<CHAIN>`).
- **Nothing to bring for the other reads.** `/api/stats`, `/api/tape` and `/api/verify`
  read the chain from our side. `/api/badge` and `/solvency` read nothing:
  proof-of-solvency: coming soon.
- **Batch limits.** `POST /api/quote/prepare` takes up to 32 requests, and
  `POST /api/quote/decode` up to 32 items.
- **USD value.** `usd=1` on prepare adds one more `eth_call` (Multicall3: block,
  decimals and Quoter `previewPlan` net outputs through USDC, WETH and the tokens the
  route crosses) that values the amount in "USD (via USDC)" (USDG on Robinhood Chain).
  The dollar token counts as 1 USD; no oracle or third-party price. The value is the
  minimum over the measured paths; a path that cannot be measured says `not measured`,
  never 0 (`worker/usd.ts`). `unitPrice` is the marginal price, read on a reference
  ladder (not `usdValue / amountIn`), with `marginalUsdValue` and `impactBps`. Decode
  returns the next call until the value is complete (at most 7 calls, each holding
  at most 5 `previewPlan` legs so it stays under the per-call gas cap): the vias the
  route discovers, then the ladder. Every later call is pinned at the block hash of
  the first (EIP-1898, `requireCanonical`) and carries the earlier results in
  `request.prior`; pass that hash as `blockHash` on prepare or `usd.blockHash` on
  decode. Without it the value of a route that crosses other tokens is
  `not measured`, and any other value comes from the first call alone with
  `unitPrice` `not measured` (never a call pinned by number), except for the
  dollar token itself, whose `unitPrice` is `1` without a hash.
- **Token finder.** `GET /api/token/find?chain=base&query=PEPE` returns only the
  addresses two third-party indexes (CoinGecko, Dexscreener) propose for a name or
  ticker, each with the index that proposed it, labelled `unverified proposals`. It
  reads no chain and takes no RPC: an `rpc` parameter is refused, never fetched, so
  the Worker never calls a host the caller names. Nothing is ranked by liquidity or
  labelled; an index that fails is listed by name, never hidden. Proposals past the
  SDK cap are named in `omittedAddresses` (and `omittedNotMeasured`), not only
  counted in `omitted`. `verify` says how to
  read the candidates on your own node (`findToken` from `@blazephoenix/sdk/find` (with `sources: 'both'`, so the index proposals are read too), or
  the local MCP's `find_token`), and the warnings ride on every answer: N tokens use
  this ticker, impostors copy tickers, do your own research; liquidity is not safety.
  Never cached (`worker/findToken.ts`).
- **Metering.** Only requests that Cloudflare's bot score marks as suspect are metered
  (`worker/requestClass.ts`); verified crawlers and ordinary clients are not.

For agents, [`llms.txt`](./llms.txt) describes this API in the [llmstxt.org](https://llmstxt.org) format.

## Endpoints

| Method | Path | What it does |
|---|---|---|
| GET | `/api` | Discovery root: endpoints, docs, SDK, contact |
| GET | `/api/openapi.json` | The OpenAPI description of this API |
| GET | `/api/quote/prepare` | The `eth_call` to run on your node |
| POST | `/api/quote/prepare` | Several prepared calls as one JSON-RPC batch |
| POST | `/api/quote/decode` | Your node's answer to quote, Phoenix Check, calldata (pure) |
| GET | `/api/deployments` | Versioned contract registry per chain |
| GET | `/api/abi` | Generated ABI of a protocol contract |
| GET | `/api/manifest` | Contracts, token and event topics |
| GET | `/api/health` | Service health and per-chain flags |
| GET | `/api/stats` | Fills and unique traders from on-chain `Swap` events |
| GET | `/api/tape` | Recent swaps |
| GET | `/api/badge` | shields.io endpoint for the staking badge (proof-of-solvency: coming soon) |
| GET | `/api/verify` | Re-executes a proof-carrying fact live on-chain |
| GET | `/api/token/find` | Unverified proposals for a name or ticker from CoinGecko and Dexscreener; no chain read, verify on your RPC |
| GET | `/solvency` | Staking page (proof-of-solvency: coming soon) |
| POST | `/mcp` | Remote MCP endpoint (streamable HTTP, stateless) |
| GET | `/api/quote`, POST `/api/quote/batch` | Retired; answer `400 rpc_required` |

`worker/openapi.ts` is the authoritative description of request and response shapes.

## Layout

```
worker/   the Worker: router, quote codec, MCP tools, solvency, verify, OpenAPI
src/      the ABIs, chain and deployment config, and helpers the Worker imports
```

## Check it yourself

```bash
npm install
npm run typecheck
npm test
```

## What differs from the deployed source

Measured on 9 December 2026 (19:37 UTC): the `tools/list` answer of the hosted MCP
(`POST https://blazephoenix.xyz/mcp`) compared with `MCP_TOOLS` in `worker/mcp.ts`.
This compares the MCP tool list only. The measured differences:

1. **Tool count.** The hosted MCP lists 6 tools and `worker/mcp.ts` lists 5.
   `find_token` is served by the hosted MCP only.
2. **`prepare_quote`.** The tool description differs: in preview mode the hosted one
   also returns `crossCheck`, a second eth_call whose result goes to `decode_quote` as
   `exactResult`.
   `crossCheck` is in the hosted output schema only. The descriptions of `in`, `out`,
   `recipient`, `slippageBps`, `userMinOut` and `exact` differ. Only this tree's `in`
   and `out` say "BZPX: coming soon, pass a token address".
3. **`decode_quote`.** The tool description differs. The input `exactResult` and the
   output `amountOutBasis` are in the hosted schemas only.
4. **The other three tools.** `decode_usd_value`, `get_deployments` and `get_abi` are
   identical: name, description and schemas.

Provider keys are blank in this tree (`ALCHEMY_KEYS` and `DRPC_KEY` in
`src/config/chains.ts`).

## Security

To report a vulnerability, see [SECURITY.md](./SECURITY.md).
This API is in scope of the public [bug bounty](https://blazephoenix.xyz/bounty).

Related repositories:
[SDK](https://github.com/blazephoenixxyz-crypto/SDK) ·
[MCP server](https://github.com/blazephoenixxyz-crypto/blazephoenix-mcp) ·
[Contracts](https://github.com/blazephoenixxyz-crypto/Blaze-Phoenix-Dex)

## License

MIT, see [LICENSE](./LICENSE). The protocol contracts in
[Blaze-Phoenix-Dex](https://github.com/blazephoenixxyz-crypto/Blaze-Phoenix-Dex) carry their own license.
