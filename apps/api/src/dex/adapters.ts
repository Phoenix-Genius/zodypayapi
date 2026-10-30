import { createPublicClient, encodeFunctionData, encodePacked, http, parseAbi, type Address, type Hex } from 'viem';
import type { Ctx } from '../context.js';
import { requestJson } from '../providers/http.js';
import { ProviderError } from '../providers/types.js';
import { evmRpcUrl } from '../direct/watchers.js';
import { MAYA, THORCHAIN, thorAdapter } from './thorchain.js';

/**
 * Wallet swaps on EVM chains: the customer's own wallet signs the transaction, so funds never
 * leave their control until the swap executes atomically on-chain. Each adapter quotes an exact
 * sell amount and builds the transaction; services/dex.ts checks every built transaction against
 * the adapter's known router addresses before handing it to the browser.
 */

/** Placeholder most APIs use for the chain's native coin. */
export const NATIVE: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const ZERO: Address = '0x0000000000000000000000000000000000000000';
export const isNative = (a: string) => a.toLowerCase() === NATIVE.toLowerCase() || a.toLowerCase() === ZERO;

export interface DexChain {
  network: string;
  chainId: number;
  /** Uniswap v3 QuoterV2, SwapRouter02 and the wrapped native token. Checked on-chain. */
  uniswap: { quoter: Address; router: Address; wrapped: Address };
  kyber: string;
}

