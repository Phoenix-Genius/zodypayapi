import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { swaps } from '../src/db/schema.js';
import { loadConfig } from '../src/config.js';
import { createGuardarianProvider } from '../src/providers/guardarian.js';
import { createProviderRegistry } from '../src/providers/registry.js';
import { ProviderError } from '../src/providers/types.js';
import { pollSwap } from '../src/services/payments.js';
import { cookieFrom, createTestEnv } from './helpers.js';

type Env = Awaited<ReturnType<typeof createTestEnv>>;

const WALLET = '0x5555555555555555555555555555555555555555';

describe('card and bank payments at checkout', () => {
  let env: Env;
  let merchant: string;
  let appId: string;

  const as = (method: 'POST' | 'PUT', url: string, payload: unknown) =>
    env.app.inject({ method, url, payload: payload as object, headers: { cookie: merchant, 'x-zp-csrf': '1' } });
  const post = (url: string, payload?: object) => env.app.inject({ method: 'POST', url, payload });
  const testPayment = async () => (await as('POST', `/dashboard/apps/${appId}/test-payments`, { amount: '50', currency: 'USD' })).json();

  before(async () => {
    env = await createTestEnv();
    merchant = cookieFrom(await env.app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'm@example.com', password: 'correct horse battery' } }));
    await as('PUT', '/dashboard/wallet', { settle_coin: 'USDC', settle_network: 'base', settle_address: WALLET });
    appId = (await as('POST', '/dashboard/apps', { name: 'Shop' })).json().id;
  });

  after(async () => env.close());

  it('offers fiat on the checkout and charges the estimate plus the rate buffer', async () => {
    const p = await testPayment();
    const { fiat } = (await env.app.inject({ method: 'GET', url: `/checkout/${p.id}/options` })).json();
    assert.deepEqual(fiat, { provider_name: 'MockRamp', currency: 'USD' });

    const q = (await post(`/checkout/${p.id}/fiat/quotes`)).json();
    assert.equal(q.fiat_currency, 'USD');
    assert.equal(q.fiat_amount, '51.51'); // 50 * 1.02 (mock fee) * 1.01 (buffer)
  });

  it('takes a payment from order to paid, delivered to the merchant wallet', async () => {
    const p = await testPayment();
    const q = (await post(`/checkout/${p.id}/fiat/quotes`)).json();
    const res = await post(`/checkout/${p.id}/fiat/orders`, { quote_ref: q.ref });
    assert.equal(res.statusCode, 201, res.body);
    const swap = res.json();
    assert.equal(swap.fiat, true);
    assert.ok(swap.checkout_url);
    assert.equal(swap.deposit_address, '');

    const [row] = await env.ctx.db.select().from(swaps).where(eq(swaps.id, swap.id));
    await pollSwap(env.ctx, row!);
    const view = (await env.app.inject({ method: 'GET', url: `/checkout/${p.id}` })).json();
    assert.equal(view.status, 'paid');
  });

  it('uses a quote only once and only for its own payment', async () => {
    const a = await testPayment();
    const b = await testPayment();
    const q = (await post(`/checkout/${a.id}/fiat/quotes`)).json();
    assert.equal((await post(`/checkout/${b.id}/fiat/orders`, { quote_ref: q.ref })).statusCode, 400);
    assert.equal((await post(`/checkout/${a.id}/fiat/orders`, { quote_ref: q.ref })).statusCode, 410);
  });

  it('is off for live payments until an API key is configured', () => {
    const base = { NODE_ENV: 'test', APP_ENCRYPTION_KEY: '0'.repeat(64) };
    assert.equal(createProviderRegistry(loadConfig(base)).fiatFor('LIVE'), null);
    assert.equal(createProviderRegistry(loadConfig({ ...base, GUARDARIAN_API_KEY: 'k' })).fiatFor('LIVE')?.id, 'guardarian');
  });
});

