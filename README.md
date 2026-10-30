# ZodyPay — universal crypto payment gateway

Merchants create a payment through a REST API and redirect the customer to a hosted checkout. The customer pays with any supported coin. The platform compares fixed-rate quotes from several exchange providers, routes the payment to the cheapest one, and the provider pays out **directly to the merchant's wallet** in the coin they chose. A signed webhook then confirms the payment.

Merchants choose the token they want to receive (coin + network) and either:

- **link their own wallet address**, so the provider pays them directly (non-custodial), or
- **leave the address empty**. ZodyPay then receives into an admin-configured *platform wallet* and credits the merchant's balance, which they withdraw later (custodial). If there's a platform wallet for the merchant's token it's used; otherwise the default one is.

Merchants without a wallet can **create one** on the dashboard. A 12-word recovery phrase is generated in the browser (BIP39, standard derivation paths for EVM, Tron, Bitcoin, Litecoin, Dogecoin and Solana). It's shown once and never sent to the server; only the chosen address is saved. ZodyPay never holds private keys.

```
apps/api   Fastify + TypeScript REST API, Drizzle + SQLite (libsql), optional Redis/BullMQ worker
apps/web   Next.js 16 + Tailwind: public site, docs, merchant dashboard, admin, hosted checkout
```

## Quick start

No external services needed. The data lives in a SQLite file and background jobs run inside the API process.

```bash
npm install
cp .env.example .env
# Set APP_ENCRYPTION_KEY in .env:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# For local webhook testing, also set ALLOW_PRIVATE_WEBHOOKS=true

npm run dev:api    # API on :4000, database at apps/api/data/zodypay.db (migrations run on start)
npm run dev:web    # web on :3000 (proxies /api → :4000)
```

1. Open http://localhost:3000/register. The **first account becomes the platform admin**.
2. As admin, add a platform wallet on **Admin → Wallets** (or set your own address on **Dashboard → Wallet**).
3. Create an app, then on **Payments**, click **Create test payment** to walk through the checkout.
4. Test mode uses two simulated providers (MockSwap and MockDEX), so you can see the routing choose between them. A swap settles about 4 × `MOCK_STAGE_SECONDS` after it's created. Enter `MOCK-UNDERPAY` as the refund address to simulate an underpayment.

Create or promote an admin from the command line: `npm run seed:admin -w apps/api -- you@example.com 'long-password'`.

### Docker

```bash
cp .env.example .env    # set APP_ENCRYPTION_KEY (+ provider keys for live mode)
docker compose up --build
```

This runs the API and the web app, with the SQLite database on a named volume.

### Separate worker (optional)

Set `REDIS_URL` to move background jobs out of the API process into a BullMQ worker (`npm run dev:worker`, or `node dist/worker.js` in the API image). The cache also moves to Redis. SQLite runs in WAL mode with a busy timeout, so the API and the worker can share one database file on the same host. Running several API instances across machines needs a client/server database. The data layer is Drizzle, so moving back to Postgres means changing the schema dialect and a few raw queries.

## Tests

```bash
npm test          # 29 tests: full payment lifecycle on a temp SQLite DB + provider adapter contracts
npm run typecheck
```

## How a payment flows

1. `POST /v1/payments {amount:"49.99", currency:"USD", order_id}` creates a payment. Settlement is resolved as the app's own settings, else the account's (**Wallet** page), and without an address a platform wallet is used (`settlement.custodial: true`). The amount the merchant must receive in that coin is computed and stored at this point: 1:1 for pegged stablecoins, CoinGecko price otherwise. Settlement address and network are snapshotted onto the payment.
2. The customer opens `/p/{id}` and picks a coin and network. `POST /checkout/{id}/quotes` asks every eligible provider in parallel for an **exact-output fixed-rate** quote, drops any quote that delivers less than required, and ranks the rest by deposit amount. Quote refs are single-use and stored server-side.
3. `POST /checkout/{id}/swaps` creates the provider order with the merchant's payout address. The customer sees the deposit address, QR code, memo and a countdown.
4. The worker polls active swaps, maps each provider's status to one normalized set, and updates the payment. The status change and its webhook are written in one transaction (outbox pattern).
5. The webhook is delivered with an `HMAC-SHA256` signature (`ZodyPay-Signature: t=…,v1=…`) and retried 10 times over about 2 days.

