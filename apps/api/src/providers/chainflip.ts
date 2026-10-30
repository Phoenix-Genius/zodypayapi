import { SwapSDK, type Quote as CfQuote, type SwapStatusResponseV2 } from '@chainflip/sdk/swap';
import type { SwapStatus } from '../db/schema.js';
import { Decimal, fmt } from '../lib/money.js';
import { ProviderError, type AssetRef, type ProviderAsset, type SwapProvider, type SwapState } from './types.js';

// Chainflip: a decentralised cross-chain AMM. A deposit channel is a plain address (no memo), so it
// fits the Instant tab. Without a broker account the official SDK opens channels through
// Chainflip's own public backend. Rates are market rates protected by a minimum price
// (fill-or-kill), so it only answers float-rate requests, and it always needs a refund address.
const ID = 'chainflip';

const CHAINS: Record<string, string> = { Ethereum: 'ethereum', Bitcoin: 'bitcoin', Arbitrum: 'arbitrum', Solana: 'solana', Tron: 'tron' };
const toCf = Object.fromEntries(Object.entries(CHAINS).map(([k, v]) => [v, k]));

interface CfAsset {
  chain: string;
  asset: string;
  symbol: string;
  decimals: number;
  name?: string;
  minimumSwapAmount: string;
}

const STATE: Record<SwapStatusResponseV2['state'], SwapStatus> = {
  WAITING: 'AWAITING_DEPOSIT',
  RECEIVING: 'CONFIRMING',
  SWAPPING: 'EXCHANGING',
  SENDING: 'EXCHANGING',
  SENT: 'EXCHANGING',
  COMPLETED: 'SETTLED',
  FAILED: 'FAILED',
};

