import { getAddress, isAddress, type Address } from 'viem';
import type { Ctx } from '../context.js';
import { badRequest, AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { Decimal, fmt } from '../lib/money.js';
import { DEX_CHAINS, NATIVE, dexAdapters, isNative, type DexAdapter, type DexQuote, type DexQuoteReq } from '../dex/adapters.js';
import { MAYA, THORCHAIN, thorNativeTokens, thorStatus, type ThorLike } from '../dex/thorchain.js';
import { NETWORKS } from '../providers/networks.js';
import { requestJson } from '../providers/http.js';
import { ProviderError } from '../providers/types.js';
import { withTimeout } from './providers.js';

/**
 * Wallet swaps: compares DEX aggregators, bridges and THORChain/Maya for a swap from an EVM wallet,
 * ranked by what the customer ends up with after fees. The browser's wallet signs; ZodyPay only relays quotes and
 * refuses any transaction that doesn't target the chosen provider's known router.
 */

const QUOTE_TIMEOUT_MS = 9000;
/** Most a route may add on top of the sell amount as a native protocol fee (deBridge charges a fixed one). */
const MAX_EXTRA_FEE_USD = 10;
/** Used for quotes before a wallet is connected; nothing is ever sent from it. */
const PLACEHOLDER_TAKER: Address = '0x000000000000000000000000000000000000dEaD';
/** Tokens sent for the dropdown before the user searches; search covers the whole list. */
const LIST_SIZE = 400;
/** Well-known symbols listed first (the web orders them by market cap). */
const MAJORS = new Set([
  'ETH', 'WETH', 'BNB', 'WBNB', 'POL', 'WPOL', 'AVAX', 'WAVAX', 'USDT', 'USDC', 'USDC.E', 'DAI', 'USDE', 'FDUSD', 'PYUSD', 'WBTC', 'CBBTC', 'BTCB',
  'LINK', 'UNI', 'AAVE', 'PEPE', 'SHIB', 'ARB', 'OP', 'LDO', 'MKR', 'SKY', 'CRV', 'ONDO', 'ENA', 'WLD', 'GRT', 'COMP', 'SNX', '1INCH', 'CAKE',
  'STETH', 'WSTETH', 'RETH', 'CBETH', 'EURC', 'AERO', 'DEGEN', 'BRETT', 'TOSHI', 'FLOKI', 'XRP', 'DOGE', 'ADA', 'TON',
]);

/** Payout-only chains reached through THORChain/Maya; the customer enters an address there. */
const NATIVE_DESTS = ['bitcoin', 'litecoin', 'dogecoin', 'bitcoincash', 'ripple', 'tron', 'zcash', 'dash', 'cardano'];
const thorLikes = (ctx: Ctx): ThorLike[] => [
  { ...THORCHAIN, node: ctx.config.THORNODE_URL },
  { ...MAYA, node: ctx.config.MAYANODE_URL },
];

let adapterCache: { key: string; list: DexAdapter[] } | null = null;
function adapters(ctx: Ctx): DexAdapter[] {
  const c = ctx.config;
  const key = `${!!c.LIFI_API_KEY}${!!c.ZEROX_API_KEY}${!!c.ONEINCH_API_KEY}`;
  if (adapterCache?.key !== key) adapterCache = { key, list: dexAdapters(c) };
  return adapterCache.list;
}

export function dexChains(ctx: Ctx) {
  return {
    chains: Object.values(DEX_CHAINS).map((c) => ({ network: c.network, chain_id: c.chainId, name: NETWORKS[c.network]?.name ?? c.network })),
    /** Payout chains outside EVM (no wallet connection there; the customer enters an address). */
    /** Swaps on Solana run through Jupiter with a Solana wallet (Phantom, Solflare, …). */
    solana: { network: 'solana', name: 'Solana' },
    native_destinations: NATIVE_DESTS.map((n) => ({ network: n, name: NETWORKS[n]?.name ?? n })),
    providers: adapters(ctx).map((a) => ({ id: a.id, name: a.name })),
  };
}

export interface PublicToken {
  /** Contract address (0xEeee… for the native coin), or a pool asset id like "BTC.BTC" on native chains. */
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  price_usd: number | null;
  logo: string | null;
}

interface LifiToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  priceUSD?: string;
  logoURI?: string;
  verificationStatus?: string;
}