export const DEX_CHAINS: Record<string, DexChain> = {
  ethereum: {
    network: 'ethereum',
    chainId: 1,
    kyber: 'ethereum',
    uniswap: { quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', wrapped: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' },
  },
  bsc: {
    network: 'bsc',
    chainId: 56,
    kyber: 'bsc',
    uniswap: { quoter: '0x78D78E420Da98ad378D7799bE8f4AF69033EB077', router: '0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2', wrapped: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c' },
  },
  polygon: {
    network: 'polygon',
    chainId: 137,
    kyber: 'polygon',
    uniswap: { quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', wrapped: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270' },
  },
  arbitrum: {
    network: 'arbitrum',
    chainId: 42161,
    kyber: 'arbitrum',
    uniswap: { quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', wrapped: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1' },
  },
  optimism: {
    network: 'optimism',
    chainId: 10,
    kyber: 'optimism',
    uniswap: { quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', wrapped: '0x4200000000000000000000000000000000000006' },
  },
  base: {
    network: 'base',
    chainId: 8453,
    kyber: 'base',
    uniswap: { quoter: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a', router: '0x2626664c2603336E57B271c5C0b26F421741e481', wrapped: '0x4200000000000000000000000000000000000006' },
  },
  avax: {
    network: 'avax',
    chainId: 43114,
    kyber: 'avalanche',
    uniswap: { quoter: '0xbe0F5544EC67e9B3b2D979aaA43f18Fd87E6257F', router: '0xbb00FF08d01D300023C629E8fFfFcb65A5a578cE', wrapped: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7' },
  },
};

export interface DexToken {
  address: Address;
  decimals: number;
  /** THORChain-style pool asset id for coins on native chains (address is then NATIVE). */
  asset?: string;
}

export interface DexQuoteReq {
  chain: DexChain;
  /** Destination EVM chain; equal to `chain` for a same-chain swap, null for a native chain (BTC, …). */
  toChain: DexChain | null;
  toNetwork: string;
  /** Where the output goes: the taker on EVM, the address the customer entered on other chains. */
  recipient: string | null;
  sell: DexToken;
  buy: DexToken;
  /** Base units. */
  sellAmount: bigint;
  /** Connected wallet, or a placeholder before one is connected. */
  taker: Address;
  slippageBps: number;
  /** USD price of the source chain's native coin, to cost gas and native protocol fees. */
  nativeUsd: number | null;
}

export const isCrossChain = (r: DexQuoteReq) => r.chain.network !== r.toNetwork;

export interface DexQuote {
  buyAmount: bigint;
  /** Everything paid on top of the sell amount: gas plus native protocol fees. */
  gasUsd: number | null;
  /** Seconds until the tokens arrive, for cross-chain routes. */
  etaSeconds?: number | null;
  /** Short description, e.g. "Uniswap v3 · 0.05%" or "via 1inch". */
  route: string | null;
  context: Record<string, unknown>;
}

export interface DexTx {
  to: Address;
  data: Hex;
  value: bigint;
  gas: bigint | null;
  /** Contract the sell token must be approved to (null for native coins). */
  spender: Address | null;
  buyAmount: bigint;
  minBuyAmount: bigint | null;
  /** Native protocol fee the API says is added to `value` (deBridge's fixed fee). */
  extraValue?: bigint;
  /** What to poll for delivery on the destination chain (cross-chain only). */
  trackId?: string | null;
}

export interface DexAdapter {
  id: string;
  name: string;
  /** Same-chain swaps (default true), EVM cross-chain routes and payouts on native chains (default false). */
  sameChain?: boolean;
  crossChain?: boolean;
  nativeDest?: boolean;
  /** Routers / approval targets a built transaction may use. Anything else is refused. */
  contracts(chain: DexChain, ctx: Ctx): Address[] | Promise<Address[]>;
  quote(ctx: Ctx, req: DexQuoteReq): Promise<DexQuote>;
  build(ctx: Ctx, req: DexQuoteReq, quote: DexQuote): Promise<DexTx>;
}

export const big = (v: unknown) => BigInt(String(v ?? '0'));
export const gasUsdOf = (gasUnits: bigint, gasPriceWei: bigint, nativeUsd: number | null) =>
  nativeUsd == null ? null : (Number(gasUnits * gasPriceWei) / 1e18) * nativeUsd;
const minOut = (amount: bigint, slippageBps: number) => (amount * BigInt(10_000 - slippageBps)) / 10_000n;
export const evmClient = (ctx: Ctx, c: DexChain) =>
  createPublicClient({ transport: http(evmRpcUrl(ctx, c.network), { fetchFn: ctx.fetch as typeof fetch, timeout: 8000 }) });
export const unsupported = (id: string, msg: string) => new ProviderError(id, 'unsupported', msg);

// ---------- LI.FI (aggregates 1inch, 0x, Uniswap, Sushi, … and bridges) ----------

interface LifiCost {
  amount?: string;
  amountUSD?: string;
  included?: boolean;
  token?: { address: string };
}
interface LifiQuote {
  tool: string;
  toolDetails?: { name: string };
  estimate: {
    toAmount: string;
    toAmountMin: string;
    approvalAddress: string;
    executionDuration?: number;
    gasCosts?: LifiCost[];
    feeCosts?: LifiCost[];
  };
  transactionRequest: { to: string; data: string; value: string; gasLimit?: string };
}

function lifi(apiKey?: string): DexAdapter {
  const ID = 'lifi';
  const native = (a: Address) => (isNative(a) ? ZERO : a);
  const fetchQuote = (ctx: Ctx, r: DexQuoteReq) => {
    const qs = new URLSearchParams({
      fromChain: String(r.chain.chainId),
      toChain: String(r.toChain!.chainId),
      fromToken: native(r.sell.address),
      toToken: native(r.buy.address),
      fromAmount: r.sellAmount.toString(),
      fromAddress: r.taker,
      slippage: String(r.slippageBps / 10_000),
      integrator: 'zodypay',
    });
    return requestJson<LifiQuote>(ctx.fetch, ID, `https://li.quest/v1/quote?${qs}`, {
      headers: apiKey ? { 'x-lifi-api-key': apiKey } : {},
    });
  };
  // Bridge fees not taken from the swap amount are paid on top, some in the native coin.
  const extraFees = (q: LifiQuote) => (q.estimate.feeCosts ?? []).filter((f) => f.included === false);
  return {
    id: ID,
    name: 'LI.FI',
    crossChain: true,
    contracts: () => ['0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE'],
    async quote(ctx, r) {
      const q = await fetchQuote(ctx, r);
      const gas = q.estimate.gasCosts?.reduce((s, g) => s + Number(g.amountUSD ?? 0), 0) ?? null;
      const fees = extraFees(q).reduce((s, f) => s + Number(f.amountUSD ?? 0), 0);
      return {
        buyAmount: big(q.estimate.toAmount),
        gasUsd: gas == null ? null : gas + fees,
        etaSeconds: isCrossChain(r) ? (q.estimate.executionDuration ?? null) : null,
        route: `via ${q.toolDetails?.name ?? q.tool}`,
        context: {},
      };
    },
    async build(ctx, r) {
      // LI.FI quotes are bound to the sender, so ask again for the connected wallet.
      const q = await fetchQuote(ctx, r);
      const t = q.transactionRequest;
      return {
        to: t.to as Address,
        data: t.data as Hex,
        value: big(t.value),
        gas: t.gasLimit ? big(t.gasLimit) : null,
        spender: isNative(r.sell.address) ? null : (q.estimate.approvalAddress as Address),
        buyAmount: big(q.estimate.toAmount),
        minBuyAmount: big(q.estimate.toAmountMin),
        extraValue: extraFees(q)
          .filter((f) => f.token && isNative(f.token.address))
          .reduce((s, f) => s + big(f.amount), 0n),
        // LI.FI's status API is looked up by the source transaction hash.
        trackId: isCrossChain(r) ? 'tx' : null,
      };
    },
  };
}

// ---------- Relay (cross-chain, solver network) ----------

interface RelayStep {
  id: string;
  kind: string;
  requestId?: string;
  items: { data: { to: string; data: string; value: string; chainId?: number } }[];
}
interface RelayQuote {
  steps: RelayStep[];
  details: { currencyOut: { amount: string }; timeEstimate?: number };
  fees?: { gas?: { amountUsd?: string } };
}

function relay(): DexAdapter {
  const ID = 'relay';
  const native = (a: Address) => (isNative(a) ? ZERO : a);
  const fetchQuote = (ctx: Ctx, r: DexQuoteReq) =>
    requestJson<RelayQuote>(ctx.fetch, ID, 'https://api.relay.link/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        user: r.taker,
        recipient: r.taker,
        originChainId: r.chain.chainId,
        destinationChainId: r.toChain!.chainId,
        originCurrency: native(r.sell.address),
        destinationCurrency: native(r.buy.address),
        amount: r.sellAmount.toString(),
        tradeType: 'EXACT_INPUT',
        slippageTolerance: String(r.slippageBps),
      }),
    });
  return {
    id: ID,
    name: 'Relay',
    sameChain: false,
    crossChain: true,
    contracts: () => ['0x4cd00e387622c35bddb9b4c962c136462338bc31'],
    async quote(ctx, r) {
      const q = await fetchQuote(ctx, r);
      return {
        buyAmount: big(q.details.currencyOut.amount),
        gasUsd: q.fees?.gas?.amountUsd != null ? Number(q.fees.gas.amountUsd) : null,
        etaSeconds: q.details.timeEstimate ?? null,
        route: null,
        context: {},
      };
    },
    async build(ctx, r) {
      const q = await fetchQuote(ctx, r);
      // We only know how to run plain transactions; signature steps (permits) aren't supported.
      if (q.steps.some((s) => s.kind !== 'transaction')) throw unsupported(ID, 'Route needs a signature step');
      const approve = q.steps.find((s) => s.id === 'approve');
      const main = q.steps.filter((s) => s.id !== 'approve');
      if (main.length !== 1 || main[0]!.items.length !== 1) throw unsupported(ID, 'Multi-step route not supported');
      const t = main[0]!.items[0]!.data;
      // approve(spender, amount): the spender is the first argument.
      const spender = approve ? (`0x${approve.items[0]!.data.data.slice(34, 74)}` as Address) : (t.to as Address);
      const out = big(q.details.currencyOut.amount);
      return {
        to: t.to as Address,
        data: t.data as Hex,
        value: big(t.value),
        gas: null,
        spender: isNative(r.sell.address) ? null : spender,
        buyAmount: out,
        minBuyAmount: minOut(out, r.slippageBps),
        trackId: main[0]!.requestId ?? null,
      };
    },
  };
}

// ---------- deBridge DLN (cross-chain, solver network) ----------

interface DebridgeQuote {
  estimation: { dstChainTokenOut: { amount: string } };
  order?: { approximateFulfillmentDelay?: number };
  fixFee?: string;
  tx?: { to: string; data: string; value: string };
  orderId?: string;
}

function debridge(): DexAdapter {
  const ID = 'debridge';
  const BASE = 'https://dln.debridge.finance/v1.0/dln/order';
  const native = (a: Address) => (isNative(a) ? ZERO : a);
  const params = (r: DexQuoteReq) => ({
    srcChainId: String(r.chain.chainId),
    srcChainTokenIn: native(r.sell.address),
    srcChainTokenInAmount: r.sellAmount.toString(),
    dstChainId: String(r.toChain!.chainId),
    dstChainTokenOut: native(r.buy.address),
    dstChainTokenOutAmount: 'auto',
    // Costs come out of the payout, so the customer sends exactly what they entered.
    prependOperatingExpenses: 'false',
  });
  const fee = (q: DebridgeQuote, r: DexQuoteReq) =>
    q.fixFee && r.nativeUsd != null ? (Number(big(q.fixFee)) / 1e18) * r.nativeUsd : null;
  return {
    id: ID,
    name: 'deBridge',
    sameChain: false,
    crossChain: true,
    contracts: () => ['0xeF4fB24aD0916217251F553c0596F8Edc630EB66', '0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251'],
    async quote(ctx, r) {
      const q = await requestJson<DebridgeQuote>(ctx.fetch, ID, `${BASE}/quote?${new URLSearchParams(params(r))}`);
      return {
        buyAmount: big(q.estimation.dstChainTokenOut.amount),
        gasUsd: fee(q, r),
        etaSeconds: q.order?.approximateFulfillmentDelay ?? null,
        route: 'DLN',
        context: {},
      };
    },
    async build(ctx, r) {
      const qs = new URLSearchParams({
        ...params(r),
        dstChainTokenOutRecipient: r.taker,
        srcChainOrderAuthorityAddress: r.taker,
        dstChainOrderAuthorityAddress: r.taker,
      });
      const q = await requestJson<DebridgeQuote>(ctx.fetch, ID, `${BASE}/create-tx?${qs}`);
      if (!q.tx) throw unsupported(ID, 'No transaction returned');
      const out = big(q.estimation.dstChainTokenOut.amount);
      return {
        to: q.tx.to as Address,
        data: q.tx.data as Hex,
        value: big(q.tx.value),
        gas: null,
        spender: isNative(r.sell.address) ? null : (q.tx.to as Address),
        buyAmount: out,
        minBuyAmount: out,
        extraValue: q.fixFee ? big(q.fixFee) : 0n,
        trackId: q.orderId ?? null,
      };
    },
  };
}

// ---------- KyberSwap aggregator ----------

interface KyberRoutes {
  data: { routeSummary: { amountOut: string; gasUsd?: string } & Record<string, unknown>; routerAddress: string };
}
interface KyberBuild {
  data: { data: string; routerAddress: string; transactionValue: string; gas?: string; amountOut: string };
}

function kyber(): DexAdapter {
  const ID = 'kyberswap';
  const base = (c: DexChain) => `https://aggregator-api.kyberswap.com/${c.kyber}/api/v1`;
  const headers = { 'x-client-id': 'zodypay' };
  return {
    id: ID,
    name: 'KyberSwap',
    contracts: () => ['0x6131B5fae19EA4f9D964eAc0408E4408b66337b5'],
    async quote(ctx, r) {
      const qs = new URLSearchParams({ tokenIn: r.sell.address, tokenOut: r.buy.address, amountIn: r.sellAmount.toString() });
      const res = await requestJson<KyberRoutes>(ctx.fetch, ID, `${base(r.chain)}/routes?${qs}`, { headers });
      if (!res.data?.routeSummary) throw unsupported(ID, 'No route');
      const s = res.data.routeSummary;
      return { buyAmount: big(s.amountOut), gasUsd: s.gasUsd ? Number(s.gasUsd) : null, route: null, context: { routeSummary: s } };
    },
    async build(ctx, r, q) {
      const res = await requestJson<KyberBuild>(ctx.fetch, ID, `${base(r.chain)}/route/build`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ routeSummary: q.context.routeSummary, sender: r.taker, recipient: r.taker, slippageTolerance: r.slippageBps }),
      });
      const d = res.data;
      const out = big(d.amountOut);
      return {
        to: d.routerAddress as Address,
        data: d.data as Hex,
        value: big(d.transactionValue),
        gas: d.gas ? big(d.gas) : null,
        spender: isNative(r.sell.address) ? null : (d.routerAddress as Address),
        buyAmount: out,
        minBuyAmount: minOut(out, r.slippageBps),
      };
    },
  };
}

