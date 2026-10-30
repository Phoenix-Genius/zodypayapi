import { and, asc, desc, eq, inArray, isNotNull, lte } from 'drizzle-orm';
import type { Ctx } from '../context.js';
import { exchanges, type Exchange, type Mode, type SwapStatus } from '../db/schema.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { Decimal, fmt } from '../lib/money.js';
import { explorerTxUrl } from '../providers/networks.js';
import { ProviderError, type AssetRef, type Quote, type SwapState } from '../providers/types.js';
import { TERMINAL_SWAP } from './payments.js';
import { activeProviders, getCatalog, recordProviderFailure, recordProviderSuccess, withTimeout } from './providers.js';

/**
 * Public no-login exchange: compares fixed-rate quotes from every provider for an exact amount
 * sent, recommends one by payout and speed, and tracks the order. The customer's coins go to the
 * provider and the payout goes straight to the address they entered; ZodyPay never holds funds.
 */

const QUOTE_TIMEOUT_MS = 8000;
/** A faster provider is recommended over the best rate when it pays at most this much less. */
const SPEED_TRADE_BPS = 50;
/** Settled orders needed before a provider's measured speed replaces its own estimate. */
const MIN_SPEED_SAMPLES = 3;
/** Stop polling an order nobody paid this long after its quote expired. */
const ABANDON_AFTER_MS = 24 * 3600_000;

/** Live providers when any are configured, otherwise the simulated test ones. */
export function exchangeMode(ctx: Ctx): Mode {
  return ctx.providers.forMode('LIVE').length ? 'LIVE' : 'TEST';
}

export async function exchangeAssets(ctx: Ctx) {
  const mode = exchangeMode(ctx);
  const active = new Set((await activeProviders(ctx, mode)).map((p) => p.id));
  const catalog = await getCatalog(ctx, mode);
  return {
    livemode: mode === 'LIVE',
    assets: catalog
      .map((a) => ({
        coin: a.coin,
        network: a.network,
        name: a.name,
        network_name: a.networkName,
        has_memo: a.hasMemo,
        can_send: a.deposit.some((id) => active.has(id)),
        can_receive: a.settle.some((id) => active.has(id)),
      }))
      .filter((a) => a.can_send || a.can_receive),
  };
}

interface Speed {
  minutes: number;
  samples: number;
}

/** Median minutes from deposit seen to payout, per provider, over its last 50 settled exchanges. */
export async function providerSpeeds(ctx: Ctx, mode: Mode): Promise<Record<string, Speed>> {
  const key = `exchange:speeds:${mode}`;
  const cached = await ctx.kv.get(key);
  if (cached) return JSON.parse(cached) as Record<string, Speed>;
  const out: Record<string, Speed> = {};
  for (const p of ctx.providers.forMode(mode)) {
    const rows = await ctx.db
      .select({ depositedAt: exchanges.depositedAt, settledAt: exchanges.settledAt })
      .from(exchanges)
      .where(and(eq(exchanges.provider, p.id), eq(exchanges.mode, mode), isNotNull(exchanges.settledAt), isNotNull(exchanges.depositedAt)))
      .orderBy(desc(exchanges.settledAt))
      .limit(50);
    const mins = rows.map((r) => (r.settledAt!.getTime() - r.depositedAt!.getTime()) / 60_000).sort((a, b) => a - b);
    if (mins.length < MIN_SPEED_SAMPLES) continue;
    const mid = Math.floor(mins.length / 2);
    const median = mins.length % 2 ? mins[mid]! : (mins[mid - 1]! + mins[mid]!) / 2;
    out[p.id] = { minutes: Math.max(1, Math.round(median)), samples: mins.length };
  }
  await ctx.kv.set(key, JSON.stringify(out), 600);
  return out;
}

interface StoredQuote {
  mode: Mode;
  quote: Quote;
}