/** All priced, unflagged tokens for one chain, from LI.FI's token list (cached 1h). Native coin as 0xEeee…. */
export async function dexTokens(ctx: Ctx, network: string): Promise<PublicToken[]> {
  if (NATIVE_DESTS.includes(network)) return nativeTokens(ctx, network);
  const chain = DEX_CHAINS[network];
  if (!chain) throw badRequest('Unsupported network');
  const key = `dex:tokens:${network}`;
  const cached = await ctx.kv.get(key);
  if (cached) return JSON.parse(cached) as PublicToken[];
  const res = await requestJson<{ tokens: Record<string, LifiToken[]> }>(ctx.fetch, 'lifi', `https://li.quest/v1/tokens?chains=${chain.chainId}`, {
    timeoutMs: 15_000,
  });
  const list = (res.tokens[String(chain.chainId)] ?? [])
    .filter((t) => Number(t.priceUSD) > 0 && isAddress(t.address) && t.verificationStatus !== 'flagged' && t.verificationStatus !== 'unverified')
    .map((t) => ({
      address: isNative(t.address) ? NATIVE : getAddress(t.address),
      symbol: t.symbol,
      name: t.name,
      decimals: t.decimals,
      price_usd: Number(t.priceUSD),
      logo: t.logoURI ?? null,
    }));
  await ctx.kv.set(key, JSON.stringify(list), list.length ? 3600 : 60);
  return list;
}

/** Coins THORChain or Maya can pay out on a native chain, by pool asset id. */
async function nativeTokens(ctx: Ctx, network: string): Promise<PublicToken[]> {
  const lists = await Promise.allSettled(thorLikes(ctx).map((p) => thorNativeTokens(ctx, p, network)));
  const out = new Map<string, PublicToken>();
  for (const l of lists) {
    if (l.status !== 'fulfilled') continue;
    for (const t of l.value) {
      if (out.has(t.asset)) continue;
      out.set(t.asset, { address: t.asset, symbol: t.symbol, name: `${t.symbol} on ${NETWORKS[network]?.name ?? network}`, decimals: 8, price_usd: t.price_usd, logo: null });
    }
  }
  return [...out.values()];
}

/** Dropdown list: native coin and majors first, or matches for a search (symbol, name or exact address). */
export async function dexTokenList(ctx: Ctx, network: string, q?: string): Promise<PublicToken[]> {
  const all = await dexTokens(ctx, network);
  const n = q?.trim().toLowerCase();
  if (n) {
    const exact = (t: PublicToken) => Number(t.symbol.toLowerCase() === n || t.address.toLowerCase() === n);
    return all
      .filter((t) => t.address.toLowerCase() === n || t.symbol.toLowerCase().includes(n) || t.name.toLowerCase().includes(n))
      .sort((a, b) => exact(b) - exact(a) || Number(MAJORS.has(b.symbol.toUpperCase())) - Number(MAJORS.has(a.symbol.toUpperCase())))
      .slice(0, 50);
  }
  const rank = (t: PublicToken) => (t.address === NATIVE ? 0 : MAJORS.has(t.symbol.toUpperCase()) ? 1 : 2);
  return [...all].sort((a, b) => rank(a) - rank(b)).slice(0, LIST_SIZE);
}

async function token(ctx: Ctx, network: string, address: string) {
  const t = (await dexTokens(ctx, network)).find((x) => x.address.toLowerCase() === address.toLowerCase());
  if (!t) throw badRequest(`Unknown token ${address}`);
  return t;
}

interface StoredDexQuote {
  provider: string;
  network: string;
  toNetwork: string;
  sell: Address;
  buy: string;
  recipient: string | null;
  sellAmount: string;
  slippageBps: number;
  quote: { buyAmount: string; gasUsd: number | null; route: string | null; context: Record<string, unknown> };
}

