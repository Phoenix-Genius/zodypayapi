import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { exchanges } from '../src/db/schema.js';
import { pollDueExchanges, providerSpeeds } from '../src/services/exchange.js';
import { createTestEnv } from './helpers.js';

type Env = Awaited<ReturnType<typeof createTestEnv>>;

const DEST = '0x6666666666666666666666666666666666666666';

describe('public exchange (no login)', () => {
  let env: Env;
  const post = (url: string, payload: unknown) => env.app.inject({ method: 'POST', url, payload: payload as object });
  const quotes = async (amount = '100') =>
    (await post('/exchange/quotes', { from: { coin: 'USDT', network: 'tron' }, to: { coin: 'ETH', network: 'base' }, amount })).json();

  before(async () => {
    env = await createTestEnv();
  });
  after(async () => env.close());

  it('lists assets without a session', async () => {
    const res = await env.app.inject({ method: 'GET', url: '/exchange/assets' });
    assert.equal(res.statusCode, 200);
    const { assets, livemode } = res.json();
    assert.equal(livemode, false);
    assert.ok(assets.some((a: { coin: string; can_send: boolean }) => a.coin === 'BTC' && a.can_send));
  });

  it('ranks quotes for an exact amount sent and recommends a fast one that costs almost nothing extra', async () => {
    const q = await quotes();
    assert.equal(q.quotes.length, 2);
    assert.ok(q.quotes.every((x: { deposit_amount: string }) => x.deposit_amount === '100'));
    const [first, second] = q.quotes;
    // MockDEX has the lower fee (0.5%) but a 30 min estimate; MockSwap is 0.3% worse and 5 min.
    assert.equal(first.provider, 'mock-dex');
    assert.equal(first.best_rate, true);
    assert.ok(Number(first.settle_amount) > Number(second.settle_amount));
    assert.equal(second.fastest, true);
    assert.equal(second.recommended, true);
    assert.equal(second.eta_minutes, 5);
    assert.equal(second.eta_source, 'provider');
  });

  it('quotes float-rate estimates that beat fixed rates and records the order as float', async () => {
    const float = (
      await post('/exchange/quotes', { from: { coin: 'USDT', network: 'tron' }, to: { coin: 'ETH', network: 'base' }, amount: '100', float: true })
    ).json();
    const fixed = await quotes();
    assert.equal(float.float, true);
    assert.ok(float.quotes.every((q: { float: boolean }) => q.float));
    const best = (r: { quotes: { settle_amount: string }[] }) => Math.max(...r.quotes.map((q) => Number(q.settle_amount)));
    assert.ok(best(float) > best(fixed));
    const res = await post('/exchange/orders', { quote_ref: float.quotes[0].ref, address: DEST });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().float, true);
  });

  it('rejects swapping a coin for itself and explains amounts below the minimum', async () => {
    const same = await post('/exchange/quotes', { from: { coin: 'BTC', network: 'bitcoin' }, to: { coin: 'BTC', network: 'bitcoin' }, amount: '1' });
    assert.equal(same.statusCode, 400);
    const tiny = await quotes('0.5');
    assert.equal(tiny.quotes.length, 0);
    assert.equal(tiny.skipped.length, 2);
    assert.equal(tiny.skipped[0].min, '1');
    assert.match(tiny.skipped[0].reason, /Minimum is 1 USDT/);
  });

  it('creates an order, tracks it to settlement and learns the provider speed', async () => {
    const q = await quotes();
    const pick = q.quotes.find((x: { recommended: boolean }) => x.recommended);
    const res = await post('/exchange/orders', { quote_ref: pick.ref, address: DEST, refund_address: 'TJRyWwFs9wTFGZg3JbrVriFbNfCug5tDeC' });
    assert.equal(res.statusCode, 201, res.body);
    const order = res.json();
    assert.match(order.id, /^exc_/);
    assert.equal(order.status, 'awaiting_deposit');
    assert.equal(order.settle_address, DEST);
    assert.equal(order.settle_amount, pick.settle_amount);

    // The quote is single-use.
    assert.equal((await post('/exchange/orders', { quote_ref: pick.ref, address: DEST })).statusCode, 410);

    await env.ctx.db.update(exchanges).set({ nextPollAt: new Date(0) }).where(eq(exchanges.id, order.id));
    assert.ok((await pollDueExchanges(env.ctx)) >= 1);
    const done = (await env.app.inject({ method: 'GET', url: `/exchange/orders/${order.id}` })).json();
    assert.equal(done.status, 'settled');
    assert.equal(done.settled_amount, pick.settle_amount);
    const [row] = await env.ctx.db.select().from(exchanges).where(eq(exchanges.id, order.id));
    assert.ok(row!.depositedAt && row!.settledAt);
    assert.equal(row!.nextPollAt, null);

    // Two more settled orders give enough samples for a measured speed.
    const now = Date.now();
    await env.ctx.db.insert(exchanges).values(
      [1, 2].map((i) => ({ ...row!, id: `exc_speed${i}`, providerOrderId: `speed${i}`, depositedAt: new Date(now - 4 * 60_000), settledAt: new Date(now) })),
    );
    await env.ctx.kv.take('exchange:speeds:TEST');
    const speeds = await providerSpeeds(env.ctx, 'TEST');
    assert.equal(speeds[pick.provider]?.samples, 3);
  });

  it('404s unknown orders', async () => {
    const res = await env.app.inject({ method: 'GET', url: '/exchange/orders/exc_AAAAAAAAAAAAAAAAAAAAAAAA' });
    assert.equal(res.statusCode, 404);
  });
});