For custodial payments, the settled amount is written to the merchant's ledger in the same transaction as the `paid`/`underpaid` transition. A withdrawal request debits the balance immediately (a reservation). The admin sends the funds, converting to the requested token if it differs, and records the tx hash. Rejected or canceled requests are credited back.

Payment statuses: `pending → processing → paid | underpaid`, plus `expired`, `canceled`, `refunded` and `failed`. If a deposit arrives after expiry or cancellation and settles, the payment still moves to `paid`, because the merchant really did receive the funds.

## Direct payments (no exchange)

When the customer's coin matches a registered wallet, they pay that wallet directly: no exchange, no fees. The wallet is the merchant's own payout address for that coin, or for custodial merchants any platform wallet. These options are listed first at checkout as "Direct · no fee".

Many payments share one address, so each direct payment asks for a slightly unique amount (e.g. `3.004817 USDT`). The offset is at most about 0.5%. A chain watcher (`services/direct.ts`, `direct/watchers.ts`) matches incoming transfers by exact amount. A transaction can only ever pay one payment, and late deposits are still matched for 24 hours. Direct payments are stored as swaps with `provider: "direct"`, so statuses, webhooks and balance credits work unchanged. A custodial direct payment is credited in the coin actually received.

| Network | Coins | Source | Paid after |
|---|---|---|---|
| Ethereum, BSC, Polygon, Arbitrum, Optimism, Base, Avalanche | USDT, USDC (+DAI on Ethereum) | public RPC `eth_getLogs` | 3–30 confirmations |
| same | ETH, BNB, POL, AVAX | Etherscan v2 (`ETHERSCAN_API_KEY` required) | same |
| Tron | USDT (TRC-20), TRX | TronGrid | solidified block |
| Bitcoin, Litecoin | BTC, LTC | mempool.space / litecoinspace.org | 1 / 2 confirmations |
| Dogecoin | DOGE | BlockCypher (or Blockchair with a key) | 6 confirmations |
| Bitcoin Cash | BCH | Blockchair (`BLOCKCHAIR_API_KEY` required) | 2 confirmations |
| Solana | SOL, USDC, USDT | Solana RPC (finalized) | finalized |
| XRP Ledger | XRP | XRPL JSON-RPC | validated ledger |

Monero can't be watched without the private view key, so XMR still goes through the exchange. Token contracts are listed in `direct/assets.ts` and were checked on-chain (symbol and decimals); a wrong contract would mean deposits are never detected. Customers sending from an exchange must make sure the exact amount arrives. A mismatched amount isn't matched automatically.

## Public exchange

`/exchange` lets anyone swap crypto with no account. ZodyPay asks for no ID. Each provider's own terms still apply, and a provider can occasionally hold a swap for review. The customer enters the amount they send, and every active provider is asked for a fixed-rate quote for that exact amount. The API is under `/exchange/*` and the code is in `services/exchange.ts`.

- **Rate:** quotes are ranked by what the customer receives. All provider and payout fees are included.
- **Speed:** each provider's median time from deposit to payout over its last 50 completed ZodyPay exchanges. It needs at least 3 of them; until then the provider's own estimate is used (only ChangeNOW gives one).
- **Recommended:** the best rate, unless the fastest quote pays at most 0.5% less.
- **Chainflip** (no key, `CHAINFLIP_ENABLED`) is a decentralised AMM. Its deposit channels are opened through Chainflip's public backend via the official SDK, so no broker account is needed. It quotes float rates only, protected by a minimum price (the order is refunded if the price slips past it), so it requires a refund address. Assets: BTC, ETH, SOL, TRX, USDC and USDT on Ethereum, Arbitrum, Solana and Tron.
- **Fixed or float:** fixed rates (the default) lock the payout. Float rates have lower fees, but the payout is only an estimate and is set when the deposit is exchanged. FixedFloat and ChangeNOW offer float; SideShift is fixed-only here for now.

The customer can pick any quote. They then enter their payout address and an optional refund address, send coins to the provider's deposit address, and follow the order at `/exchange/<id>`. Status is polled from the provider (job `poll-exchanges`). ZodyPay never holds the funds. The unguessable order id is the only access to an order. When no live providers are configured, the exchange runs on the test mocks and says so on the page.

