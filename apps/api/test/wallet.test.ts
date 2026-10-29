import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { swaps } from '../src/db/schema.js';
import { pollDueSwaps } from '../src/services/payments.js';
import { cookieFrom, createTestEnv } from './helpers.js';

type Env = Awaited<ReturnType<typeof createTestEnv>>;

const PLATFORM_TRON = 'TPlatformWalletTronAddress000000001';
const PLATFORM_BASE = '0x2222222222222222222222222222222222222222';
const MERCHANT_BASE = '0x3333333333333333333333333333333333333333';
const APP_SOL = 'So1anaAppOverrideAddress11111111111111111';

describe('payout wallets, balances and withdrawals', () => {
  let env: Env;
  let admin: string;
  let merchant: string;
  let appId: string;

  const as = (cookie: string) => (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    env.app.inject({ method, url, payload: payload as object, headers: { cookie, 'x-zp-csrf': '1' } });

  async function register(email: string) {
    const res = await env.app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'correct horse battery' } });
    assert.equal(res.statusCode, 201, res.body);
    return cookieFrom(res);
  }

  async function testPayment(amount = '20') {
    const res = await as(merchant)('POST', `/dashboard/apps/${appId}/test-payments`, { amount, currency: 'USD' });
    return res;
  }

  async function pay(paymentId: string) {
    const quotes = await env.app.inject({ method: 'POST', url: `/checkout/${paymentId}/quotes`, payload: { coin: 'BTC', network: 'bitcoin' } });
    assert.equal(quotes.statusCode, 200, quotes.body);
    const swap = await env.app.inject({ method: 'POST', url: `/checkout/${paymentId}/swaps`, payload: { quote_ref: quotes.json().quotes[0].ref } });
    assert.equal(swap.statusCode, 201, swap.body);
    for (let i = 0; i < 6; i++) {
      await env.ctx.db.update(swaps).set({ nextPollAt: new Date(Date.now() - 1000) }).where(eq(swaps.paymentId, paymentId));
      await pollDueSwaps(env.ctx);
    }
  }

  const balances = async () => (await as(merchant)('GET', '/dashboard/balances?mode=test')).json().data;

  before(async () => {
    env = await createTestEnv();
    admin = await register('admin@example.com');
    merchant = await register('merchant@example.com');
    const created = await as(merchant)('POST', '/dashboard/apps', { name: 'Shop' });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().uses_account_settlement, true, 'apps inherit account settings by default');
    appId = created.json().id;
  });

  after(async () => env.close());

  it('refuses payments when neither the merchant nor the platform has a wallet', async () => {
    const res = await testPayment();
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, 'no_payout_wallet');
  });

  it('lets only admins manage platform wallets and keeps one default', async () => {
    assert.equal((await as(merchant)('GET', '/admin/wallets')).statusCode, 403);
    await as(admin)('POST', '/admin/wallets', { coin: 'usdt', network: 'tron', address: PLATFORM_TRON });
    const res = await as(admin)('POST', '/admin/wallets', { coin: 'USDC', network: 'base', address: PLATFORM_BASE });
    assert.equal(res.statusCode, 201, res.body);
    const wallets = res.json().data;
    assert.equal(wallets.filter((w: { default: boolean }) => w.default).length, 1);
    assert.equal(wallets.find((w: { default: boolean }) => w.default).coin, 'USDT', 'first wallet becomes the default');
    const dup = await as(admin)('POST', '/admin/wallets', { coin: 'USDC', network: 'base', address: PLATFORM_BASE });
    assert.equal(dup.statusCode, 400);

    // Bulk import (addresses derived from one phrase) upserts by coin+network.
    const bulk = await as(admin)('POST', '/admin/wallets/bulk', {
      wallets: [
        { coin: 'USDT', network: 'tron', address: PLATFORM_TRON },
        { coin: 'ETH', network: 'base', address: PLATFORM_BASE },
      ],
    });
    assert.equal(bulk.statusCode, 200, bulk.body);
    assert.equal(bulk.json().data.length, 3, 'existing USDT/tron is updated, not duplicated');
    assert.equal(bulk.json().data.find((w: { default: boolean }) => w.default).coin, 'USDT', 'default kept');

    const eth = bulk.json().data.find((w: { coin: string }) => w.coin === 'ETH');
    const made = await as(admin)('PATCH', `/admin/wallets/${eth.id}`, { default: true });
    assert.equal(made.statusCode, 200, made.body);
    assert.equal(made.json().data.find((w: { default: boolean }) => w.default).coin, 'ETH');
    // Importing from a phrase, then from a different phrase, replaces the old phrase's wallets.
    await as(admin)('POST', '/admin/wallets/bulk', {
      source: 'generated',
      phrase_hint: 'scale',
      wallets: [{ coin: 'BCH', network: 'bitcoincash', address: 'bitcoincash:qr5e8znr9ug59mxlkmtygha6whsl5h9tusklyvgd7n' }],
    });
    await as(admin)('POST', '/admin/wallets/bulk', {
      source: 'phrase',
      phrase_hint: 'abandon',
      wallets: [{ coin: 'BTC', network: 'bitcoin', address: 'bc1qoldphraseaddress000000000000' }, { coin: 'ETH', network: 'base', address: PLATFORM_BASE }],
    });
    const swapped = await as(admin)('POST', '/admin/wallets/bulk', {
      source: 'phrase',
      phrase_hint: 'zoo',
      wallets: [{ coin: 'ETH', network: 'base', address: PLATFORM_BASE }],
    });
    const after = swapped.json().data as { coin: string; phrase_hint: string | null; id: string }[];
    assert.ok(!after.some((w) => w.coin === 'BTC'), 'old phrase wallet removed');
    assert.equal(after.find((w) => w.coin === 'ETH')!.phrase_hint, 'zoo');
    assert.ok(after.some((w) => w.coin === 'USDC' && w.phrase_hint === null), 'hand-added wallets stay');
    assert.ok(after.some((w) => w.coin === 'BCH' && w.phrase_hint === 'scale'), 'separately generated wallets stay');

    // Encrypted backups: stored only with the right password, returned only after a password check.
    const cipher = { v: 1, salt: 'c2FsdA==', iv: 'aXY=', ct: 'Y3Q=', iter: 600000 };
    const wallet = { coin: 'ETH', network: 'base', address: PLATFORM_BASE };
    const wrong = await as(admin)('POST', '/admin/wallets/bulk', { source: 'phrase', phrase_hint: 'zoo', wallets: [wallet], secret: { kind: 'phrase', ciphertext: cipher }, password: 'nope' });
    assert.equal(wrong.statusCode, 403);
    const saved = await as(admin)('POST', '/admin/wallets/bulk', {
      source: 'phrase',
      phrase_hint: 'zoo',
      wallets: [wallet],
      secret: { kind: 'phrase', ciphertext: cipher },
      password: 'correct horse battery',
    });
    const secretId = saved.json().data.find((w: { coin: string }) => w.coin === 'ETH').secret_id;
    assert.ok(secretId);
    assert.equal((await as(admin)('POST', `/admin/wallet-secrets/${secretId}/reveal`, { password: 'nope' })).statusCode, 403);
    const revealed = await as(admin)('POST', `/admin/wallet-secrets/${secretId}/reveal`, { password: 'correct horse battery' });
    assert.deepEqual(revealed.json().ciphertext, cipher);
    assert.equal((await as(merchant)('POST', `/admin/wallet-secrets/${secretId}/reveal`, { password: 'correct horse battery' })).statusCode, 403);
    await as(admin)('PATCH', `/admin/wallets/${after.find((w) => w.coin === 'USDT')!.id}`, { default: true });
  });

  it('settles to the default platform wallet when the merchant configured nothing', async () => {
    const p = (await testPayment()).json();
    assert.equal(p.settlement.custodial, true);
    assert.equal(p.settlement.coin, 'USDT');
    assert.equal(p.settlement.address, PLATFORM_TRON);
  });

  it('uses the platform wallet for the merchant’s chosen token and credits the balance', async () => {
    const wallet = await as(merchant)('PUT', '/dashboard/wallet', { settle_coin: 'USDC', settle_network: 'base' });
    assert.equal(wallet.statusCode, 200, wallet.body);
    const p = (await testPayment('25')).json();
    assert.equal(p.settlement.custodial, true);
    assert.equal(p.settlement.address, PLATFORM_BASE);
    await pay(p.id);
    const after = (await as(merchant)('GET', `/dashboard/apps/${appId}/payments/${p.id}`)).json();
    assert.equal(after.payment.status, 'paid');
    assert.deepEqual(await balances(), [{ coin: 'USDC', network: 'base', available: '25', pending_withdrawal: '0' }]);
  });

  it('reserves funds on withdrawal and returns them on cancel or reject', async () => {
    const w = as(merchant);
    const base = { mode: 'test', coin: 'USDC', network: 'base', to_address: MERCHANT_BASE };
    assert.equal((await w('POST', '/dashboard/withdrawals', { ...base, amount: '26' })).statusCode, 400, 'cannot overdraw');

    const first = (await w('POST', '/dashboard/withdrawals', { ...base, amount: '10' })).json();
    assert.deepEqual(await balances(), [{ coin: 'USDC', network: 'base', available: '15', pending_withdrawal: '10' }]);
    assert.equal((await w('POST', `/dashboard/withdrawals/${first.id}/cancel`)).json().status, 'canceled');
    assert.equal((await balances())[0].available, '25');
    assert.equal((await w('POST', `/dashboard/withdrawals/${first.id}/cancel`)).statusCode, 409, 'cannot close twice');

    const second = (await w('POST', '/dashboard/withdrawals', { ...base, amount: '5', to_coin: 'USDT', to_network: 'tron', to_address: 'TMerchantTronAddress0000000000000001' })).json();
    assert.equal(second.to_coin, 'USDT');
    const rejected = await as(admin)('POST', `/admin/withdrawals/${second.id}/reject`, { note: 'Address on wrong network' });
    assert.equal(rejected.json().status, 'rejected');
    assert.equal((await balances())[0].available, '25');
  });

  it('completes a withdrawal from the admin queue', async () => {
    const w = (await as(merchant)('POST', '/dashboard/withdrawals', { mode: 'test', coin: 'USDC', network: 'base', amount: '20', to_address: MERCHANT_BASE })).json();
    const queue = (await as(admin)('GET', '/admin/withdrawals?status=requested')).json().data;
    assert.equal(queue.length, 1);
    assert.equal(queue[0].user_email, 'merchant@example.com');
    const done = await as(admin)('POST', `/admin/withdrawals/${w.id}/complete`, { tx_hash: '0xabcdef0123456789' });
    assert.equal(done.json().status, 'completed');
    assert.deepEqual(await balances(), [{ coin: 'USDC', network: 'base', available: '5', pending_withdrawal: '0' }]);
    const owed = (await as(admin)('GET', '/admin/liabilities')).json().data;
    assert.deepEqual(owed, [{ mode: 'test', coin: 'USDC', network: 'base', amount: '5' }]);
  });

  it('pays the merchant directly once they link a wallet, and app overrides win', async () => {
    await as(merchant)('PUT', '/dashboard/wallet', { settle_coin: 'USDC', settle_network: 'base', settle_address: MERCHANT_BASE });
    let p = (await testPayment()).json();
    assert.equal(p.settlement.custodial, false);
    assert.equal(p.settlement.address, MERCHANT_BASE);

    const patched = await as(merchant)('PATCH', `/dashboard/apps/${appId}`, { settle_coin: 'SOL', settle_network: 'solana', settle_address: APP_SOL });
    assert.equal(patched.json().settlement.address, APP_SOL);
    p = (await testPayment()).json();
    assert.equal(p.settlement.coin, 'SOL');
    assert.equal(p.settlement.address, APP_SOL);

    const reset = await as(merchant)('PATCH', `/dashboard/apps/${appId}`, { settle_coin: null });
    assert.equal(reset.json().uses_account_settlement, true);
    assert.equal(reset.json().settlement.address, MERCHANT_BASE);
  });
});
