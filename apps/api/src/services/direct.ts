import { and, eq, inArray } from 'drizzle-orm';
import type { Ctx } from '../context.js';
import { payments, swaps, type Mode, type Payment, type Swap } from '../db/schema.js';
import { directAsset, type DirectAsset } from '../direct/assets.js';
import { evmBlockNumber, evmConfirmations, fetchIncoming, type Incoming } from '../direct/watchers.js';
import { conflict } from '../lib/errors.js';
import { Decimal, fmt } from '../lib/money.js';
import type { Quote } from '../providers/types.js';
import { applySwapState } from './payments.js';
import { computeSettleAmount } from './pricing.js';
import { listPlatformWallets } from './settlement.js';

/**
 * Direct payments: when the customer's coin matches a registered wallet (the merchant's own payout
 * address, or a platform wallet for custodial merchants), they send it straight there and ZodyPay
 * watches the chain. Many payments share one address, so each gets a slightly unique amount.
 * Direct swaps reuse the swaps table (provider "direct") so status, webhooks and balances just work.
 */

export const DIRECT = 'direct';
const WINDOW_MS = 30 * 60_000;
/** Late deposits are still matched for this long after the window. */
const GRACE_MS = 24 * 3600_000;
const ACTIVE: Swap['status'][] = ['AWAITING_DEPOSIT', 'CONFIRMING'];

export interface Receiver {
  coin: string;
  network: string;
  address: string;
  memo: string | null;
  asset: DirectAsset;
}

const STABLES = ['USDT', 'USDC', 'DAI'];

export function assetFor(ctx: Ctx, mode: Mode, coin: string, network: string): DirectAsset | null {
  const a = directAsset(coin, network, { etherscan: !!ctx.config.ETHERSCAN_API_KEY, blockchair: !!ctx.config.BLOCKCHAIR_API_KEY });
  if (a || mode === 'LIVE') return a;
  // Test mode simulates the chain, so every registered wallet can be paid directly.
  const precision = STABLES.includes(coin) ? 6 : 8;
  return { coin, network, kind: 'utxo', decimals: precision, precision, confirmations: 0 };
}

/** Wallets this payment can be paid into without an exchange. */
export async function directReceivers(ctx: Ctx, p: Payment): Promise<Receiver[]> {
  if (!ctx.config.DIRECT_PAYMENTS) return [];
  const candidates = p.custodial
    ? (await listPlatformWallets(ctx.db)).map((w) => ({ coin: w.coin, network: w.network, address: w.address, memo: w.memo }))
    : [{ coin: p.settleCoin, network: p.settleNetwork, address: p.settleAddress, memo: p.settleMemo }];
  return candidates.flatMap((c) => {
    const asset = assetFor(ctx, p.mode, c.coin, c.network);
    return asset ? [{ ...c, asset }] : [];
  });
}

async function reservedAmounts(ctx: Ctx, r: Receiver): Promise<Set<string>> {
  const rows = await ctx.db
    .select({ amount: swaps.depositAmount })
    .from(swaps)
    .where(
      and(
        eq(swaps.provider, DIRECT),
        eq(swaps.depositNetwork, r.network),
        eq(swaps.depositCoin, r.coin),
        eq(swaps.depositAddress, r.address),
        inArray(swaps.status, ACTIVE),
      ),
    );
  return new Set(rows.map((x) => fmt(x.amount)));
}

/**
 * `base` plus a small random offset in the asset's last digits, unused by any open direct payment
 * to the same address. The offset is at most ~0.5% (and at least 99 steps of choice).
 */
async function uniqueAmount(ctx: Ctx, r: Receiver, base: string): Promise<string> {
  const unit = new Decimal(10).pow(-r.asset.precision);
  const rounded = new Decimal(base).toDecimalPlaces(r.asset.precision, Decimal.ROUND_UP);
  const max = Math.min(9999, Math.max(99, Math.floor(rounded.div(unit).mul(0.005).toNumber())));
  const taken = await reservedAmounts(ctx, r);
  for (let i = 0; i < 50; i++) {
    const k = 1 + Math.floor(Math.random() * max);
    const amount = fmt(rounded.add(unit.mul(k)));
    if (!taken.has(amount)) return amount;
  }
  throw conflict('Too many open payments to this wallet right now, please try again in a minute');
}