### Wallet swaps (DEX)

The **Wallet swap** tab swaps tokens on or between EVM chains (Ethereum, BSC, Polygon, Arbitrum, Optimism, Base, Avalanche) from the customer's own browser wallet. The wallet signs every step, so ZodyPay never holds funds. The code is in `dex/adapters.ts` and `services/dex.ts`, and the API is `/exchange/dex/*`.

| Source | Key | How |
|---|---|---|
| Uniswap v3 | none | On-chain QuoterV2, then a SwapRouter02 transaction built by ZodyPay. Single pools and two-hop routes via the wrapped native coin; native coins in and out are wrapped and unwrapped in one transaction. |
| LI.FI | optional `LIFI_API_KEY` | `/v1/quote`; it routes through 1inch, 0x, Sushi and others. It also supplies the token list and USD prices. |
| KyberSwap | none | `/routes` then `/route/build` |
| Velora (ParaSwap) | none | `/prices` then `/transactions` (Augustus v6.2) |
| 0x | `ZEROX_API_KEY` | Swap API v2 (AllowanceHolder). Written from the docs and not yet run live. |
| 1inch | `ONEINCH_API_KEY` | Swap API v6. Written from the docs and not yet run live. |
| Relay | none | Cross-chain only. `/quote`; delivery tracked with `/intents/status/v2` |
| deBridge | none | Cross-chain only (DLN). Charges a fixed native fee on top (for example 0.001 ETH), which is counted in the ranking and allowed in the value check up to $10 |

**Native payouts.** THORChain and Maya pay out natively on chains with no EVM wallet. THORChain covers BTC, LTC, DOGE, BCH, XRP, Tron and ZEC, from Ethereum, BSC, Avalanche or Base. Maya covers BTC, DASH, ZEC and ADA, from Ethereum or Arbitrum. The customer enters the payout address, and the wallet calls the protocol router's `depositWithExpiry`. The memo carries that address and a minimum output (`liquidity_tolerance_bps`, so fees don't count against the slippage limit). The router must match the protocol's own `inbound_addresses` entry for an open chain. Nodes are set with `THORNODE_URL` and `MAYANODE_URL`.

**Solana.** Choosing Solana as the network switches to a Jupiter panel with Phantom, Solflare or Backpack. The token list comes from LI.FI. Before the wallet signs, the Jupiter transaction must have the connected account as fee payer and must call Jupiter's program (`JUP6Lkb…`). Confirmation is read from `SOLANA_RPC_URL`.

Cross-chain routes come from LI.FI, Relay and deBridge. They're ranked the same way and show an arrival estimate. After the source transaction confirms, the page polls `/exchange/dex/status` until the route reports delivery on the destination chain.

Quotes are ranked by the USD value received minus the network fee, so a route that gives slightly more tokens but costs more gas can lose. Every built transaction is checked before it reaches the wallet:

- it must go to the chosen provider's known router (the per-chain Uniswap router, LI.FI `0x1231DEB6…`, KyberSwap `0x6131B5fa…`, Velora `0x6a000f20…`, 0x AllowanceHolder, 1inch `0x11111112…`);
- the approval target must be on the same list;
- the attached value must be exactly the sell amount for native coins and zero otherwise.

Approvals are for the exact amount, never unlimited. Uniswap transactions were checked with `eth_call` against Base mainnet state for single-hop, two-hop and token→native (unwrap) swaps.

## Project layout

```
apps/api/src
  app.ts              Fastify setup, error handling, OpenAPI (/docs)
  server.ts           API entry point (runs jobs in-process when REDIS_URL is unset)
  worker.ts jobs.ts   Optional BullMQ worker and the shared job definitions
  auth.ts             Session cookies (+CSRF header), API-key auth
  db/schema.ts        Drizzle SQLite schema → drizzle/0000_init.sql
  providers/          SwapProvider interface, SideShift, ChangeNOW, FixedFloat, mocks, network aliases
  services/           payments (state machine), checkout, provider routing + circuit breaker, pricing, webhooks, stats,
                      settlement (app → account → platform wallet), balances (ledger + withdrawals)
  routes/             v1 (merchant API), checkout (public), dashboard, admin, auth
apps/web
  app/(marketing)     Home, features, pricing, coins, FAQ, docs
  app/dashboard       Merchant dashboard (apps, keys, webhooks, payments, stats, settings, wallet & balance)
  app/admin           Platform admin (providers, health, users, payments, platform wallets, withdrawals)
  lib/wallet.ts       In-browser self-custody wallet generation (seed phrase never leaves the browser)
  app/p/[id]          Hosted checkout
```

