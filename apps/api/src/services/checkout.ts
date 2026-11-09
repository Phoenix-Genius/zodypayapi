import { eq } from 'drizzle-orm';
import type { Ctx } from '../context.js';
import { apps, payments, swaps, type Payment } from '../db/schema.js';
import { AppError, badRequest, conflict, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { fmt } from '../lib/money.js';
import { ProviderError, type AssetRef, type Quote } from '../providers/types.js';
import { createDirectOrder, directQuote, directReceivers } from './direct.js';
import { activeProviders, getCatalog, getRankedQuotes, getSendQuotes, recordProviderFailure } from './providers.js';
import { computeSettleAmount } from './pricing.js';
import { latestSwapFor, publicSwap } from './payments.js';

export async function loadPayment(ctx: Ctx, id: string): Promise<Payment> {
  const [p] = await ctx.db.select().from(payments).where(eq(payments.id, id));
  if (!p) throw notFound('Payment');
  return p;
}

/** Deposit assets a customer can pay with for this payment (at least one live route). */
export async function depositOptions(ctx: Ctx, p: Payment) {
  const catalog = await getCatalog(ctx, p.mode);
  const active = new Set((await activeProviders(ctx, p.mode)).map((x) => x.id));
  const settle = catalog.find((a) => a.coin === p.settleCoin && a.network === p.settleNetwork);
  const settleProviders = new Set((settle?.settle ?? []).filter((id) => active.has(id)));
  // Coins that match a registered wallet are paid straight to it, listed first, no exchange.
  const direct = await directReceivers(ctx, p);
  const isDirect = (a: AssetRef) => direct.some((d) => d.coin === a.coin && d.network === a.network);
  const name = (coin: string, network: string) => catalog.find((a) => a.coin === coin && a.network === network);
  const directOpts = direct
    .filter((d, i) => direct.findIndex((x) => x.coin === d.coin && x.network === d.network) === i)
    .map((d) => ({
      coin: d.coin,
      network: d.network,
      name: name(d.coin, d.network)?.name ?? d.coin,
      network_name: name(d.coin, d.network)?.networkName ?? d.network,
      has_memo: !!d.memo,
      direct: true,
    }));
  const swapOpts = catalog
    .filter((a) => !isDirect(a) && !(a.coin === p.settleCoin && a.network === p.settleNetwork))
    .filter((a) => a.deposit.some((id) => settleProviders.has(id)))
    .map((a) => ({ coin: a.coin, network: a.network, name: a.name, network_name: a.networkName, has_memo: a.hasMemo, direct: false }));
  return [...directOpts, ...swapOpts];
}

export async function checkoutView(ctx: Ctx, id: string) {
  const p = await loadPayment(ctx, id);
  const [app] = await ctx.db.select({ name: apps.name }).from(apps).where(eq(apps.id, p.appId));
  const swap = await latestSwapFor(ctx.db, p.id);
  return {
    id: p.id,
    livemode: p.mode === 'LIVE',
    status: p.status.toLowerCase(),
    merchant_name: app?.name ?? 'Merchant',
    order_id: p.orderId,
    description: p.description,
    amount: fmt(p.amount),
    currency: p.currency,
    amount_flexible: p.amountFlexible,
    settlement: { coin: p.settleCoin, network: p.settleNetwork, expected_amount: fmt(p.settleExpected) },
    expires_at: p.expiresAt.toISOString(),
    success_url: p.successUrl,
    cancel_url: p.cancelUrl,
    swap: swap ? publicSwap(ctx, swap) : null,
  };
}

export function assertPayable(p: Payment) {
  if (p.status !== 'PENDING') throw conflict(`Payment is ${p.status.toLowerCase()}`);
  if (p.expiresAt.getTime() <= Date.now()) throw conflict('Payment has expired');
}

interface StoredQuote {
  paymentId: string;
  quote: Quote;
}

/**
 * What a flexible payment suggests sending in `from`: the payment's price in that coin. A coin with no price
 * falls back to what the best exact-amount quote asks for.
 */
async function suggestedSend(ctx: Ctx, p: Payment, from: AssetRef, userIp: string): Promise<string | null> {
  try {
    return await computeSettleAmount(ctx, { amount: p.amount, currency: p.currency, settleCoin: from.coin, mode: p.mode });
  } catch {
    const { quotes } = await getRankedQuotes(ctx, {
      mode: p.mode,
      from,
      to: { coin: p.settleCoin, network: p.settleNetwork },
      settleAmount: fmt(p.settleExpected),
      userIp,
    });
    return quotes[0] ? fmt(quotes[0].depositAmount) : null;
  }
}

/**
 * Quotes for paying with `from`. A normal payment: the exact amount the merchant must receive, fixed rates.
 * A flexible payment: `sendAmount` (or the suggested amount) sent, fixed and float rates, most received first.
 */
export async function quoteForCheckout(ctx: Ctx, id: string, from: AssetRef, userIp: string, sendAmount?: string) {
  const p = await loadPayment(ctx, id);
  assertPayable(p);
  const receiver = (await directReceivers(ctx, p)).find((r) => r.coin === from.coin && r.network === from.network);
  const send = p.amountFlexible ? (sendAmount ?? (receiver ? undefined : await suggestedSend(ctx, p, from, userIp))) : undefined;
  const { quotes, failures } = receiver
    ? { quotes: [await directQuote(ctx, p, receiver, p.amountFlexible ? sendAmount : undefined)], failures: [] as unknown[] }
    : p.amountFlexible
      ? send
        ? await getSendQuotes(ctx, { mode: p.mode, from, to: { coin: p.settleCoin, network: p.settleNetwork }, depositAmount: send, userIp })
        : { quotes: [] as Quote[], failures: [] as unknown[] }
      : await getRankedQuotes(ctx, {
          mode: p.mode,
          from,
          to: { coin: p.settleCoin, network: p.settleNetwork },
          settleAmount: fmt(p.settleExpected),
          userIp,
        });
  const out = [];
  for (const q of quotes) {
    const ref = newId('qt', 24);
    const ttl = Math.max(30, (new Date(q.expiresAt).getTime() - Date.now()) / 1000);
    await ctx.kv.set(`quote:${ref}`, JSON.stringify({ paymentId: p.id, quote: q } satisfies StoredQuote), ttl);
    out.push({
      ref,
      provider: q.provider,
      provider_name: q.provider === 'direct' ? 'Direct transfer' : (ctx.providers.get(q.provider)?.name ?? q.provider),
      direct: q.provider === 'direct',
      deposit_coin: q.from.coin,
      deposit_network: q.from.network,
      deposit_amount: fmt(q.depositAmount),
      settle_amount: fmt(q.settleAmount),
      rate: fmt(q.rate),
      /** Float rate: settle_amount is an estimate, set when the deposit is exchanged. */
      float: q.context.zpFloat === '1',
      /** The provider refunds there if the price moves too far, so the customer must give one. */
      refund_required: q.provider === 'chainflip',
      expires_at: q.expiresAt,
    });
  }
  if (failures.length) ctx.log.info({ payment: p.id, failures }, 'some providers returned no quote');
  const limits = (failures as { message?: string }[]).filter((f) => /min|max|limit/i.test(f.message ?? '')).map((f) => f.message);
  return {
    quotes: out,
    compared: quotes.length + failures.length,
    send_amount: p.amountFlexible ? (out[0]?.deposit_amount ?? send ?? null) : null,
    ...(p.amountFlexible && !out.length && limits.length ? { note: limits[0] } : {}),
  };
}

export async function startSwap(ctx: Ctx, id: string, quoteRef: string, refundAddress: string | null, userIp: string) {
  const p = await loadPayment(ctx, id);
  assertPayable(p);
  const raw = await ctx.kv.take(`quote:${quoteRef}`);
  if (!raw) throw new AppError(410, 'quote_expired', 'Quote expired, please refresh');
  const { paymentId, quote } = JSON.parse(raw) as StoredQuote;
  if (paymentId !== p.id) throw badRequest('Quote does not belong to this payment');
  if (new Date(quote.expiresAt).getTime() < Date.now() + 15_000) {
    throw new AppError(410, 'quote_expired', 'Quote expired, please refresh');
  }
  const swapId = newId('swp', 20);
  const provider = quote.provider === 'direct' ? null : ctx.providers.get(quote.provider);
  if (!provider && quote.provider !== 'direct') throw badRequest('Unknown provider');
  let order;
  if (!provider) {
    order = { ...(await createDirectOrder(ctx, p, quote)), providerOrderId: swapId };
  } else try {
    order = await provider.createSwap({
      quote,
      settleAddress: p.settleAddress,
      settleMemo: p.settleMemo,
      refundAddress,
      userIp,
      externalId: swapId,
    });
  } catch (err) {
    await recordProviderFailure(ctx, provider.id, err);
    const msg = err instanceof ProviderError ? err.message : 'Exchange provider error';
    throw new AppError(502, 'provider_error', msg);
  }

  const [swap] = await ctx.db
    .insert(swaps)
    .values({
      id: swapId,
      paymentId: p.id,
      provider: provider?.id ?? 'direct',
      providerOrderId: order.providerOrderId,
      providerToken: order.providerToken,
      depositCoin: quote.from.coin,
      depositNetwork: quote.from.network,
      depositAddress: order.depositAddress,
      depositMemo: order.depositMemo,
      depositAmount: order.depositAmount,
      settleAmount: order.settleAmount,
      rate: quote.rate,
      refundAddress,
      quoteExpiresAt: new Date(order.expiresAt),
      providerStatus: order.providerStatus,
      raw: order.raw as object,
      nextPollAt: provider ? new Date(Date.now() + 10_000) : null,
    })
    .returning();
  return publicSwap(ctx, swap!);
}