export async function dexQuotes(
  ctx: Ctx,
  input: {
    network: string;
    toNetwork?: string | null;
    sell: string;
    buy: string;
    amount: string;
    taker?: string | null;
    recipient?: string | null;
    slippageBps: number;
  },
) {
  const chain = DEX_CHAINS[input.network];
  const toNetwork = input.toNetwork || input.network;
  const toChain = DEX_CHAINS[toNetwork] ?? null;
  const nativeDest = NATIVE_DESTS.includes(toNetwork);
  if (!chain || (!toChain && !nativeDest)) throw badRequest('Unsupported network');
  const cross = chain !== toChain;
  const [sell, buy] = await Promise.all([token(ctx, input.network, input.sell), token(ctx, toNetwork, input.buy)]);
  if (!cross && sell.address === buy.address) throw badRequest('Pick two different tokens');
  const sellAmount = BigInt(new Decimal(input.amount).mul(new Decimal(10).pow(sell.decimals)).toFixed(0, Decimal.ROUND_DOWN));
  if (sellAmount <= 0n) throw badRequest('Amount is too small');
  const native = (await dexTokens(ctx, input.network)).find((t) => t.address === NATIVE);
  const taker = input.taker && isAddress(input.taker) ? getAddress(input.taker) : PLACEHOLDER_TAKER;
  const recipient = nativeDest ? (input.recipient?.trim() || null) : taker;
  const req: DexQuoteReq = {
    chain,
    toChain,
    toNetwork,
    recipient,
    sell: { address: getAddress(sell.address), decimals: sell.decimals },
    buy: buyToken(buy),
    sellAmount,
    taker,
    slippageBps: input.slippageBps,
    nativeUsd: native?.price_usd ?? null,
  };

  const list = adapters(ctx).filter((a) => (nativeDest ? a.nativeDest : cross ? a.crossChain : a.sameChain !== false));
  const results: { adapter: DexAdapter; quote: DexQuote }[] = [];
  const skipped: { provider: string; provider_name: string; reason: string }[] = [];
  await Promise.all(
    list.map(async (a) => {
      try {
        const q = await withTimeout(a.quote(ctx, req), QUOTE_TIMEOUT_MS, a.id);
        if (q.buyAmount > 0n) results.push({ adapter: a, quote: q });
      } catch (err) {
        const pe = err instanceof ProviderError ? err : new ProviderError(a.id, 'unavailable', String(err));
        skipped.push({
          provider: a.id,
          provider_name: a.name,
          reason: pe.kind === 'unavailable' ? 'Not responding right now' : pe.message.replace(new RegExp(`^(${a.id}: )+`), ''),
        });
      }
    }),
  );

  const scale = new Decimal(10).pow(buy.decimals);
  const ranked = results
    .map((r) => {
      const amount = new Decimal(r.quote.buyAmount.toString()).div(scale);
      const valueUsd = buy.price_usd != null ? amount.mul(buy.price_usd).toNumber() : null;
      const netUsd = valueUsd != null ? valueUsd - (r.quote.gasUsd ?? 0) : null;
      return { ...r, amount, valueUsd, netUsd };
    })
    // Best value after gas; without a price, the most tokens received.
    .sort((a, b) => (a.netUsd != null && b.netUsd != null ? b.netUsd - a.netUsd : b.amount.cmp(a.amount)));
  const mostTokens = ranked.reduce<(typeof ranked)[number] | undefined>((m, r) => (!m || r.amount.gt(m.amount) ? r : m), undefined);

  const out = [];
  for (const [i, r] of ranked.entries()) {
    const ref = newId('dq', 24);
    const stored: StoredDexQuote = {
      provider: r.adapter.id,
      network: input.network,
      toNetwork,
      sell: getAddress(sell.address),
      buy: buy.address,
      recipient: nativeDest ? recipient : null,
      sellAmount: sellAmount.toString(),
      slippageBps: input.slippageBps,
      quote: { buyAmount: r.quote.buyAmount.toString(), gasUsd: r.quote.gasUsd, route: r.quote.route, context: r.quote.context },
    };
    await ctx.kv.set(`dquote:${ref}`, JSON.stringify(stored), 120);
    out.push({
      ref,
      provider: r.adapter.id,
      provider_name: r.adapter.name,
      route: r.quote.route,
      buy_amount: fmt(r.amount),
      value_usd: r.valueUsd,
      gas_usd: r.quote.gasUsd,
      net_usd: r.netUsd,
      eta_seconds: r.quote.etaSeconds ?? null,
      best: i === 0,
      most_tokens: r === mostTokens,
    });
  }
  const sellUsd = sell.price_usd != null ? new Decimal(input.amount).mul(sell.price_usd).toNumber() : null;
  return { network: input.network, to_network: toNetwork, cross_chain: cross, sell_usd: sellUsd, quotes: out, compared: list.length, skipped };
}