// ---------- Velora (formerly ParaSwap) ----------

interface VeloraPrice {
  priceRoute: { destAmount: string; gasCostUSD?: string; tokenTransferProxy: string; bestRoute?: { swaps?: { swapExchanges?: { exchange: string }[] }[] }[] } & Record<
    string,
    unknown
  >;
}
interface VeloraTx {
  to: string;
  data: string;
  value: string;
  gas?: string;
}

function velora(): DexAdapter {
  const ID = 'velora';
  return {
    id: ID,
    name: 'Velora (ParaSwap)',
    contracts: () => ['0x6a000f20005980200259b80c5102003040001068'],
    async quote(ctx, r) {
      const qs = new URLSearchParams({
        srcToken: r.sell.address,
        destToken: r.buy.address,
        amount: r.sellAmount.toString(),
        srcDecimals: String(r.sell.decimals),
        destDecimals: String(r.buy.decimals),
        side: 'SELL',
        network: String(r.chain.chainId),
        version: '6.2',
      });
      const { priceRoute } = await requestJson<VeloraPrice>(ctx.fetch, ID, `https://api.paraswap.io/prices?${qs}`);
      const dexes = [...new Set(priceRoute.bestRoute?.flatMap((b) => b.swaps?.flatMap((s) => s.swapExchanges?.map((x) => x.exchange) ?? []) ?? []))];
      return {
        buyAmount: big(priceRoute.destAmount),
        gasUsd: priceRoute.gasCostUSD ? Number(priceRoute.gasCostUSD) : null,
        route: dexes.length ? `via ${dexes.slice(0, 2).join(', ')}${dexes.length > 2 ? ` +${dexes.length - 2}` : ''}` : null,
        context: { priceRoute },
      };
    },
    async build(ctx, r, q) {
      const priceRoute = q.context.priceRoute as VeloraPrice['priceRoute'];
      // ignoreChecks: the approval is sent after this is built, so balance/allowance checks would fail.
      const t = await requestJson<VeloraTx>(ctx.fetch, ID, `https://api.paraswap.io/transactions/${r.chain.chainId}?ignoreChecks=true`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          srcToken: r.sell.address,
          destToken: r.buy.address,
          srcAmount: r.sellAmount.toString(),
          slippage: r.slippageBps,
          priceRoute,
          userAddress: r.taker,
          srcDecimals: r.sell.decimals,
          destDecimals: r.buy.decimals,
        }),
      });
      return {
        to: t.to as Address,
        data: t.data as Hex,
        value: big(t.value),
        gas: t.gas ? big(t.gas) : null,
        spender: isNative(r.sell.address) ? null : (priceRoute.tokenTransferProxy as Address),
        buyAmount: q.buyAmount,
        minBuyAmount: minOut(q.buyAmount, r.slippageBps),
      };
    },
  };
}

