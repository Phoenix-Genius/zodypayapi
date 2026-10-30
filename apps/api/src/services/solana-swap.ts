import { base58, base64 } from '@scure/base';
import type { Ctx } from '../context.js';
import { AppError, badRequest } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { Decimal, fmt } from '../lib/money.js';
import { requestJson } from '../providers/http.js';
import { ProviderError } from '../providers/types.js';

/**
 * Solana wallet swaps through Jupiter (keyless lite API). Phantom or another Solana wallet signs
 * the transaction Jupiter builds; before handing it over we check the fee payer is the connected
 * wallet and that it calls Jupiter's program.
 */

const JUP = 'https://lite-api.jup.ag/swap/v1';
const JUPITER_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
/** Wrapped SOL mint; Jupiter wraps and unwraps native SOL around it automatically. */
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
const LIFI_SOLANA = '1151111081099710';
/** Base fee plus the priority fee cap we ask Jupiter for, in lamports. */
const MAX_PRIORITY_LAMPORTS = 200_000;
const FEE_LAMPORTS = 5_000 + MAX_PRIORITY_LAMPORTS;
const isMint = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

export interface SolToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  price_usd: number | null;
  logo: string | null;
}

export async function solTokens(ctx: Ctx): Promise<SolToken[]> {
  const key = 'dex:tokens:solana';
  const cached = await ctx.kv.get(key);
  if (cached) return JSON.parse(cached) as SolToken[];
  const res = await requestJson<{ tokens: Record<string, { address: string; symbol: string; name: string; decimals: number; priceUSD?: string; logoURI?: string; verificationStatus?: string }[]> }>(
    ctx.fetch,
    'lifi',
    `https://li.quest/v1/tokens?chains=${LIFI_SOLANA}`,
    { timeoutMs: 15_000 },
  );
  const list = (res.tokens[LIFI_SOLANA] ?? [])
    .filter((t) => Number(t.priceUSD) > 0 && t.verificationStatus !== 'flagged' && t.verificationStatus !== 'unverified')
    // LI.FI lists native SOL as the system program id; Jupiter wants the wrapped mint.
    .map((t) => ({ ...t, address: t.address === '11111111111111111111111111111111' ? SOL_MINT : t.address }))
    .filter((t) => isMint(t.address))
    // Native SOL and wSOL share the mint once mapped; keep the first (LI.FI lists native SOL first).
    .filter((t, i, all) => all.findIndex((x) => x.address === t.address) === i)
    .map((t) => ({
      address: t.address,
      // Shown as plain SOL: Jupiter wraps and unwraps it, so the customer deals in native SOL.
      symbol: t.address === SOL_MINT ? 'SOL' : t.symbol,
      name: t.address === SOL_MINT ? 'Solana' : t.name,
      decimals: t.decimals,
      price_usd: Number(t.priceUSD),
      logo: t.logoURI ?? null,
    }));
  await ctx.kv.set(key, JSON.stringify(list), list.length ? 3600 : 60);
  return list;
}

const MAJORS = new Set(['SOL', 'USDC', 'USDT', 'JUP', 'BONK', 'WIF', 'PYTH', 'JTO', 'RAY', 'ORCA', 'MSOL', 'JITOSOL', 'BSOL', 'TRUMP', 'POPCAT', 'W', 'RENDER', 'HNT']);

export async function solTokenList(ctx: Ctx, q?: string): Promise<SolToken[]> {
  const all = await solTokens(ctx);
  const n = q?.trim().toLowerCase();
  if (n) {
    const exact = (t: SolToken) => Number(t.symbol.toLowerCase() === n || t.address.toLowerCase() === n);
    return all
      .filter((t) => t.address.toLowerCase() === n || t.symbol.toLowerCase().includes(n) || t.name.toLowerCase().includes(n))
      .sort((a, b) => exact(b) - exact(a) || Number(MAJORS.has(b.symbol.toUpperCase())) - Number(MAJORS.has(a.symbol.toUpperCase())))
      .slice(0, 50);
  }
  const rank = (t: SolToken) => (t.address === SOL_MINT ? 0 : MAJORS.has(t.symbol.toUpperCase()) ? 1 : 2);
  return [...all].sort((a, b) => rank(a) - rank(b)).slice(0, 400);
}

interface JupQuote {
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct?: string;
  routePlan?: { swapInfo: { label?: string } }[];
}

interface StoredSolQuote {
  network: 'solana';
  sell: string;
  buy: string;
  quote: JupQuote;
}

async function token(ctx: Ctx, mint: string) {
  const t = (await solTokens(ctx)).find((x) => x.address === mint);
  if (!t) throw badRequest(`Unknown token ${mint}`);
  return t;
}

