import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem';
import type { Ctx } from '../context.js';
import { requestJson } from '../providers/http.js';
import { ProviderError } from '../providers/types.js';
import { NATIVE, big, evmClient, gasUsdOf, isCrossChain, isNative, unsupported, type DexAdapter, type DexChain, type DexQuoteReq } from './adapters.js';

/**
 * THORChain and Maya Protocol: cross-chain AMMs that pay out natively on Bitcoin, Litecoin,
 * Dogecoin, … From an EVM chain the customer's wallet calls the protocol's router
 * (depositWithExpiry) with a memo saying where the output goes and the minimum to accept.
 * Both run the same software, so one factory covers them. Amounts on the API are always 1e8 units.
 */

const ROUTER_ABI = parseAbi(['function depositWithExpiry(address vault, address asset, uint256 amount, string memo, uint256 expiration) payable']);
/** Gas for a router deposit plus the token transfer, used to cost it before the wallet estimates. */
const DEPOSIT_GAS = 110_000n;

export interface ThorPool {
  asset: string;
  status: string;
  asset_tor_price?: string;
  balance_asset: string;
  balance_cacao?: string;
}

interface ThorQuote {
  inbound_address: string;
  router?: string;
  memo?: string;
  expiry: number;
  expected_amount_out: string;
  recommended_min_amount_in?: string;
  total_swap_seconds?: number;
  outbound_delay_seconds?: number;
}

export interface ThorLike {
  id: string;
  name: string;
  /** THORNode / MayaNode REST base. */
  node: string;
  /** Path prefix: "thorchain" or "mayachain". */
  module: string;
  /** Our EVM network → protocol chain code, and that chain's native asset. */
  evm: Record<string, { code: string; native: string }>;
  /** Our network id for each protocol chain code (native payout chains included). */
  networks: Record<string, string>;
}

export const THORCHAIN: Omit<ThorLike, 'node'> = {
  id: 'thorchain',
  name: 'THORChain',
  module: 'thorchain',
  evm: { ethereum: { code: 'ETH', native: 'ETH.ETH' }, bsc: { code: 'BSC', native: 'BSC.BNB' }, avax: { code: 'AVAX', native: 'AVAX.AVAX' }, base: { code: 'BASE', native: 'BASE.ETH' } },
  networks: { ETH: 'ethereum', BSC: 'bsc', AVAX: 'avax', BASE: 'base', BTC: 'bitcoin', LTC: 'litecoin', DOGE: 'dogecoin', BCH: 'bitcoincash', XRP: 'ripple', TRON: 'tron', ZEC: 'zcash' },
};

export const MAYA: Omit<ThorLike, 'node'> = {
  id: 'maya',
  name: 'Maya Protocol',
  module: 'mayachain',
  evm: { ethereum: { code: 'ETH', native: 'ETH.ETH' }, arbitrum: { code: 'ARB', native: 'ARB.ETH' } },
  networks: { ETH: 'ethereum', ARB: 'arbitrum', BTC: 'bitcoin', DASH: 'dash', ZEC: 'zcash', ADA: 'cardano' },
};

const chainOf = (asset: string) => asset.split('.')[0]!;
const symbolOf = (asset: string) => asset.split('.')[1]!.split('-')[0]!;
const contractOf = (asset: string) => asset.split('-')[1]?.toLowerCase() ?? null;

export async function thorPools(ctx: Ctx, p: ThorLike): Promise<ThorPool[]> {
  const key = `dex:${p.id}:pools`;
  const cached = await ctx.kv.get(key);
  if (cached) return JSON.parse(cached) as ThorPool[];
  const pools = (await requestJson<ThorPool[]>(ctx.fetch, p.id, `${p.node}/${p.module}/pools`, { timeoutMs: 12_000 })).filter((x) => x.status === 'Available');
  await ctx.kv.set(key, JSON.stringify(pools), 300);
  return pools;
}