// ---------- Uniswap v3, straight from its on-chain contracts (no API key) ----------

const QUOTER_ABI = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
  'function quoteExactInput(bytes path,uint256 amountIn) returns (uint256 amountOut,uint160[] sqrtPriceX96AfterList,uint32[] initializedTicksCrossedList,uint256 gasEstimate)',
]);
const ROUTER_ABI = parseAbi([
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256)',
  'function exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum) params) payable returns (uint256)',
  'function unwrapWETH9(uint256 amountMinimum,address recipient) payable',
  'function multicall(uint256 deadline,bytes[] data) payable returns (bytes[])',
]);
const FEES = [100, 500, 3000, 10000];
/** SwapRouter02 keeps the output itself when told to send to this address, so it can unwrap it. */
const ADDRESS_THIS: Address = '0x0000000000000000000000000000000000000002';
/** Router overhead on top of the quoter's pool gas estimate. */
const ROUTER_GAS = 60_000n;

function uniswap(): DexAdapter {
  const ID = 'uniswap';
  const client = (ctx: Ctx, c: DexChain) =>
    createPublicClient({ transport: http(evmRpcUrl(ctx, c.network), { fetchFn: ctx.fetch as typeof fetch, timeout: 8000 }) });
  return {
    id: ID,
    name: 'Uniswap',
    contracts: (c) => [c.uniswap.router],
    async quote(ctx, r) {
      const { quoter, wrapped } = r.chain.uniswap;
      const tokenIn = isNative(r.sell.address) ? wrapped : r.sell.address;
      const tokenOut = isNative(r.buy.address) ? wrapped : r.buy.address;
      if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) throw unsupported(ID, 'Wrapping is not a swap');
      const pc = client(ctx, r.chain);
      type Cand = { amountOut: bigint; gas: bigint; path: { fee: number; token: Address }[] };
      const single = FEES.map(async (fee): Promise<Cand> => {
        const { result } = await pc.simulateContract({
          address: quoter,
          abi: QUOTER_ABI,
          functionName: 'quoteExactInputSingle',
          args: [{ tokenIn, tokenOut, amountIn: r.sellAmount, fee, sqrtPriceLimitX96: 0n }],
        });
        return { amountOut: result[0], gas: result[3], path: [{ fee, token: tokenOut }] };
      });
      // Two hops through the wrapped native coin cover most pairs without a direct pool.
      const hops =
        tokenIn.toLowerCase() === wrapped.toLowerCase() || tokenOut.toLowerCase() === wrapped.toLowerCase()
          ? []
          : [500, 3000].flatMap((f1) =>
              [500, 3000].map(async (f2): Promise<Cand> => {
                const path = encodePacked(['address', 'uint24', 'address', 'uint24', 'address'], [tokenIn, f1, wrapped, f2, tokenOut]);
                const { result } = await pc.simulateContract({ address: quoter, abi: QUOTER_ABI, functionName: 'quoteExactInput', args: [path, r.sellAmount] });
                return { amountOut: result[0], gas: result[3], path: [{ fee: f1, token: wrapped }, { fee: f2, token: tokenOut }] };
              }),
            );
      const results = await Promise.allSettled([...single, ...hops]);
      const ok = results.flatMap((x) => (x.status === 'fulfilled' && x.value.amountOut > 0n ? [x.value] : []));
      if (!ok.length) {
        const failed = results.find((x): x is PromiseRejectedResult => x.status === 'rejected');
        // Every pool reverting just means there is no liquidity; a network error is an outage.
        if (failed && /fetch|timeout|HTTP/i.test(String(failed.reason))) throw new ProviderError(ID, 'unavailable', String(failed.reason).slice(0, 200));
        throw unsupported(ID, 'No Uniswap v3 pool for this pair');
      }
      const best = ok.reduce((a, b) => (b.amountOut > a.amountOut ? b : a));
      const gasPrice = await pc.getGasPrice().catch(() => null);
      const gas = best.gas + ROUTER_GAS;
      return {
        buyAmount: best.amountOut,
        gasUsd: gasPrice ? gasUsdOf(gas, gasPrice, r.nativeUsd) : null,
        route: `Uniswap v3 · ${best.path.map((p) => `${p.fee / 10_000}%`).join(' → ')}`,
        context: { tokenIn, path: best.path.map((p) => ({ fee: p.fee, token: p.token })), gas: gas.toString() },
      };
    },
    async build(_ctx, r, q) {
      const { router } = r.chain.uniswap;
      const path = q.context.path as { fee: number; token: Address }[];
      const tokenIn = q.context.tokenIn as Address;
      const min = minOut(q.buyAmount, r.slippageBps);
      const unwrap = isNative(r.buy.address);
      const recipient = unwrap ? ADDRESS_THIS : r.taker;
      const swap =
        path.length === 1
          ? encodeFunctionData({
              abi: ROUTER_ABI,
              functionName: 'exactInputSingle',
              args: [{ tokenIn, tokenOut: path[0]!.token, fee: path[0]!.fee, recipient, amountIn: r.sellAmount, amountOutMinimum: min, sqrtPriceLimitX96: 0n }],
            })
          : encodeFunctionData({
              abi: ROUTER_ABI,
              functionName: 'exactInput',
              args: [
                {
                  path: encodePacked(
                    ['address', ...path.flatMap(() => ['uint24', 'address'] as const)],
                    [tokenIn, ...path.flatMap((p) => [p.fee, p.token] as const)],
                  ),
                  recipient,
                  amountIn: r.sellAmount,
                  amountOutMinimum: min,
                },
              ],
            });
      const calls: Hex[] = [swap];
      if (unwrap) calls.push(encodeFunctionData({ abi: ROUTER_ABI, functionName: 'unwrapWETH9', args: [min, r.taker] }));
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 20 * 60);
      return {
        to: router,
        data: encodeFunctionData({ abi: ROUTER_ABI, functionName: 'multicall', args: [deadline, calls] }),
        // Native in: the router wraps the attached value itself.
        value: isNative(r.sell.address) ? r.sellAmount : 0n,
        gas: (big(q.context.gas) * 13n) / 10n,
        spender: isNative(r.sell.address) ? null : router,
        buyAmount: q.buyAmount,
        minBuyAmount: min,
      };
    },
  };
}

