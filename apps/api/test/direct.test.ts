import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { swaps } from '../src/db/schema.js';
import { scanDirectDeposits } from '../src/services/direct.js';
import { cookieFrom, createTestEnv } from './helpers.js';

type Env = Awaited<ReturnType<typeof createTestEnv>>;

const BSC_WALLET = '0x4444444444444444444444444444444444444444';
const TRON_WALLET = 'TJRyWwFs9wTFGZg3JbrVriFbNfCug5tDeC';
const MERCHANT_BASE = '0x5555555555555555555555555555555555555555';

describe('direct payments (no exchange)', () => {
  let env: Env;
  let admin: string;
  let merchant: string;
  let appId: string;

  const as = (cookie: string) => (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) =>
    env.app.inject({ method, url, payload: payload as object, headers: { cookie, 'x-zp-csrf': '1' } });
  const register = async (email: string) =>
    cookieFrom(await env.app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'correct horse battery' } }));
  const testPayment = async () => (await as(merchant)('POST', `/dashboard/apps/${appId}/test-payments`, { amount: '3', currency: 'USD' })).json();
  const quote = async (id: string, coin: string, network: string) =>
    (await env.app.inject({ method: 'POST', url: `/checkout/${id}/quotes`, payload: { coin, network } })).json();
  const startSwap = async (id: string, ref: string) => env.app.inject({ method: 'POST', url: `/checkout/${id}/swaps`, payload: { quote_ref: ref } });

  before(async () => {
    env = await createTestEnv();
    admin = await register('admin@example.com');
    merchant = await register('merchant@example.com');
    await as(admin)('POST', '/admin/wallets', { coin: 'USDT', network: 'bsc', address: BSC_WALLET });
    await as(admin)('POST', '/admin/wallets', { coin: 'USDT', network: 'tron', address: TRON_WALLET });
    await as(merchant)('PUT', '/dashboard/wallet', { settle_coin: 'USDC', settle_network: 'base' });
    appId = (await as(merchant)('POST', '/dashboard/apps', { name: 'Shop' })).json().id;
  });

  after(async () => env.close());

  it('lists registered wallets first as direct options', async () => {
    const p = await testPayment();
    const { options } = (await env.app.inject({ method: 'GET', url: `/checkout/${p.id}/options` })).json();
    assert.deepEqual(
      options.filter((o: { direct: boolean }) => o.direct).map((o: { coin: string; network: string }) => `${o.coin}/${o.network}`),
      ['USDT/bsc', 'USDT/tron'],
    );
    assert.equal(options[0].direct, true);
  });

  it('quotes a unique amount without an exchange and settles into the wallet', async () => {
    const p = await testPayment();
    const q = await quote(p.id, 'USDT', 'bsc');
    assert.equal(q.quotes.length, 1);
    assert.equal(q.quotes[0].direct, true);
    const amount = Number(q.quotes[0].deposit_amount);
    assert.ok(amount > 3 && amount < 3.02, `small unique offset, got ${amount}`);

    const res = await startSwap(p.id, q.quotes[0].ref);
    assert.equal(res.statusCode, 201, res.body);
    const swap = res.json();
    assert.equal(swap.direct, true);
    assert.equal(swap.deposit_address, BSC_WALLET);
    const [row] = await env.ctx.db.select().from(swaps).where(eq(swaps.id, swap.id));
    assert.equal(row!.nextPollAt, null, 'not polled through exchange providers');

    // A second open payment to the same wallet gets a different amount.
    const p2 = await testPayment();
    const s2 = (await startSwap(p2.id, (await quote(p2.id, 'USDT', 'bsc')).quotes[0].ref)).json();
    assert.notEqual(s2.deposit_amount, swap.deposit_amount);

    await scanDirectDeposits(env.ctx);
    const after = (await as(merchant)('GET', `/dashboard/apps/${appId}/payments/${p.id}`)).json().payment;
    assert.equal(after.status, 'paid');
    assert.deepEqual([after.settlement.coin, after.settlement.network, after.settlement.address], ['USDT', 'bsc', BSC_WALLET]);
    assert.equal(after.settlement.received_amount, swap.deposit_amount);
    const bal = (await as(merchant)('GET', '/dashboard/balances?mode=test')).json().data;
    assert.ok(bal.some((b: { coin: string; network: string }) => b.coin === 'USDT' && b.network === 'bsc'), 'credited in the coin actually received');
  });

  it('pays a merchant’s own address directly when the customer uses the same coin', async () => {
    await as(merchant)('PUT', '/dashboard/wallet', { settle_coin: 'USDC', settle_network: 'base', settle_address: MERCHANT_BASE });
    const p = await testPayment();
    const { options } = (await env.app.inject({ method: 'GET', url: `/checkout/${p.id}/options` })).json();
    assert.deepEqual(options.filter((o: { direct: boolean }) => o.direct).map((o: { coin: string }) => o.coin), ['USDC']);
    const s = (await startSwap(p.id, (await quote(p.id, 'USDC', 'base')).quotes[0].ref)).json();
    assert.equal(s.deposit_address, MERCHANT_BASE);
    await as(merchant)('PUT', '/dashboard/wallet', { settle_coin: 'USDC', settle_network: 'base' });
  });

  it('matches a live Tron deposit by exact amount and ignores others', async () => {
    const key = (await as(merchant)('POST', `/dashboard/apps/${appId}/keys`, { mode: 'live' })).json().key;
    const created = await env.app.inject({
      method: 'POST',
      url: '/v1/payments',
      headers: { authorization: `Bearer ${key}` },
      payload: { amount: '10', currency: 'USD', order_id: 'live-1' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const p = created.json();
    const q = await quote(p.id, 'USDT', 'tron');
    assert.equal(q.quotes[0].direct, true);
    const swap = (await startSwap(p.id, q.quotes[0].ref)).json();
    const raw = String(Math.round(Number(swap.deposit_amount) * 1e6));

    const realFetch = env.ctx.fetch;
    const calls: string[] = [];
    env.ctx.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      const tx = (id: string, value: string) => ({
        transaction_id: id,
        value,
        to: TRON_WALLET,
        block_timestamp: Date.now(),
        token_info: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
      });
      const fake = { ...tx('fake', raw), token_info: { address: 'TFakeTokenContract1111111111111111' } };
      return Response.json({ data: [tx('other', '10000000'), fake, tx('match', raw)] });
    }) as typeof fetch;
    try {
      await scanDirectDeposits(env.ctx);
    } finally {
      env.ctx.fetch = realFetch;
    }
    assert.ok(calls[0]!.includes(`/v1/accounts/${TRON_WALLET}/transactions/trc20`));
    assert.ok(calls[0]!.includes('only_confirmed=true'));
    const [row] = await env.ctx.db.select().from(swaps).where(eq(swaps.id, swap.id));
    assert.equal(row!.status, 'SETTLED');
    assert.equal(row!.depositTxHash, 'match', 'only the exact amount from the real USDT contract counts');
  });
});