export async function solQuotes(ctx: Ctx, input: { sell: string; buy: string; amount: string; slippageBps: number }) {
  const [sell, buy] = await Promise.all([token(ctx, input.sell), token(ctx, input.buy)]);
  if (sell.address === buy.address) throw badRequest('Pick two different tokens');
  const amount = new Decimal(input.amount).mul(new Decimal(10).pow(sell.decimals)).toFixed(0, Decimal.ROUND_DOWN);
  if (amount === '0') throw badRequest('Amount is too small');
  const skipped: { provider: string; provider_name: string; reason: string }[] = [];
  const quotes = [];
  try {
    const qs = new URLSearchParams({ inputMint: sell.address, outputMint: buy.address, amount, slippageBps: String(input.slippageBps), restrictIntermediateTokens: 'true' });
    const q = await requestJson<JupQuote>(ctx.fetch, 'jupiter', `${JUP}/quote?${qs}`);
    const ref = newId('dq', 24);
    await ctx.kv.set(`dquote:${ref}`, JSON.stringify({ network: 'solana', sell: sell.address, buy: buy.address, quote: q } satisfies StoredSolQuote), 60);
    const out = new Decimal(q.outAmount).div(new Decimal(10).pow(buy.decimals));
    const solPrice = (await solTokens(ctx)).find((t) => t.address === SOL_MINT)?.price_usd ?? null;
    const gasUsd = solPrice != null ? (FEE_LAMPORTS / 1e9) * solPrice : null;
    const valueUsd = buy.price_usd != null ? out.mul(buy.price_usd).toNumber() : null;
    const dexes = [...new Set(q.routePlan?.map((r) => r.swapInfo.label).filter(Boolean))];
    quotes.push({
      ref,
      provider: 'jupiter',
      provider_name: 'Jupiter',
      route: dexes.length ? `via ${dexes.slice(0, 2).join(', ')}${dexes.length > 2 ? ` +${dexes.length - 2}` : ''}` : null,
      buy_amount: fmt(out),
      value_usd: valueUsd,
      gas_usd: gasUsd,
      net_usd: valueUsd != null ? valueUsd - (gasUsd ?? 0) : null,
      eta_seconds: null,
      best: true,
      most_tokens: true,
    });
  } catch (err) {
    const pe = err instanceof ProviderError ? err : new ProviderError('jupiter', 'unavailable', String(err));
    skipped.push({ provider: 'jupiter', provider_name: 'Jupiter', reason: pe.kind === 'unavailable' ? 'Not responding right now' : pe.message.replace(/^(jupiter: )+/, '') });
  }
  const sellUsd = sell.price_usd != null ? new Decimal(input.amount).mul(sell.price_usd).toNumber() : null;
  return { network: 'solana', to_network: 'solana', cross_chain: false, sell_usd: sellUsd, quotes, compared: 1, skipped };
}

/** Static account keys of a serialized (legacy or v0) transaction; the first one pays the fee. */
export function txAccountKeys(tx: Uint8Array): string[] {
  let i = 0;
  const compact = () => {
    let len = 0;
    for (let shift = 0; ; shift += 7) {
      const b = tx[i++]!;
      len |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return len;
    }
  };
  // Read the count first: `i += compact() * 64` would use i from before compact() advanced it.
  const sigs = compact();
  i += sigs * 64;
  if (tx[i]! & 0x80) i += 1; // versioned message prefix
  i += 3; // header
  const n = compact();
  const keys: string[] = [];
  for (let k = 0; k < n; k++, i += 32) keys.push(base58.encode(tx.subarray(i, i + 32)));
  return keys;
}

export async function solBuild(ctx: Ctx, input: { ref: string; taker: string }) {
  const raw = await ctx.kv.get(`dquote:${input.ref}`);
  if (!raw) throw new AppError(410, 'quote_expired', 'Quote expired, please refresh');
  if (!isMint(input.taker)) throw badRequest('Invalid Solana wallet address');
  const s = JSON.parse(raw) as StoredSolQuote;
  const buy = await token(ctx, s.buy);
  let res: { swapTransaction: string; lastValidBlockHeight: number };
  try {
    res = await requestJson(ctx.fetch, 'jupiter', `${JUP}/swap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        quoteResponse: s.quote,
        userPublicKey: input.taker,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: MAX_PRIORITY_LAMPORTS, priorityLevel: 'medium' } },
      }),
    });
  } catch (err) {
    if (err instanceof ProviderError && err.kind !== 'unavailable') throw badRequest(err.message.replace(/^(jupiter: )+/, ''));
    throw new AppError(502, 'provider_error', 'Jupiter is not responding, please try again');
  }
  const keys = txAccountKeys(base64.decode(res.swapTransaction));
  if (keys[0] !== input.taker) throw new AppError(502, 'unsafe_route', 'Jupiter returned a transaction paid by another account; refused');
  if (!keys.includes(JUPITER_PROGRAM)) throw new AppError(502, 'unsafe_route', "Jupiter's transaction doesn't call the Jupiter program; refused");
  const scale = new Decimal(10).pow(buy.decimals);
  return {
    network: 'solana',
    provider: 'jupiter',
    provider_name: 'Jupiter',
    /** Base64 versioned transaction for the wallet to sign and send. */
    solana_tx: res.swapTransaction,
    last_valid_block_height: res.lastValidBlockHeight,
    buy_amount: fmt(new Decimal(s.quote.outAmount).div(scale)),
    min_buy_amount: fmt(new Decimal(s.quote.otherAmountThreshold).div(scale)),
    explorer_tx: 'https://solscan.io/tx/',
  };
}

/** Confirmation of a sent Solana transaction. */
export async function solStatus(ctx: Ctx, signature: string) {
  const r = await requestJson<{ result?: { value: ({ confirmationStatus?: string; err: unknown } | null)[] } }>(ctx.fetch, 'solana', ctx.config.SOLANA_RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSignatureStatuses', params: [[signature], { searchTransactionHistory: true }] }),
  });
  const v = r.result?.value[0];
  if (!v) return { status: 'pending' as const };
  if (v.err) return { status: 'failed' as const };
  return { status: v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized' ? ('done' as const) : ('pending' as const) };
}