/** Builds the swap transaction for the connected wallet and checks it before returning it. */
function buyToken(t: PublicToken) {
  return isAddress(t.address) || isNative(t.address)
    ? { address: getAddress(t.address), decimals: t.decimals }
    : { address: NATIVE, decimals: t.decimals, asset: t.address };
}

export async function dexBuild(ctx: Ctx, input: { ref: string; taker: string; recipient?: string | null }) {
  const raw = await ctx.kv.get(`dquote:${input.ref}`);
  if (!raw) throw new AppError(410, 'quote_expired', 'Quote expired, please refresh');
  if (!isAddress(input.taker)) throw badRequest('Invalid wallet address');
  const s = JSON.parse(raw) as StoredDexQuote;
  const chain = DEX_CHAINS[s.network]!;
  const toChain = DEX_CHAINS[s.toNetwork] ?? null;
  const nativeDest = !toChain;
  const recipient = nativeDest ? (input.recipient?.trim() || s.recipient) : getAddress(input.taker);
  if (nativeDest && !recipient) throw badRequest(`Enter your ${NETWORKS[s.toNetwork]?.name ?? s.toNetwork} address to receive on`);
  const adapter = adapters(ctx).find((a) => a.id === s.provider);
  if (!adapter) throw badRequest('Unknown provider');
  const [sell, buy] = await Promise.all([token(ctx, s.network, s.sell), token(ctx, s.toNetwork, s.buy)]);
  const native = (await dexTokens(ctx, s.network)).find((t) => t.address === NATIVE);
  const req: DexQuoteReq = {
    chain,
    toChain,
    toNetwork: s.toNetwork,
    recipient,
    sell: { address: getAddress(sell.address), decimals: sell.decimals },
    buy: buyToken(buy),
    sellAmount: BigInt(s.sellAmount),
    taker: getAddress(input.taker),
    slippageBps: s.slippageBps,
    nativeUsd: native?.price_usd ?? null,
  };
  let tx;
  try {
    tx = await adapter.build(ctx, req, { ...s.quote, buyAmount: BigInt(s.quote.buyAmount) });
  } catch (err) {
    if (err instanceof ProviderError && err.kind !== 'unavailable') throw badRequest(err.message.replace(new RegExp(`^(${adapter.id}: )+`), ''));
    throw new AppError(502, 'provider_error', `${adapter.name} is not responding, please try another route`);
  }

  // Never hand the wallet something other than what the customer asked for.
  const allowed = new Set((await adapter.contracts(chain, ctx)).map((a) => a.toLowerCase()));
  if (!allowed.has(tx.to.toLowerCase())) throw new AppError(502, 'unsafe_route', `${adapter.name} returned an unknown contract; route refused`);
  if (tx.spender && !allowed.has(tx.spender.toLowerCase())) throw new AppError(502, 'unsafe_route', `${adapter.name} asked to approve an unknown contract; route refused`);
  // Value: the sell amount for native coins (else zero), plus a declared, small native protocol fee.
  const extra = tx.extraValue ?? 0n;
  const extraUsd = native?.price_usd != null ? (Number(extra) / 1e18) * native.price_usd : null;
  const expectedValue = (isNative(sell.address) ? req.sellAmount : 0n) + extra;
  if (tx.value !== expectedValue || (extra > 0n && (extraUsd == null || extraUsd > MAX_EXTRA_FEE_USD))) {
    throw new AppError(502, 'unsafe_route', `${adapter.name} returned a transaction with an unexpected value; route refused`);
  }

  const scale = new Decimal(10).pow(buy.decimals);
  return {
    chain_id: chain.chainId,
    provider: adapter.id,
    provider_name: adapter.name,
    sell_token: getAddress(sell.address),
    sell_amount: req.sellAmount.toString(),
    /** Approve exactly sell_amount to this contract first, unless the allowance already covers it. */
    spender: tx.spender,
    tx: {
      to: tx.to,
      data: tx.data,
      value: `0x${tx.value.toString(16)}`,
      gas: tx.gas ? `0x${tx.gas.toString(16)}` : null,
    },
    buy_amount: fmt(new Decimal(tx.buyAmount.toString()).div(scale)),
    min_buy_amount: tx.minBuyAmount != null ? fmt(new Decimal(tx.minBuyAmount.toString()).div(scale)) : null,
    /** Native protocol fee included in tx.value, in the source chain's coin. */
    protocol_fee: extra > 0n ? fmt(new Decimal(extra.toString()).div(1e18)) : null,
    /** Append the tx hash. */
    explorer_tx: NETWORKS[s.network]?.explorerTx ?? null,
    /** Cross-chain: poll /exchange/dex/status with this after the transaction confirms. */
    track: s.network !== s.toNetwork ? { provider: adapter.id, id: tx.trackId ?? null } : null,
  };
}

