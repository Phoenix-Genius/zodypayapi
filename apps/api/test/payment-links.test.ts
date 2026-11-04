import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { cookieFrom, createTestEnv } from './helpers.js';

type Env = Awaited<ReturnType<typeof createTestEnv>>;

const WALLET = '0x5555555555555555555555555555555555555555';

describe('payment links', () => {
  let env: Env;
  let merchant: string;
  let appId: string;

  const register = async (email: string) =>
    cookieFrom(await env.app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'correct horse battery' } }));
  const send = (cookie: string, method: 'POST' | 'PUT', url: string, payload: unknown) =>
    env.app.inject({ method, url, payload: payload as object, headers: { cookie, 'x-zp-csrf': '1' } });
  const link = (body: object, cookie = merchant) => send(cookie, 'POST', `/dashboard/apps/${appId}/payment-links`, body);

  before(async () => {
    env = await createTestEnv();
    merchant = await register('m@example.com');
    await send(merchant, 'PUT', '/dashboard/wallet', { settle_coin: 'USDC', settle_network: 'base', settle_address: WALLET });
    appId = (await send(merchant, 'POST', '/dashboard/apps', { name: 'Shop' })).json().id;
  });

  after(async () => env.close());

  it('creates a live link for any amount that the payer can open', async () => {
    const res = await link({ mode: 'live', amount: '1234.56', currency: 'USD', description: 'Logo design', order_id: '1042' });
    assert.equal(res.statusCode, 201, res.body);
    const p = res.json();
    assert.equal(p.livemode, true);
    assert.equal(p.checkout_url, `http://pay.test/p/${p.id}`);

    const view = (await env.app.inject({ method: 'GET', url: `/checkout/${p.id}` })).json();
    assert.equal(view.amount, '1234.56');
    assert.equal(view.currency, 'USD');
    assert.equal(view.description, 'Logo design');
    assert.equal(view.order_id, '1042');
    assert.equal(view.merchant_name, 'Shop');
  });

  it('creates test links that stay out of live mode', async () => {
    const p = (await link({ mode: 'test', amount: '0.5', currency: 'EUR' })).json();
    assert.equal(p.livemode, false);
  });

  it('accepts every currency offered by the dashboard form in test mode', async () => {
    for (const currency of ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'CHF', 'JPY', 'SGD', 'BRL', 'INR', 'USDT', 'USDC']) {
      const res = await link({ mode: 'test', amount: '10', currency });
      assert.equal(res.statusCode, 201, `${currency}: ${res.body}`);
    }
  });

  it('gives each link its own URL and reference, and lasts 24 hours by default', async () => {
    const a = (await link({ mode: 'test', amount: '5', currency: 'USD' })).json();
    const b = (await link({ mode: 'test', amount: '5', currency: 'USD' })).json();
    assert.notEqual(a.checkout_url, b.checkout_url);
    assert.notEqual(a.order_id, b.order_id);
    const hours = (new Date(a.expires_at).getTime() - Date.now()) / 3600_000;
    assert.ok(hours > 23.9 && hours <= 24, `expected about 24h, got ${hours}`);
  });

  it('honours a chosen expiry and rejects one past 24 hours', async () => {
    const p = (await link({ mode: 'test', amount: '5', currency: 'USD', expires_in_minutes: 60 })).json();
    const hours = (new Date(p.expires_at).getTime() - Date.now()) / 3600_000;
    assert.ok(hours > 0.9 && hours <= 1, `expected about 1h, got ${hours}`);
    assert.equal((await link({ mode: 'test', amount: '5', currency: 'USD', expires_in_minutes: 1441 })).statusCode, 400);
  });

  it('rejects invalid amounts', async () => {
    for (const amount of ['0', '-5', 'abc', '']) {
      assert.equal((await link({ mode: 'test', amount, currency: 'USD' })).statusCode, 400, `amount "${amount}"`);
    }
  });

  it('only lets the owner create links for an app', async () => {
    const other = await register('other@example.com');
    assert.equal((await link({ mode: 'live', amount: '5', currency: 'USD' }, other)).statusCode, 404);
  });
});