export async function exchangeQuotes(ctx: Ctx, req: { from: AssetRef; to: AssetRef; amount: string; float: boolean; userIp: string }) {
  if (req.from.coin === req.to.coin && req.from.network === req.to.network) throw badRequest('Pick two different coins');
  const mode = exchangeMode(ctx);
  const catalog = await getCatalog(ctx, mode);
  const fromEntry = catalog.find((a) => a.coin === req.from.coin && a.network === req.from.network);
  const toEntry = catalog.find((a) => a.coin === req.to.coin && a.network === req.to.network);
  const providers = (await activeProviders(ctx, mode)).filter(
    (p) => fromEntry?.deposit.includes(p.id) && toEntry?.settle.includes(p.id) && (!req.float || p.supportsFloat),
  );

  const quotes: Quote[] = [];
  const skipped: { provider: string; provider_name: string; reason: string; min: string | null; max: string | null }[] = [];
  await Promise.all(
    providers.map(async (p) => {
      try {
        const q = await withTimeout(
          p.quote({ from: req.from, to: req.to, depositAmount: req.amount, float: req.float, userIp: req.userIp }),
          QUOTE_TIMEOUT_MS,
          p.id,
        );
        await recordProviderSuccess(p.id);
        if (new Decimal(q.settleAmount).gt(0)) quotes.push(q);
      } catch (err) {
        const pe = err instanceof ProviderError ? err : new ProviderError(p.id, 'unavailable', String(err));
        // Limits and unsupported pairs are worth showing; outages are not the customer's business.
        if (pe.kind !== 'unavailable') {
          skipped.push({ provider: p.id, provider_name: p.name, reason: stripPrefix(pe.message, p.id), min: pe.limits?.min ?? null, max: pe.limits?.max ?? null });
        }
        await recordProviderFailure(ctx, p.id, pe);
      }
    }),
  );

  const speeds = await providerSpeeds(ctx, mode);
  const ranked = quotes
    .map((q) => {
      const measured = speeds[q.provider];
      return {
        quote: q,
        eta: measured?.minutes ?? q.etaMinutes ?? null,
        etaSource: measured ? ('measured' as const) : q.etaMinutes ? ('provider' as const) : null,
      };
    })
    .sort((a, b) => new Decimal(b.quote.settleAmount).cmp(a.quote.settleAmount) || (a.eta ?? 1e9) - (b.eta ?? 1e9));

  const best = ranked[0];
  const timed = ranked.filter((r) => r.eta != null);
  const fastest = timed.length ? timed.reduce((a, b) => (b.eta! < a.eta! ? b : a)) : undefined;
  // Prefer a faster provider when it costs next to nothing, otherwise the best payout. An unknown
  // speed is never treated as slow, so it can't lose the recommendation to a known-slow one.
  const floor = best ? new Decimal(best.quote.settleAmount).mul(1 - SPEED_TRADE_BPS / 10_000) : null;
  const recommended =
    fastest && best && fastest !== best && new Decimal(fastest.quote.settleAmount).gte(floor!) && best.eta != null && fastest.eta! < best.eta
      ? fastest
      : best;

  const out = [];
  for (const r of ranked) {
    const q = r.quote;
    const ref = newId('xq', 24);
    const ttl = Math.max(30, (new Date(q.expiresAt).getTime() - Date.now()) / 1000);
    await ctx.kv.set(`xquote:${ref}`, JSON.stringify({ mode, quote: q } satisfies StoredQuote), ttl);
    out.push({
      ref,
      provider: q.provider,
      provider_name: ctx.providers.get(q.provider)?.name ?? q.provider,
      deposit_amount: fmt(q.depositAmount),
      settle_amount: fmt(q.settleAmount),
      rate: fmt(q.rate),
      float: !!q.float,
      eta_minutes: r.eta,
      /** "measured": median of recent ZodyPay exchanges; "provider": the provider's own estimate. */
      eta_source: r.etaSource,
      best_rate: r === best,
      fastest: r === fastest,
      recommended: r === recommended,
      expires_at: q.expiresAt,
    });
  }
  // Services that didn't quote, with their limits, so a near-miss on a minimum is visible.
  return { livemode: mode === 'LIVE', float: req.float, quotes: out, compared: providers.length, skipped };
}

export async function createExchange(
  ctx: Ctx,
  input: { quoteRef: string; settleAddress: string; settleMemo: string | null; refundAddress: string | null; userIp: string },
) {
  const raw = await ctx.kv.take(`xquote:${input.quoteRef}`);
  if (!raw) throw new AppError(410, 'quote_expired', 'Quote expired, please refresh');
  const { mode, quote } = JSON.parse(raw) as StoredQuote;
  if (new Date(quote.expiresAt).getTime() < Date.now() + 15_000) throw new AppError(410, 'quote_expired', 'Quote expired, please refresh');
  const provider = ctx.providers.get(quote.provider);
  if (!provider) throw badRequest('Unknown provider');

  const id = newId('exc', 24);
  let order;
  try {
    order = await provider.createSwap({
      quote,
      settleAddress: input.settleAddress,
      settleMemo: input.settleMemo,
      refundAddress: input.refundAddress,
      userIp: input.userIp,
      externalId: id,
    });
  } catch (err) {
    await recordProviderFailure(ctx, provider.id, err);
    // A rejection is usually a bad address or amount the customer can fix.
    if (err instanceof ProviderError && err.kind === 'rejected') throw badRequest(stripPrefix(err.message, provider.id));
    throw new AppError(502, 'provider_error', err instanceof ProviderError ? err.message : 'Exchange provider error');
  }

  const [row] = await ctx.db
    .insert(exchanges)
    .values({
      id,
      mode,
      provider: provider.id,
      providerOrderId: order.providerOrderId,
      providerToken: order.providerToken,
      fromCoin: quote.from.coin,
      fromNetwork: quote.from.network,
      toCoin: quote.to.coin,
      toNetwork: quote.to.network,
      depositAddress: order.depositAddress,
      depositMemo: order.depositMemo,
      depositAmount: order.depositAmount,
      settleAmount: order.settleAmount,
      rate: quote.rate,
      float: !!quote.float,
      settleAddress: input.settleAddress,
      settleMemo: input.settleMemo,
      refundAddress: input.refundAddress,
      expiresAt: new Date(order.expiresAt),
      providerStatus: order.providerStatus,
      raw: order.raw as object,
      nextPollAt: new Date(Date.now() + 10_000),
    })
    .returning();
  return publicExchange(ctx, row!);
}