describe('guardarian provider', () => {
  const order = {
    fiatCurrency: 'USD',
    fiatAmount: '51.51',
    to: { coin: 'USDC', network: 'base' },
    settleAddress: WALLET,
    settleMemo: null,
    settleAmount: '50',
    returnUrl: 'https://pay.test/p/pay_1',
    externalId: 'swp_1',
    userIp: '203.0.113.9',
  };
  const token = JSON.stringify({ address: WALLET, coin: 'USDC' });
  const locked = { id: 42, status: 'waiting_for_deposit', customer_payout_address_changeable: false, payout: { address: WALLET }, redirect_url: 'https://guardarian.test/checkout?tid=42' };

  function provider(body: unknown, status = 200) {
    const calls: { url: string; init: RequestInit }[] = [];
    const p = createGuardarianProvider({
      apiKey: 'key',
      baseUrl: 'https://guardarian.test',
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch,
    });
    return { p, calls };
  }

  it('asks for a reverse estimate on the mapped network', async () => {
    const { p, calls } = provider({ value: '51' });
    const fiat = await p.estimate({ fiatCurrency: 'USD', to: order.to, settleAmount: '50', approxFiat: '50', userIp: order.userIp });
    assert.equal(fiat, '51');
    const url = new URL(calls[0]!.url);
    assert.equal(url.searchParams.get('type'), 'reverse');
    assert.equal(url.searchParams.get('to_network'), 'BASE');
    assert.equal(url.searchParams.get('to_amount'), '50');
    assert.equal(new Headers(calls[0]!.init.headers).get('x-forwarded-for'), order.userIp);
  });

  it('creates an order that pays the merchant wallet and skips the address step', async () => {
    const { p, calls } = provider(locked);
    const created = await p.createOrder(order);
    assert.equal(created.providerOrderId, '42');
    assert.equal(created.checkoutUrl, locked.redirect_url);
    const sent = JSON.parse(String(calls[0]!.init.body));
    assert.equal(sent.payout_info.payout_address, WALLET);
    assert.equal(sent.payout_info.skip_choose_payout_address, true);
    assert.equal(sent.to_network, 'BASE');
  });

  for (const [name, tx] of [
    ['the customer can change the payout address', { ...locked, customer_payout_address_changeable: true }],
    ['the provider does not say the address is locked', { ...locked, customer_payout_address_changeable: undefined }],
    ['the payout address differs', { ...locked, payout: { address: '0x6666666666666666666666666666666666666666' } }],
    ['no payout address came back', { ...locked, payout: null }],
  ] as const) {
    it(`refuses an order when ${name}`, async () => {
      const { p } = provider(tx);
      await assert.rejects(p.createOrder(order), (e: unknown) => e instanceof ProviderError && e.kind === 'rejected');
    });
  }

  it('maps a finished transaction to settled with the delivered amount and hash', async () => {
    const { p } = provider({ id: 42, status: 'finished', to_currency: 'USDC', to_amount: 49.8, output_hash: '0xabc', payout: { address: WALLET.toUpperCase().replace('0X', '0x') } });
    const s = await p.getSwap({ providerOrderId: '42', providerToken: token });
    assert.equal(s.status, 'SETTLED');
    assert.equal(s.settledAmount, '49.8');
    assert.equal(s.settleTxHash, '0xabc');
  });

  for (const [name, tx] of [
    ['to another wallet', { payout: { address: '0x6666666666666666666666666666666666666666' }, to_currency: 'USDC', to_amount: 50 }],
    ['in another coin', { payout: { address: WALLET }, to_currency: 'BTC', to_amount: 50 }],
    ['with no payout address', { to_currency: 'USDC', to_amount: 50 }],
  ] as const) {
    it(`does not settle a transaction delivered ${name}`, async () => {
      const { p } = provider({ id: 42, status: 'finished', ...tx });
      const s = await p.getSwap({ providerOrderId: '42', providerToken: token });
      assert.equal(s.status, 'ON_HOLD');
      assert.equal(s.settledAmount, null);
    });
  }

  it('does not settle without knowing the delivered amount', async () => {
    const { p } = provider({ id: 42, status: 'finished', to_currency: 'USDC', payout: { address: WALLET } });
    assert.equal((await p.getSwap({ providerOrderId: '42', providerToken: token })).status, 'EXCHANGING');
  });

  it('maps in-flight and closed statuses', async () => {
    const cases: [string, string][] = [
      ['new', 'AWAITING_DEPOSIT'],
      ['waiting_for_customer', 'AWAITING_DEPOSIT'],
      ['exchanging', 'EXCHANGING'],
      ['sending', 'EXCHANGING'],
      ['on_hold', 'ON_HOLD'],
      ['failed', 'FAILED'],
      ['expired', 'EXPIRED'],
      ['cancelled', 'EXPIRED'],
      ['refunded', 'REFUNDED'],
    ];
    for (const [status, want] of cases) {
      const { p } = provider({ id: 42, status });
      assert.equal((await p.getSwap({ providerOrderId: '42', providerToken: token })).status, want, status);
    }
  });

  it('only offers coins in its catalog on networks we can map', async () => {
    const { p } = provider([{ ticker: 'USDC', networks: [{ network: 'BASE' }] }]);
    assert.equal(await p.supports({ coin: 'USDC', network: 'base' }), true);
    assert.equal(await p.supports({ coin: 'USDC', network: 'tron' }), false);
    assert.equal(await p.supports({ coin: 'XMR', network: 'monero' }), false);
  });
});
