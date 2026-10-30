import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Ctx } from '../src/context.js';
import { dexBuild, dexQuotes } from '../src/services/dex.js';
import { createTestEnv } from './helpers.js';

type Env = Awaited<ReturnType<typeof createTestEnv>>;

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const TAKER = '0x6666666666666666666666666666666666666666';
const KYBER_ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';

/** Fake aggregator APIs; the Uniswap RPC is down so only the HTTP aggregators answer. */
const THOR_ROUTER = '0xD37BbE5744D730a1d98d8DC97c42F0Ca46aD7146';

function fakeFetch(opts: { kyberRouter?: string; kyberValue?: string; debridgeFee?: string; thorRouter?: string } = {}) {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/thorchain/pools'))
      return json([
        { asset: 'BTC.BTC', status: 'Available', asset_tor_price: '8000000000000', balance_asset: '1' },
        { asset: 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913', status: 'Available', asset_tor_price: '100000000', balance_asset: '1' },
      ]);
    if (url.includes('/thorchain/inbound_addresses')) return json([{ chain: 'BASE', router: THOR_ROUTER, halted: false, chain_trading_paused: false }]);
    if (url.includes('/thorchain/quote/swap'))
      return json({
        inbound_address: '0x4d39d5c55cfeb48f44d680fcac20493635dafdee',
        router: opts.thorRouter ?? THOR_ROUTER,
        memo: url.includes('destination=') ? '=:b:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq:61000/1/0' : undefined,
        expiry: 2_000_000_000,
        expected_amount_out: '61500',
        total_swap_seconds: 30,
      });
    if (url.includes('li.quest/v1/tokens?chains=42161'))
      return json({ tokens: { '42161': [{ address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', name: 'ETH', decimals: 18, priceUSD: '2000' }] } });
    if (url.includes('dln.debridge.finance') && url.includes('/quote'))
      return json({ estimation: { dstChainTokenOut: { amount: '24950000000000000' } }, order: { approximateFulfillmentDelay: 3 }, fixFee: opts.debridgeFee ?? '1000000000000000' });
    if (url.includes('dln.debridge.finance') && url.includes('/create-tx'))
      return json({
        estimation: { dstChainTokenOut: { amount: '24950000000000000' } },
        fixFee: opts.debridgeFee ?? '1000000000000000',
        tx: { to: '0xeF4fB24aD0916217251F553c0596F8Edc630EB66', data: '0x03', value: opts.debridgeFee ?? '1000000000000000' },
        orderId: '0xorder',
      });
    if (url.includes('li.quest/v1/tokens'))
      return json({
        tokens: {
          '8453': [
            { address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', name: 'ETH', decimals: 18, priceUSD: '2000' },
            { address: USDC, symbol: 'USDC', name: 'USD Coin', decimals: 6, priceUSD: '1' },
          ],
        },
      });
    if (url.includes('li.quest/v1/quote'))
      return json({
        tool: 'x',
        toolDetails: { name: 'Sushi' },
        estimate: { toAmount: '24900000000000000', toAmountMin: '24800000000000000', approvalAddress: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE', gasCosts: [{ amountUSD: '0.10' }] },
        transactionRequest: { to: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE', data: '0x01', value: '0x0' },
      });
    // KyberSwap returns the most ETH but expensive gas.
    if (url.includes('kyberswap.com') && url.includes('/routes'))
      return json({ data: { routeSummary: { amountOut: '25000000000000000', gasUsd: '1.50' }, routerAddress: KYBER_ROUTER } });
    if (url.includes('kyberswap.com') && url.includes('/route/build'))
      return json({ data: { data: '0x02', routerAddress: opts.kyberRouter ?? KYBER_ROUTER, transactionValue: opts.kyberValue ?? '0', amountOut: '25000000000000000' } });
    if (url.includes('paraswap.io')) return json({ error: 'No routes found with enough liquidity' }, 400);
    return new Response('down', { status: 503 });
  }) as typeof fetch;
}

describe('wallet swaps (DEX)', () => {
  let env: Env;
  const ctxWith = (f: typeof fetch): Ctx => ({ ...env.ctx, fetch: f });
  const quote = (ctx: Ctx) => dexQuotes(ctx, { network: 'base', sell: USDC, buy: NATIVE, amount: '50', taker: TAKER, slippageBps: 50 });

  before(async () => {
    env = await createTestEnv();
  });
  after(async () => env.close());

  it('ranks by value after gas, not by the most tokens', async () => {
    const r = await quote(ctxWith(fakeFetch()));
    assert.deepEqual(r.quotes.map((q) => q.provider), ['lifi', 'kyberswap']);
    assert.equal(r.quotes[0]!.best, true);
    assert.equal(r.quotes[1]!.most_tokens, true);
    // 0.0249 ETH * $2000 - $0.10 gas beats 0.025 ETH * $2000 - $1.50.
    assert.ok(Math.abs(r.quotes[0]!.net_usd! - 49.7) < 1e-9);
    assert.equal(r.sell_usd, 50);
    const reasons = Object.fromEntries(r.skipped.map((s) => [s.provider, s.reason]));
    assert.match(reasons.velora!, /liquidity/);
    assert.equal(reasons.uniswap, 'Not responding right now');
  });

  it('builds a transaction to the known router with an exact approval target', async () => {
    const ctx = ctxWith(fakeFetch());
    const r = await quote(ctx);
    const b = await dexBuild(ctx, { ref: r.quotes.find((q) => q.provider === 'kyberswap')!.ref, taker: TAKER });
    assert.equal(b.tx.to, KYBER_ROUTER);
    assert.equal(b.spender, KYBER_ROUTER);
    assert.equal(b.sell_amount, '50000000');
    assert.equal(b.tx.value, '0x0');
    assert.equal(b.chain_id, 8453);
  });

  it('refuses transactions to unknown contracts or with an unexpected value', async () => {
    for (const opts of [{ kyberRouter: '0x000000000000000000000000000000000000bad1' }, { kyberValue: '1000' }]) {
      const ctx = ctxWith(fakeFetch(opts));
      const r = await quote(ctx);
      await assert.rejects(dexBuild(ctx, { ref: r.quotes.find((q) => q.provider === 'kyberswap')!.ref, taker: TAKER }), /route refused/);
    }
  });

  it('quotes cross-chain routes only from bridges, with arrival time and the native fee costed', async () => {
    const ctx = ctxWith(fakeFetch());
    const r = await dexQuotes(ctx, { network: 'base', toNetwork: 'arbitrum', sell: USDC, buy: NATIVE, amount: '50', taker: TAKER, slippageBps: 50 });
    assert.equal(r.cross_chain, true);
    const ids = [...r.quotes.map((q) => q.provider), ...r.skipped.map((s) => s.provider)].sort();
    assert.deepEqual(ids, ['debridge', 'lifi', 'maya', 'relay', 'thorchain']);
    const db = r.quotes.find((q) => q.provider === 'debridge')!;
    assert.equal(db.eta_seconds, 3);
    // 0.001 ETH fixed fee at $2000.
    assert.equal(db.gas_usd, 2);
    const b = await dexBuild(ctx, { ref: db.ref, taker: TAKER });
    assert.equal(b.protocol_fee, '0.001');
    assert.deepEqual(b.track, { provider: 'debridge', id: '0xorder' });
  });

  it('refuses a native fee above the cap', async () => {
    const ctx = ctxWith(fakeFetch({ debridgeFee: '10000000000000000' })); // 0.01 ETH = $20
    const r = await dexQuotes(ctx, { network: 'base', toNetwork: 'arbitrum', sell: USDC, buy: NATIVE, amount: '50', taker: TAKER, slippageBps: 50 });
    await assert.rejects(dexBuild(ctx, { ref: r.quotes.find((q) => q.provider === 'debridge')!.ref, taker: TAKER }), /route refused/);
  });

  it('pays out on Bitcoin through THORChain, only to the router the protocol lists', async () => {
    const ctx = ctxWith(fakeFetch());
    const r = await dexQuotes(ctx, { network: 'base', toNetwork: 'bitcoin', sell: USDC, buy: 'BTC.BTC', amount: '50', taker: TAKER, slippageBps: 50 });
    assert.deepEqual(r.quotes.map((q) => q.provider), ['thorchain']);
    assert.equal(r.quotes[0]!.buy_amount, '0.000615');
    assert.equal(r.quotes[0]!.value_usd, 49.2);
    const ref = r.quotes[0]!.ref;
    await assert.rejects(dexBuild(ctx, { ref, taker: TAKER }), /Enter your Bitcoin address/);
    const b = await dexBuild(ctx, { ref, taker: TAKER, recipient: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' });
    assert.equal(b.tx.to, THOR_ROUTER);
    assert.equal(b.spender, THOR_ROUTER);
    assert.equal(b.tx.value, '0x0');
    assert.deepEqual(b.track, { provider: 'thorchain', id: 'tx' });

    const evil = ctxWith(fakeFetch({ thorRouter: '0x000000000000000000000000000000000000bad1' }));
    await env.ctx.kv.take('dex:thorchain:pools');
    const r2 = await dexQuotes(evil, { network: 'base', toNetwork: 'bitcoin', sell: USDC, buy: 'BTC.BTC', amount: '50', taker: TAKER, slippageBps: 50 });
    await assert.rejects(
      dexBuild(evil, { ref: r2.quotes[0]!.ref, taker: TAKER, recipient: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' }),
      /route refused/,
    );
  });

  it('lists chains and the enabled providers over HTTP', async () => {
    const chains = (await env.app.inject({ method: 'GET', url: '/exchange/dex/chains' })).json();
    assert.ok(chains.chains.some((c: { network: string }) => c.network === 'base'));
    assert.deepEqual(
      chains.providers.map((p: { id: string }) => p.id),
      ['uniswap', 'lifi', 'kyberswap', 'velora', 'relay', 'debridge', 'thorchain', 'maya'],
    );
  });
});

describe('Solana transaction check', () => {
  it('reads the fee payer and programs of a v0 transaction', async () => {
    const { txAccountKeys } = await import('../src/services/solana-swap.js');
    const { base58 } = await import('@scure/base');
    const payer = new Uint8Array(32).fill(7);
    const program = base58.decode('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
    // 1 signature, v0 prefix, header, 2 static keys.
    const tx = new Uint8Array([1, ...new Uint8Array(64), 0x80, 1, 0, 1, 2, ...payer, ...program, 0]);
    const keys = txAccountKeys(tx);
    assert.equal(keys[0], base58.encode(payer));
    assert.equal(keys[1], 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
  });
});