export type DeliveryStatus = 'pending' | 'done' | 'failed' | 'refunded';

/** Cross-chain delivery status from the route's own API. */
export async function dexStatus(ctx: Ctx, input: { provider: string; id?: string | null; txHash: string; network: string; toNetwork: string }) {
  const from = DEX_CHAINS[input.network];
  const to = DEX_CHAINS[input.toNetwork];
  if (!from || (!to && !NATIVE_DESTS.includes(input.toNetwork))) throw badRequest('Unsupported network');
  let status: DeliveryStatus = 'pending';
  let destTx: string | null = null;
  try {
    if (input.provider === 'lifi') {
      const qs = new URLSearchParams({ txHash: input.txHash, fromChain: String(from.chainId), toChain: String(to!.chainId) });
      const r = await requestJson<{ status: string; substatus?: string; receiving?: { txHash?: string } }>(ctx.fetch, 'lifi', `https://li.quest/v1/status?${qs}`);
      status = r.status === 'DONE' ? (r.substatus === 'REFUNDED' ? 'refunded' : 'done') : r.status === 'FAILED' ? 'failed' : 'pending';
      destTx = r.receiving?.txHash ?? null;
    } else if (input.provider === 'relay' && input.id) {
      const r = await requestJson<{ status: string; txHashes?: string[] }>(ctx.fetch, 'relay', `https://api.relay.link/intents/status/v2?requestId=${encodeURIComponent(input.id)}`);
      status = r.status === 'success' ? 'done' : r.status === 'failure' ? 'failed' : r.status === 'refund' ? 'refunded' : 'pending';
      destTx = r.txHashes?.at(-1) ?? null;
    } else if (input.provider === 'thorchain' || input.provider === 'maya') {
      const p = thorLikes(ctx).find((x) => x.id === input.provider)!;
      const r = await thorStatus(ctx, p, input.txHash);
      status = r.status;
      destTx = r.outTx;
    } else if (input.provider === 'debridge' && input.id) {
      const r = await requestJson<{ status: string }>(ctx.fetch, 'debridge', `https://dln.debridge.finance/v1.0/dln/order/${encodeURIComponent(input.id)}/status`);
      status = ['Fulfilled', 'SentUnlock', 'ClaimedUnlock'].includes(r.status) ? 'done' : ['OrderCancelled', 'SentOrderCancel', 'ClaimedOrderCancel'].includes(r.status) ? 'refunded' : 'pending';
    }
  } catch {
    // Indexers often don't know a transaction for the first few seconds; keep it pending.
  }
  const base = NETWORKS[input.toNetwork]?.explorerTx;
  return { status, dest_tx_url: destTx && base ? base + destTx : null };
}