// ---------- 0x Swap API v2 (key required) ----------

interface ZeroXQuote {
  liquidityAvailable?: boolean;
  buyAmount: string;
  minBuyAmount?: string;
  totalNetworkFee?: string | null;
  issues?: { allowance?: { spender: string } | null };
  transaction?: { to: string; data: string; value: string; gas?: string | null };
  route?: { fills?: { source: string }[] };
}

function zeroX(apiKey: string): DexAdapter {
  const ID = 'zerox';
  const call = (ctx: Ctx, r: DexQuoteReq, endpoint: 'price' | 'quote') => {
    const qs = new URLSearchParams({
      chainId: String(r.chain.chainId),
      sellToken: r.sell.address,
      buyToken: r.buy.address,
      sellAmount: r.sellAmount.toString(),
      taker: r.taker,
      slippageBps: String(r.slippageBps),
    });
    return requestJson<ZeroXQuote>(ctx.fetch, ID, `https://api.0x.org/swap/allowance-holder/${endpoint}?${qs}`, {
      headers: { '0x-api-key': apiKey, '0x-version': 'v2' },
    });
  };
  return {
    id: ID,
    name: '0x',
    // AllowanceHolder (Cancun chains) and its Shanghai-chain twin.
    contracts: () => ['0x0000000000001fF3684f28c67538d4D072C22734', '0x0000000000005E88410CcDFaDe4a5EfaE4b49562'],
    async quote(ctx, r) {
      const q = await call(ctx, r, 'price');
      if (q.liquidityAvailable === false) throw unsupported(ID, 'No liquidity');
      const fee = q.totalNetworkFee ? big(q.totalNetworkFee) : null;
      const sources = [...new Set(q.route?.fills?.map((f) => f.source) ?? [])];
      return {
        buyAmount: big(q.buyAmount),
        gasUsd: fee != null && r.nativeUsd != null ? (Number(fee) / 1e18) * r.nativeUsd : null,
        route: sources.length ? `via ${sources.slice(0, 2).join(', ')}` : null,
        context: {},
      };
    },
    async build(ctx, r) {
      const q = await call(ctx, r, 'quote');
      if (!q.transaction) throw unsupported(ID, 'No transaction returned');
      return {
        to: q.transaction.to as Address,
        data: q.transaction.data as Hex,
        value: big(q.transaction.value),
        gas: q.transaction.gas ? big(q.transaction.gas) : null,
        spender: isNative(r.sell.address) ? null : ((q.issues?.allowance?.spender ?? q.transaction.to) as Address),
        buyAmount: big(q.buyAmount),
        minBuyAmount: q.minBuyAmount ? big(q.minBuyAmount) : minOut(big(q.buyAmount), r.slippageBps),
      };
    },
  };
}