/** `sendAmount`: a flexible payment's amount the customer chose to send (else the payment's price). */
export async function directQuote(ctx: Ctx, p: Payment, r: Receiver, sendAmount?: string): Promise<Quote> {
  const base = sendAmount ?? (await computeSettleAmount(ctx, { amount: p.amount, currency: p.currency, settleCoin: r.coin, mode: p.mode }));
  const amount = await uniqueAmount(ctx, r, base);
  return {
    provider: DIRECT,
    from: { coin: r.coin, network: r.network },
    to: { coin: r.coin, network: r.network },
    depositAmount: amount,
    settleAmount: amount,
    rate: '1',
    expiresAt: new Date(Date.now() + WINDOW_MS).toISOString(),
    context: { address: r.address, memo: r.memo, base },
  };
}

/** Builds the "order" for a direct swap, re-picking the amount if another payment took it meanwhile. */
export async function createDirectOrder(ctx: Ctx, p: Payment, quote: Quote) {
  const r = (await directReceivers(ctx, p)).find((x) => x.coin === quote.from.coin && x.network === quote.from.network && x.address === quote.context.address);
  if (!r) throw conflict('This wallet is no longer available, please pick the coin again');
  let amount = fmt(quote.depositAmount);
  if ((await reservedAmounts(ctx, r)).has(amount)) amount = await uniqueAmount(ctx, r, quote.context.base ?? amount);
  // EVM scans start at the current block, so they never look at history before this payment.
  let fromBlock: string | null = null;
  if (p.mode === 'LIVE' && r.asset.kind.startsWith('evm')) {
    fromBlock = String((await evmBlockNumber(ctx, r.network)) - 5);
  }
  return {
    providerOrderId: '', // set to the swap id by the caller
    providerToken: fromBlock,
    depositAddress: r.address,
    depositMemo: r.memo,
    depositAmount: amount,
    settleAmount: amount,
    expiresAt: new Date(Date.now() + WINDOW_MS).toISOString(),
    providerStatus: 'awaiting_transfer',
    raw: { direct: true, kind: r.asset.kind },
  };
}

// ---------------- watcher job ----------------

type SwapStateFn = typeof applySwapState;

const isSettled = (t: Incoming, a: DirectAsset) => t.final || (a.confirmations > 0 && t.confirmations >= a.confirmations);
const stateOf = (t: Incoming, a: DirectAsset, raw: object) => ({
  status: isSettled(t, a) ? ('SETTLED' as const) : ('CONFIRMING' as const),
  providerStatus: isSettled(t, a) ? 'confirmed' : `confirmations:${t.confirmations}/${a.confirmations}`,
  depositTxHash: t.txHash,
  settleTxHash: t.txHash, // same transaction: it went straight to the receiving wallet
  settledAmount: t.amount,
  raw,
});

/** Polls the chains for open direct payments and advances them. Runs every few seconds. */
export async function scanDirectDeposits(ctx: Ctx, applyState: SwapStateFn = applySwapState): Promise<number> {
  const rows = await ctx.db
    .select({ swap: swaps, mode: payments.mode })
    .from(swaps)
    .innerJoin(payments, eq(payments.id, swaps.paymentId))
    .where(and(eq(swaps.provider, DIRECT), inArray(swaps.status, ACTIVE)));
  const now = Date.now();
  const groups = new Map<string, { mode: Mode; list: Swap[] }>();
  for (const { swap, mode } of rows) {
    if (swap.status === 'AWAITING_DEPOSIT' && swap.quoteExpiresAt.getTime() + GRACE_MS < now) {
      await applyState(ctx, swap.id, { status: 'EXPIRED', providerStatus: 'expired', depositTxHash: null, settleTxHash: null, settledAmount: null, raw: { direct: true } });
      continue;
    }
    const key = `${mode}|${swap.depositNetwork}|${swap.depositCoin}|${swap.depositAddress}`;
    const g = groups.get(key) ?? { mode, list: [] };
    g.list.push(swap);
    groups.set(key, g);
  }

  let changed = 0;
  for (const [key, g] of groups) {
    try {
      changed += g.mode === 'TEST' ? await simulate(ctx, g.list, applyState) : await scanGroup(ctx, key, g.list, applyState);
    } catch (err) {
      ctx.log.warn({ group: key, err: String(err) }, 'direct deposit scan failed');
    }
  }
  return changed;
}