/** USD price per pool asset: THORChain reports it; Maya's is derived from CACAO against its USDT pool. */
export function poolPrices(pools: ThorPool[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const x of pools) if (x.asset_tor_price) out.set(x.asset, Number(x.asset_tor_price) / 1e8);
  if (out.size) return out;
  // CACAO has 10 decimals, pool assets 8.
  const usdt = pools.find((x) => /^ETH\.USDT-/.test(x.asset) && x.balance_cacao);
  if (!usdt) return out;
  const cacaoUsd = Number(usdt.balance_asset) / 1e8 / (Number(usdt.balance_cacao) / 1e10);
  for (const x of pools) {
    if (!x.balance_cacao || Number(x.balance_asset) === 0) continue;
    out.set(x.asset, ((Number(x.balance_cacao) / 1e10) * cacaoUsd) / (Number(x.balance_asset) / 1e8));
  }
  return out;
}

/** Tokens the protocol can pay out on a native (non-EVM) chain, as pool asset ids. */
export async function thorNativeTokens(ctx: Ctx, p: ThorLike, network: string) {
  const code = Object.entries(p.networks).find(([, n]) => n === network)?.[0];
  if (!code || Object.values(p.evm).some((e) => e.code === code)) return [];
  const pools = await thorPools(ctx, p);
  const prices = poolPrices(pools);
  return pools
    .filter((x) => chainOf(x.asset) === code)
    .map((x) => ({ asset: x.asset, symbol: symbolOf(x.asset), price_usd: prices.get(x.asset) ?? null }));
}