export async function getExchange(ctx: Ctx, id: string) {
  const [row] = await ctx.db.select().from(exchanges).where(eq(exchanges.id, id));
  if (!row) throw notFound('Exchange');
  return publicExchange(ctx, row);
}

export function publicExchange(ctx: Ctx, e: Exchange) {
  const provider = ctx.providers.get(e.provider);
  return {
    id: e.id,
    livemode: e.mode === 'LIVE',
    status: e.status.toLowerCase(),
    provider: e.provider,
    provider_name: provider?.name ?? e.provider,
    from_coin: e.fromCoin,
    from_network: e.fromNetwork,
    to_coin: e.toCoin,
    to_network: e.toNetwork,
    deposit_address: e.depositAddress,
    deposit_memo: e.depositMemo,
    deposit_amount: fmt(e.depositAmount),
    settle_amount: fmt(e.settleAmount),
    settled_amount: e.settledAmount ? fmt(e.settledAmount) : null,
    rate: fmt(e.rate),
    /** Float: settle_amount is an estimate until settled_amount is known. */
    float: e.float,
    settle_address: e.settleAddress,
    settle_memo: e.settleMemo,
    refund_address: e.refundAddress,
    expires_at: e.expiresAt.toISOString(),
    deposit_tx_url: explorerTxUrl(e.fromNetwork, e.depositTxHash),
    settle_tx_url: explorerTxUrl(e.toNetwork, e.settleTxHash),
    tracking_url: provider?.trackingUrl(e.providerOrderId) ?? null,
    created_at: e.createdAt.toISOString(),
  };
}

/** Provider errors read "<id>: <id>: message"; keep just the message. */
function stripPrefix(message: string, providerId: string): string {
  return message.replace(new RegExp(`^(${providerId}: )+`), '');
}

function pollDelayMs(status: SwapStatus): number {
  return status === 'AWAITING_DEPOSIT' ? 20_000 : status === 'ON_HOLD' ? 120_000 : 15_000;
}

export async function applyExchangeState(ctx: Ctx, e: Exchange, state: SwapState) {
  const now = new Date();
  const terminal = TERMINAL_SWAP.includes(state.status);
  const abandoned = state.status === 'AWAITING_DEPOSIT' && now.getTime() > e.expiresAt.getTime() + ABANDON_AFTER_MS;
  await ctx.db
    .update(exchanges)
    .set({
      status: abandoned ? 'EXPIRED' : state.status,
      providerStatus: state.providerStatus,
      depositTxHash: state.depositTxHash ?? e.depositTxHash,
      settleTxHash: state.settleTxHash ?? e.settleTxHash,
      settledAmount: state.settledAmount ?? e.settledAmount,
      raw: state.raw as object,
      depositedAt: e.depositedAt ?? (state.status !== 'AWAITING_DEPOSIT' && state.status !== 'EXPIRED' ? now : null),
      settledAt: e.settledAt ?? (state.status === 'SETTLED' ? now : null),
      nextPollAt: terminal || abandoned ? null : new Date(now.getTime() + pollDelayMs(state.status)),
      updatedAt: now,
    })
    .where(eq(exchanges.id, e.id));
}

/** Claims due orders with a 2-minute lease (one atomic UPDATE), then polls their providers. */
export async function pollDueExchanges(ctx: Ctx, limit = 50): Promise<number> {
  const now = new Date();
  const due = ctx.db
    .select({ id: exchanges.id })
    .from(exchanges)
    .where(and(isNotNull(exchanges.nextPollAt), lte(exchanges.nextPollAt, now)))
    .orderBy(asc(exchanges.nextPollAt))
    .limit(limit);
  const claimed = await ctx.db
    .update(exchanges)
    .set({ nextPollAt: new Date(now.getTime() + 120_000) })
    .where(inArray(exchanges.id, due))
    .returning();
  await Promise.all(
    claimed.map(async (e) => {
      const provider = ctx.providers.get(e.provider);
      if (!provider) return ctx.log.error({ exchange: e.id, provider: e.provider }, 'exchange references unknown provider');
      try {
        await applyExchangeState(ctx, e, await provider.getSwap({ providerOrderId: e.providerOrderId, providerToken: e.providerToken }));
      } catch (err) {
        ctx.log.warn({ exchange: e.id, err: String(err) }, 'exchange poll failed');
      }
    }),
  );
  return claimed.length;
}
