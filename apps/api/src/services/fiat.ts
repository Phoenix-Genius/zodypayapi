import type { Ctx } from '../context.js';
import { swaps, type Payment } from '../db/schema.js';
import { AppError, badRequest } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { Decimal, fmt } from '../lib/money.js';
import { FIAT_NETWORK } from '../providers/fiat.js';
import { ProviderError } from '../providers/types.js';
import { assertPayable, loadPayment } from './checkout.js';
import { publicSwap } from './payments.js';

/** On-ramp rates aren't locked, so charge slightly more for the merchant to still get the full amount. */
const RATE_BUFFER = 1.01;
const QUOTE_TTL_SECONDS = 300;
const ORDER_WINDOW_MS = 30 * 60_000;

interface StoredFiatQuote {
  paymentId: string;
  fiatCurrency: string;
  fiatAmount: string;
  expiresAt: string;
}

const pickCurrency = (p: Payment, supported: string[]) =>
  supported.includes(p.currency) ? p.currency : supported.includes('USD') ? 'USD' : supported[0];

/** The card and bank option for this payment's checkout, or null when it can't be offered. */
export async function fiatOption(ctx: Ctx, p: Payment) {
  const provider = ctx.providers.fiatFor(p.mode);
  if (!provider) return null;
  try {
    const to = { coin: p.settleCoin, network: p.settleNetwork };
    if (!(await provider.supports(to))) return null;
    const currency = pickCurrency(p, await provider.currencies());
    return currency ? { provider_name: provider.name, currency } : null;
  } catch (err) {
    ctx.log.warn({ payment: p.id, err: String(err) }, 'fiat on-ramp unavailable');
    return null;
  }
}

function providerFailure(err: unknown): AppError {
  if (err instanceof ProviderError && err.kind !== 'unavailable') return new AppError(502, 'provider_error', err.message);
  return new AppError(502, 'provider_error', 'Card and bank payments are unavailable right now, please try again');
}

export async function quoteFiat(ctx: Ctx, id: string, userIp: string) {
  const p = await loadPayment(ctx, id);
  assertPayable(p);
  const provider = ctx.providers.fiatFor(p.mode);
  const option = await fiatOption(ctx, p);
  if (!provider || !option) throw badRequest('Card and bank payments are not available for this payment');

  let estimate: string;
  try {
    estimate = await provider.estimate({
      fiatCurrency: option.currency,
      to: { coin: p.settleCoin, network: p.settleNetwork },
      settleAmount: fmt(p.settleExpected),
      approxFiat: fmt(p.currency === option.currency ? p.amount : p.settleExpected),
      userIp,
    });
  } catch (err) {
    ctx.log.warn({ payment: p.id, err: String(err) }, 'fiat estimate failed');
    throw providerFailure(err);
  }

  const fiatAmount = fmt(new Decimal(estimate).mul(RATE_BUFFER).toDecimalPlaces(2, Decimal.ROUND_UP));
  const ref = newId('qt', 24);
  const expiresAt = new Date(Date.now() + QUOTE_TTL_SECONDS * 1000).toISOString();
  const stored: StoredFiatQuote = { paymentId: p.id, fiatCurrency: option.currency, fiatAmount, expiresAt };
  await ctx.kv.set(`fiatquote:${ref}`, JSON.stringify(stored), QUOTE_TTL_SECONDS);
  return {
    ref,
    provider_name: provider.name,
    fiat_currency: option.currency,
    fiat_amount: fiatAmount,
    settle_amount: fmt(p.settleExpected),
    expires_at: expiresAt,
  };
}

export async function startFiatOrder(ctx: Ctx, id: string, quoteRef: string, userIp: string) {
  const p = await loadPayment(ctx, id);
  assertPayable(p);
  const provider = ctx.providers.fiatFor(p.mode);
  if (!provider) throw badRequest('Card and bank payments are not available for this payment');
  const raw = await ctx.kv.take(`fiatquote:${quoteRef}`);
  if (!raw) throw new AppError(410, 'quote_expired', 'Quote expired, please refresh');
  const quote = JSON.parse(raw) as StoredFiatQuote;
  if (quote.paymentId !== p.id) throw badRequest('Quote does not belong to this payment');

  const swapId = newId('swp', 20);
  const settleAmount = fmt(p.settleExpected);
  let order;
  try {
    order = await provider.createOrder({
      fiatCurrency: quote.fiatCurrency,
      fiatAmount: quote.fiatAmount,
      to: { coin: p.settleCoin, network: p.settleNetwork },
      settleAddress: p.settleAddress,
      settleMemo: p.settleMemo,
      settleAmount,
      returnUrl: `${ctx.config.WEB_URL}/p/${p.id}`,
      externalId: swapId,
      userIp,
    });
  } catch (err) {
    ctx.log.error({ payment: p.id, err: String(err) }, 'fiat order failed');
    throw providerFailure(err);
  }

  const [swap] = await ctx.db
    .insert(swaps)
    .values({
      id: swapId,
      paymentId: p.id,
      provider: provider.id,
      providerOrderId: order.providerOrderId,
      providerToken: order.providerToken,
      depositCoin: quote.fiatCurrency,
      depositNetwork: FIAT_NETWORK,
      depositAddress: order.checkoutUrl,
      depositMemo: null,
      depositAmount: quote.fiatAmount,
      settleAmount,
      rate: fmt(new Decimal(settleAmount).div(quote.fiatAmount)),
      refundAddress: null,
      quoteExpiresAt: new Date(Date.now() + ORDER_WINDOW_MS),
      providerStatus: order.providerStatus,
      raw: order.raw as object,
      nextPollAt: new Date(Date.now() + 10_000),
    })
    .returning();
  return publicSwap(ctx, swap!);
}