// ---------- 1inch Swap API v6 (key required) ----------

interface OneInchQuote {
  dstAmount: string;
  gas?: number;
}
interface OneInchSwap {
  dstAmount: string;
  tx: { to: string; data: string; value: string; gas?: number };
}

function oneInch(apiKey: string): DexAdapter {
  const ID = 'oneinch';
  const ROUTER: Address = '0x111111125421cA6dc452d289314280a0f8842A65';
  const headers = { authorization: `Bearer ${apiKey}` };
  const pc = (ctx: Ctx, c: DexChain) => createPublicClient({ transport: http(evmRpcUrl(ctx, c.network), { fetchFn: ctx.fetch as typeof fetch, timeout: 8000 }) });
  return {
    id: ID,
    name: '1inch',
    contracts: () => [ROUTER],
    async quote(ctx, r) {
      const qs = new URLSearchParams({ src: r.sell.address, dst: r.buy.address, amount: r.sellAmount.toString(), includeGas: 'true' });
      const q = await requestJson<OneInchQuote>(ctx.fetch, ID, `https://api.1inch.dev/swap/v6.0/${r.chain.chainId}/quote?${qs}`, { headers });
      const gasPrice = q.gas ? await pc(ctx, r.chain).getGasPrice().catch(() => null) : null;
      return { buyAmount: big(q.dstAmount), gasUsd: q.gas && gasPrice ? gasUsdOf(BigInt(q.gas), gasPrice, r.nativeUsd) : null, route: null, context: {} };
    },
    async build(ctx, r) {
      const qs = new URLSearchParams({
        src: r.sell.address,
        dst: r.buy.address,
        amount: r.sellAmount.toString(),
        from: r.taker,
        origin: r.taker,
        slippage: String(r.slippageBps / 100),
        disableEstimate: 'true',
      });
      const s = await requestJson<OneInchSwap>(ctx.fetch, ID, `https://api.1inch.dev/swap/v6.0/${r.chain.chainId}/swap?${qs}`, { headers });
      const out = big(s.dstAmount);
      return {
        to: s.tx.to as Address,
        data: s.tx.data as Hex,
        value: big(s.tx.value),
        gas: s.tx.gas ? BigInt(s.tx.gas) : null,
        spender: isNative(r.sell.address) ? null : ROUTER,
        buyAmount: out,
        minBuyAmount: minOut(out, r.slippageBps),
      };
    },
  };
}

/** Keyless adapters always run; 0x and 1inch turn on when their API keys are set. */
export function dexAdapters(config: {
  LIFI_API_KEY?: string;
  ZEROX_API_KEY?: string;
  ONEINCH_API_KEY?: string;
  THORNODE_URL: string;
  MAYANODE_URL: string;
}): DexAdapter[] {
  return [
    uniswap(),
    lifi(config.LIFI_API_KEY),
    kyber(),
    velora(),
    relay(),
    debridge(),
    thorAdapter({ ...THORCHAIN, node: config.THORNODE_URL }),
    thorAdapter({ ...MAYA, node: config.MAYANODE_URL }),
    ...(config.ZEROX_API_KEY ? [zeroX(config.ZEROX_API_KEY)] : []),
    ...(config.ONEINCH_API_KEY ? [oneInch(config.ONEINCH_API_KEY)] : []),
  ];
}