/** Test mode: like the mock providers, advance by elapsed time and "receive" the exact amount. */
async function simulate(ctx: Ctx, list: Swap[], apply: SwapStateFn) {
  let n = 0;
  const stage = ctx.config.MOCK_STAGE_SECONDS;
  for (const s of list) {
    const elapsed = (Date.now() - s.createdAt.getTime()) / 1000;
    const step = stage <= 0 ? 2 : Math.floor(elapsed / stage);
    if (step < 1) continue;
    const t = { txHash: `0xsim${s.id.slice(-12)}`, amount: fmt(s.depositAmount), confirmations: step, final: step >= 2, time: null };
    const asset = { ...assetFor(ctx, 'TEST', s.depositCoin, s.depositNetwork)!, confirmations: 2 };
    const next = stateOf(t, asset, { direct: true, simulated: true });
    if (next.status !== s.status) {
      await apply(ctx, s.id, next);
      n++;
    }
  }
  return n;
}

async function scanGroup(ctx: Ctx, key: string, list: Swap[], apply: SwapStateFn) {
  const first = list[0]!;
  const asset = assetFor(ctx, 'LIVE', first.depositCoin, first.depositNetwork);
  if (!asset) return 0;
  // Keyless explorer APIs are rate-limited; and once every payment here is past its window
  // (only late deposits are possible), checking every 5 minutes is plenty.
  const lateOnly = list.every((s) => s.status === 'AWAITING_DEPOSIT' && s.quoteExpiresAt.getTime() < Date.now());
  const minGap = lateOnly ? 300 : first.depositNetwork === 'dogecoin' && !ctx.config.BLOCKCHAIR_API_KEY ? 60 : 12;
  if (await ctx.kv.get(`direct:last:${key}`)) return 0;
  await ctx.kv.set(`direct:last:${key}`, '1', minGap);

  const blocks = list.map((s) => Number(s.providerToken)).filter((b) => Number.isFinite(b) && b > 0);
  const sinceMs = Math.min(...list.map((s) => s.createdAt.getTime())) - 5 * 60_000;
  const cursorRaw = await ctx.kv.get(`direct:cursor:${key}`);
  const { transfers, scanned } = await fetchIncoming(
    ctx,
    { asset, address: first.depositAddress, sinceMs, fromBlock: blocks.length ? Math.min(...blocks) : null },
    cursorRaw ? Number(cursorRaw) : null,
  );
  if (scanned != null) await ctx.kv.set(`direct:cursor:${key}`, String(scanned), 7 * 86400);

  // A transaction pays at most one payment, ever.
  const hashes = transfers.map((t) => t.txHash);
  const used = new Set(
    hashes.length
      ? (
          await ctx.db
            .select({ h: swaps.depositTxHash })
            .from(swaps)
            .where(and(eq(swaps.provider, DIRECT), eq(swaps.depositNetwork, first.depositNetwork), inArray(swaps.depositTxHash, hashes)))
        ).map((r) => r.h)
      : [],
  );

  let n = 0;
  for (const s of list) {
    if (s.status === 'AWAITING_DEPOSIT') {
      const t = transfers.find(
        (x) => !used.has(x.txHash) && new Decimal(x.amount).eq(s.depositAmount) && (x.time == null || x.time >= s.createdAt.getTime() - 5 * 60_000),
      );
      if (!t) continue;
      used.add(t.txHash);
      await apply(ctx, s.id, stateOf(t, asset, { direct: true, kind: asset.kind }));
      n++;
    } else if (s.depositTxHash) {
      // CONFIRMING: re-check that transaction. EVM scans are cursor-based, so ask the node directly.
      let t = transfers.find((x) => x.txHash === s.depositTxHash);
      if (!t && asset.kind.startsWith('evm')) {
        const conf = await evmConfirmations(ctx, s.depositNetwork, s.depositTxHash);
        if (conf == null) {
          ctx.log.warn({ swap: s.id, tx: s.depositTxHash }, 'direct deposit tx disappeared or failed (reorg?)');
          continue;
        }
        t = { txHash: s.depositTxHash, amount: fmt(s.settledAmount ?? s.depositAmount), confirmations: conf, final: false, time: null };
      }
      if (t && isSettled(t, asset)) {
        await apply(ctx, s.id, stateOf(t, asset, { direct: true, kind: asset.kind }));
        n++;
      }
    }
  }
  return n;
}