export function thorAdapter(p: ThorLike): DexAdapter {
  const to1e8 = (amount: bigint, decimals: number) => (decimals >= 8 ? amount / 10n ** BigInt(decimals - 8) : amount * 10n ** BigInt(8 - decimals));
  const from1e8 = (amount: bigint, decimals: number) => (decimals >= 8 ? amount * 10n ** BigInt(decimals - 8) : amount / 10n ** BigInt(8 - decimals));

  /** Pool asset id for an EVM token on a chain this protocol supports. */
  const evmAsset = async (ctx: Ctx, network: string, token: Address) => {
    const c = p.evm[network];
    if (!c) throw unsupported(p.id, `${p.name} doesn't support this network`);
    if (isNative(token)) return c.native;
    const hit = (await thorPools(ctx, p)).find((x) => chainOf(x.asset) === c.code && contractOf(x.asset) === token.toLowerCase());
    if (!hit) throw unsupported(p.id, `${p.name} has no pool for this token`);
    return hit.asset;
  };

  const fetchQuote = async (ctx: Ctx, r: DexQuoteReq, withDestination: boolean) => {
    const fromAsset = await evmAsset(ctx, r.chain.network, r.sell.address);
    let toAsset: string;
    if (r.toChain) toAsset = await evmAsset(ctx, r.toChain.network, r.buy.address);
    else {
      toAsset = r.buy.asset ?? '';
      if (!(await thorPools(ctx, p)).some((x) => x.asset === toAsset)) throw unsupported(p.id, `${p.name} can't pay out this coin`);
    }
    const amount = to1e8(r.sellAmount, r.sell.decimals);
    const qs = new URLSearchParams({
      from_asset: fromAsset,
      to_asset: toAsset,
      amount: amount.toString(),
      streaming_interval: '1',
      streaming_quantity: '0',
      // Limits price movement only; the protocol's own fees aren't counted against it.
      liquidity_tolerance_bps: String(r.slippageBps),
      ...(withDestination && r.recipient ? { destination: r.recipient } : {}),
    });
    let q: ThorQuote;
    try {
      q = await requestJson<ThorQuote>(ctx.fetch, p.id, `${p.node}/${p.module}/quote/swap?${qs}`, { timeoutMs: 10_000 });
    } catch (err) {
      // The node answers 4xx/5xx with a reason (amount too small, bad address, …).
      if (err instanceof ProviderError && err.kind === 'rejected') throw unsupported(p.id, err.message.replace(`${p.id}: `, '').slice(0, 160));
      throw err;
    }
    if (q.recommended_min_amount_in && amount < big(q.recommended_min_amount_in)) {
      const min = Number(q.recommended_min_amount_in) / 1e8;
      throw unsupported(p.id, `Minimum is about ${min.toPrecision(3)} of the token sold`);
    }
    return { q, fromAsset, toAsset };
  };

  return {
    id: p.id,
    name: p.name,
    sameChain: false,
    crossChain: true,
    nativeDest: true,
    async contracts(chain, ctx) {
      // The router comes from the protocol's own inbound list, and only while the chain is open.
      const list = await requestJson<{ chain: string; router?: string; halted: boolean; chain_trading_paused?: boolean }[]>(
        ctx.fetch,
        p.id,
        `${p.node}/${p.module}/inbound_addresses`,
      );
      const c = list.find((x) => x.chain === p.evm[chain.network]?.code);
      return c?.router && !c.halted && !c.chain_trading_paused ? [getAddress(c.router)] : [];
    },
    async quote(ctx, r) {
      const { q } = await fetchQuote(ctx, r, false);
      const gasPrice = await evmClient(ctx, r.chain).getGasPrice().catch(() => null);
      return {
        buyAmount: from1e8(big(q.expected_amount_out), r.buy.decimals),
        gasUsd: gasPrice ? gasUsdOf(DEPOSIT_GAS, gasPrice, r.nativeUsd) : null,
        etaSeconds: (q.total_swap_seconds ?? 0) + (q.outbound_delay_seconds ?? 0) || null,
        route: isCrossChain(r) ? 'native swap' : null,
        context: {},
      };
    },
    async build(ctx, r) {
      if (!r.recipient) throw unsupported(p.id, 'Enter the address to receive on');
      const { q } = await fetchQuote(ctx, r, true);
      if (!q.memo || !q.router) throw unsupported(p.id, 'No deposit route returned');
      const router = getAddress(q.router);
      const asset = isNative(r.sell.address) ? ('0x0000000000000000000000000000000000000000' as Address) : r.sell.address;
      const out = from1e8(big(q.expected_amount_out), r.buy.decimals);
      return {
        to: router,
        data: encodeFunctionData({
          abi: ROUTER_ABI,
          functionName: 'depositWithExpiry',
          args: [getAddress(q.inbound_address), asset, r.sellAmount, q.memo, BigInt(q.expiry)],
        }) as Hex,
        value: isNative(r.sell.address) ? r.sellAmount : 0n,
        gas: (DEPOSIT_GAS * 3n) / 2n,
        spender: isNative(r.sell.address) ? null : router,
        buyAmount: out,
        // The memo's limit is the protocol-enforced minimum; it's below this estimate by the slippage allowed.
        minBuyAmount: null,
        trackId: 'tx',
      };
    },
  };
}

/** Delivery status from the node's transaction tracker. */
export async function thorStatus(ctx: Ctx, p: ThorLike, txHash: string): Promise<{ status: 'pending' | 'done' | 'failed' | 'refunded'; outTx: string | null }> {
  const r = await requestJson<{
    stages?: { swap_finalised?: { completed?: boolean }; outbound_signed?: { completed?: boolean } };
    out_txs?: { id: string; memo?: string }[];
  }>(ctx.fetch, p.id, `${p.node}/${p.module}/tx/status/${txHash.replace(/^0x/, '').toUpperCase()}`);
  const out = r.out_txs?.[0];
  if (out?.memo?.startsWith('REFUND')) return { status: 'refunded', outTx: out.id };
  if (r.stages?.outbound_signed?.completed || (out && r.stages?.swap_finalised?.completed)) return { status: 'done', outTx: out?.id ?? null };
  return { status: 'pending', outTx: null };
}

export { NATIVE };