export function createChainflipProvider(opts: { slippagePercent?: number } = {}): SwapProvider {
  const sdk = new SwapSDK({ network: 'mainnet' });
  let cache: { at: number; list: CfAsset[] } | null = null;
  const assets = async (): Promise<CfAsset[]> => {
    if (cache && Date.now() - cache.at < 3600_000) return cache.list;
    try {
      cache = { at: Date.now(), list: (await sdk.getAssets()) as unknown as CfAsset[] };
    } catch (err) {
      throw new ProviderError(ID, 'unavailable', String(err));
    }
    return cache.list;
  };
  const find = async (a: AssetRef) => {
    const hit = (await assets()).find((x) => x.symbol.toUpperCase() === a.coin && CHAINS[x.chain] === a.network);
    if (!hit) throw new ProviderError(ID, 'unsupported', `${a.coin}/${a.network} not supported`);
    return hit;
  };
  const units = (amount: string, decimals: number) => new Decimal(amount).mul(new Decimal(10).pow(decimals)).toFixed(0, Decimal.ROUND_DOWN);
  const human = (base: string, decimals: number) => fmt(new Decimal(base).div(new Decimal(10).pow(decimals)));

  return {
    id: ID,
    name: 'Chainflip',
    supportsFloat: true,
    trackingUrl: (id) => `https://scan.chainflip.io/channels/${id}`,

    async listAssets() {
      return (await assets()).flatMap((a): ProviderAsset[] =>
        CHAINS[a.chain] ? [{ coin: a.symbol.toUpperCase(), network: CHAINS[a.chain]!, name: a.name ?? a.symbol, hasMemo: false, canDeposit: true, canSettle: true }] : [],
      );
    },

    async quote({ from, to, depositAmount, float }) {
      if (!depositAmount) throw new ProviderError(ID, 'unsupported', 'Only quotes an amount sent');
      if (!float) throw new ProviderError(ID, 'unsupported', 'Market rate only — switch to Float rate');
      const [src, dst] = await Promise.all([find(from), find(to)]);
      const amount = units(depositAmount, src.decimals);
      if (BigInt(amount) < BigInt(src.minimumSwapAmount)) {
        const min = human(src.minimumSwapAmount, src.decimals);
        throw new ProviderError(ID, 'unsupported', `Minimum is ${min} ${from.coin}`, { min });
      }
      let res;
      try {
        res = await sdk.getQuoteV2({ srcChain: toCf[from.network]!, srcAsset: src.asset, destChain: toCf[to.network]!, destAsset: dst.asset, amount } as never);
      } catch (err) {
        const msg = String((err as Error).message ?? err);
        throw new ProviderError(ID, /fetch|timeout|ECONN|5\d\d/i.test(msg) ? 'unavailable' : 'unsupported', msg.slice(0, 200));
      }
      // REGULAR swaps in one go; DCA splits big swaps over time, which doesn't fit a quote page.
      const q = res.quotes.find((x: CfQuote) => x.type === 'REGULAR');
      if (!q) throw new ProviderError(ID, 'unsupported', 'No quote');
      const settle = human(q.egressAmount, dst.decimals);
      return {
        provider: ID,
        from,
        to,
        depositAmount,
        settleAmount: settle,
        rate: fmt(new Decimal(settle).div(depositAmount).toDecimalPlaces(12)),
        // Chainflip quotes aren't reserved; this is how long ZodyPay lets the customer act on it.
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        etaMinutes: q.estimatedDurationSeconds ? Math.max(1, Math.round(q.estimatedDurationSeconds / 60)) : null,
        float: true,
        context: { quote: JSON.stringify(q), dstDecimals: String(dst.decimals) },
      };
    },

    async createSwap({ quote, settleAddress, refundAddress }) {
      if (!refundAddress) throw new ProviderError(ID, 'rejected', 'Chainflip needs a refund address, used if the price moves past the limit');
      const q = JSON.parse(quote.context.quote!) as CfQuote;
      let r;
      try {
        r = await sdk.requestDepositAddressV2({
          quote: q,
          destAddress: settleAddress,
          fillOrKillParams: {
            refundAddress,
            slippageTolerancePercent: q.recommendedSlippageTolerancePercent ?? opts.slippagePercent ?? 1,
            retryDurationBlocks: 100,
          },
        });
      } catch (err) {
        throw new ProviderError(ID, 'rejected', String((err as Error).message ?? err).slice(0, 300));
      }
      return {
        providerOrderId: r.depositChannelId,
        providerToken: quote.context.dstDecimals ?? null,
        depositAddress: r.depositAddress,
        depositMemo: null,
        depositAmount: quote.depositAmount,
        settleAmount: quote.settleAmount,
        expiresAt: new Date(r.estimatedDepositChannelExpiryTime ?? Date.now() + 3600_000).toISOString(),
        providerStatus: 'WAITING',
        raw: { depositChannelId: r.depositChannelId, depositAddress: r.depositAddress },
      };
    },

    async getSwap({ providerOrderId, providerToken }): Promise<SwapState> {
      let s: SwapStatusResponseV2;
      try {
        s = await sdk.getStatusV2({ id: providerOrderId });
      } catch (err) {
        throw new ProviderError(ID, 'unavailable', String(err));
      }
      const x = s as unknown as {
        deposit?: { txRef?: string };
        swapEgress?: { amount: string; txRef?: string };
        refundEgress?: { amount: string; txRef?: string };
      };
      let status = STATE[s.state] ?? 'EXCHANGING';
      // A completed channel that only paid a refund means the price limit was hit.
      if (s.state === 'COMPLETED' && !x.swapEgress && x.refundEgress) status = 'REFUNDED';
      if (s.state === 'FAILED' && x.refundEgress) status = 'REFUNDED';
      const decimals = Number(providerToken ?? 0);
      return {
        status,
        providerStatus: s.state,
        depositTxHash: x.deposit?.txRef ?? null,
        settleTxHash: x.swapEgress?.txRef ?? x.refundEgress?.txRef ?? null,
        settledAmount: status === 'SETTLED' && x.swapEgress ? human(x.swapEgress.amount, decimals) : null,
        raw: s,
      };
    },
  };
}