## Coin & network icons

`apps/web/public/crypto/{coins,networks}/*.svg` are extracted from [web3icons](https://github.com/0xa3k5/web3icons) (MIT). See `public/crypto/NOTICE.txt`. Coins without a logo fall back to their ticker. To refresh them:

```bash
mkdir /tmp/w3i && cd /tmp/w3i && npm pack @web3icons/core && tar xzf web3icons-core-*.tgz
python3 -I apps/web/scripts/extract-icons.py /tmp/w3i/package/dist/svgs apps/web/public/crypto
```

The script parses the SVG strings without executing the package's code, and skips any SVG with scripts or event handlers.

## Going live

1. Create provider accounts and set their credentials in `.env`. A provider turns on when its credentials are present:
   - **SideShift**: `SIDESHIFT_SECRET` and `SIDESHIFT_AFFILIATE_ID`. Pays integrators 0.5% at no extra cost to the customer. Requires the real customer IP (`x-user-ip`) and doesn't allow proxying users. Restricted jurisdictions apply.
   - **ChangeNOW**: `CHANGENOW_API_KEY`. Set your partner fee in their dashboard.
   - **FixedFloat**: `FIXEDFLOAT_API_KEY` and `FIXEDFLOAT_API_SECRET`. Optional `FIXEDFLOAT_REFCODE` and `FIXEDFLOAT_AFFTAX`.
2. Run behind HTTPS with `COOKIE_SECURE=true` and `TRUST_PROXY=true`, so customer IPs passed to providers are the real ones. Set `WEB_URL` to the public checkout domain.
3. Make **small real payments** through each provider (for example $10–20) before onboarding merchants. There are no provider testnets.
4. Get legal advice on whether your jurisdiction treats this service as money transmission or a VASP. **Holding merchant balances in platform wallets is custodial** and very likely makes you one. If you can't take that on, don't add platform wallets: merchants then have to link their own address.

## Known limitations

- **Provider adapters need live verification.** The SideShift adapter follows its official v2 docs (quotes with `settleAmount`, `/shifts/fixed`, status values). ChangeNOW (v2 fixed-rate *reverse* flow) and FixedFloat (v2 signed POST API) were written from their published v2 API shapes, because their official docs couldn't be fetched during development. Field names are kept inside each adapter file and the contracts are unit-tested, but confirm them against your partner docs before going live.
- **Settlement isn't independently verified on-chain yet.** The provider's status plus the payout tx hash are trusted. Adding an RPC or explorer check is the next hardening step.
- **Direct payments that don't match exactly aren't credited automatically.** Examples are a wrong amount, a split payment, or an exchange withdrawal that deducted its fee. The funds are in the wallet, but an admin has to reconcile them by hand. There's no admin action for this yet.
- **Not wired in yet:** CoW Swap, cross-chain routes out of Solana, and a Solana token balance display. The hosted checkout still only uses deposit-address providers.
- **Wallet swaps haven't been run end-to-end with a real wallet.** Quotes, transaction building and the router checks are tested, and Uniswap calldata was simulated on mainnet state. Do a small swap per provider before relying on it.
- **SQLite means a single host.** Amounts are stored as exact decimal strings and summed with decimal.js, never in SQL. To scale out horizontally, move to Postgres.
- **Withdrawals are paid out by hand.** The admin sends from the platform wallet (and swaps, if another token was requested) and records the tx hash. Platform wallet balances aren't checked on-chain against the ledger, so reconcile them regularly with **Admin → Wallets → Owed to merchants**.
- Rate limits are in-memory per API instance. There's no email verification or password reset yet.
- Webhook SSRF protection resolves DNS before each send, but isn't immune to DNS rebinding. For strict isolation, send webhooks through an egress proxy.
