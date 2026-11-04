import type { SwapStatus } from '../db/schema.js';
import { Decimal, fmt } from '../lib/money.js';
import type { FiatProvider } from './fiat.js';
import { requestJson, type FetchFn } from './http.js';
import { ProviderError, type AssetRef, type SwapState } from './types.js';

const ID = 'guardarian';
const CATALOG_TTL_MS = 3600_000;

/** Our network ids to Guardarian's. Networks missing here are not offered. */
const NETWORKS: Record<string, string> = {
  bitcoin: 'BTC',
  ethereum: 'ETH',
  tron: 'TRX',
  bsc: 'BSC',
  solana: 'SOL',
  polygon: 'MATIC',
  arbitrum: 'ARBITRUM',
  optimism: 'OP',
  base: 'BASE',
  avax: 'AVAXC',
  litecoin: 'LTC',
  dogecoin: 'DOGE',
  bitcoincash: 'BCH',
  ripple: 'XRP',
  ton: 'TON',
  cardano: 'ADA',
  zksyncera: 'ZKSYNC',
};

const STATUSES: Record<string, SwapStatus> = {
  new: 'AWAITING_DEPOSIT',
  waiting_for_customer: 'AWAITING_DEPOSIT',
  waiting_for_deposit: 'AWAITING_DEPOSIT',
  exchanging: 'EXCHANGING',
  sending: 'EXCHANGING',
  on_hold: 'ON_HOLD',
  finished: 'SETTLED',
  failed: 'FAILED',
  expired: 'EXPIRED',
  cancelled: 'EXPIRED',
  refunded: 'REFUNDED',
};

interface Transaction {
  id: number;
  status: string;
  to_currency?: string | null;
  to_amount?: number | string | null;
  output_hash?: string | null;
  payout?: { address?: string | null } | null;
  customer_payout_address_changeable?: boolean | null;
  redirect_url?: string | null;
}

interface Currency {
  ticker: string;
  networks?: { network: string }[];
}

/** EVM addresses are case-insensitive; everything else must match exactly. */
const sameAddress = (a: string, b: string) => (a.startsWith('0x') ? a.toLowerCase() === b.toLowerCase() : a === b);

export function createGuardarianProvider(opts: { apiKey: string; baseUrl: string; fetch: FetchFn }): FiatProvider {
  let catalog: { at: number; fiat: string[]; crypto: Set<string> } | null = null;
  const headers = (userIp?: string) => ({
    'content-type': 'application/json',
    'x-api-key': opts.apiKey,
    ...(userIp ? { 'x-forwarded-for': userIp } : {}),
  });
  const get = <T>(path: string, userIp?: string) =>
    requestJson<T>(opts.fetch, ID, `${opts.baseUrl}${path}`, { headers: headers(userIp), timeoutMs: 15_000 });

  async function loadCatalog() {
    if (catalog && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog;
    const [fiat, crypto] = await Promise.all([
      get<Currency[]>('/v1/currencies/fiat?available=true'),
      get<Currency[]>('/v1/currencies/crypto?available=true'),
    ]);
    catalog = {
      at: Date.now(),
      fiat: fiat.map((c) => c.ticker),
      crypto: new Set(crypto.flatMap((c) => (c.networks ?? []).map((n) => `${c.ticker}:${n.network}`))),
    };
    return catalog;
  }

  function network(to: AssetRef): string {
    const n = NETWORKS[to.network];
    if (!n) throw new ProviderError(ID, 'unsupported', `Network ${to.network} is not supported`);
    return n;
  }

  return {
    id: ID,
    name: 'Guardarian',
    trackingUrl: () => null,

    currencies: async () => (await loadCatalog()).fiat,

    async supports(to) {
      const n = NETWORKS[to.network];
      return !!n && (await loadCatalog()).crypto.has(`${to.coin}:${n}`);
    },

    async estimate({ fiatCurrency, to, settleAmount, userIp }) {
      const q = new URLSearchParams({
        from_currency: fiatCurrency,
        to_currency: to.coin,
        to_network: network(to),
        to_amount: settleAmount,
        type: 'reverse',
      });
      const res = await get<{ value?: string | number | null }>(`/v1/estimate?${q}`, userIp);
      if (res.value == null || !new Decimal(res.value).gt(0)) throw new ProviderError(ID, 'unavailable', 'Empty estimate');
      return fmt(res.value);
    },

    async createOrder(req) {
      const tx = await requestJson<Transaction>(opts.fetch, ID, `${opts.baseUrl}/v1/transaction`, {
        method: 'POST',
        headers: headers(req.userIp),
        timeoutMs: 15_000,
        body: JSON.stringify({
          from_amount: Number(req.fiatAmount),
          from_currency: req.fiatCurrency,
          to_currency: req.to.coin,
          to_network: network(req.to),
          payout_info: {
            payout_address: req.settleAddress,
            ...(req.settleMemo ? { extra_id: req.settleMemo } : {}),
            skip_choose_payout_address: true,
          },
          redirects: { successful: req.returnUrl, cancelled: req.returnUrl, failed: req.returnUrl },
          external_partner_link_id: req.externalId,
        }),
      });
      // The customer pays here, so they must not be able to send the crypto to themselves.
      if (tx.customer_payout_address_changeable !== false || !tx.payout?.address || !sameAddress(tx.payout.address, req.settleAddress)) {
        throw new ProviderError(ID, 'rejected', 'Payout address is not locked; the partner account needs allow_preset_payout_address');
      }
      if (!tx.redirect_url) throw new ProviderError(ID, 'unavailable', 'Missing checkout URL');
      return {
        providerOrderId: String(tx.id),
        providerToken: JSON.stringify({ address: req.settleAddress, coin: req.to.coin }),
        checkoutUrl: tx.redirect_url,
        providerStatus: tx.status,
        raw: { id: tx.id, status: tx.status },
      };
    },

    async getSwap({ providerOrderId, providerToken }): Promise<SwapState> {
      const tx = await get<Transaction>(`/v1/transaction/${encodeURIComponent(providerOrderId)}`);
      const status = STATUSES[tx.status];
      if (!status) throw new ProviderError(ID, 'unavailable', `Unknown status ${tx.status}`);
      const base = { depositTxHash: null, settleTxHash: tx.output_hash ?? null, settledAmount: null, raw: { id: tx.id, status: tx.status } };
      if (status !== 'SETTLED') return { ...base, status, providerStatus: tx.status };

      // A payment only counts as paid once the right coin reached the merchant's own wallet.
      const expected = JSON.parse(providerToken ?? '{}') as { address?: string; coin?: string };
      const delivered =
        !!expected.address && !!tx.payout?.address && sameAddress(tx.payout.address, expected.address) && tx.to_currency === expected.coin;
      if (!delivered) return { ...base, status: 'ON_HOLD', providerStatus: 'payout_mismatch' };
      if (tx.to_amount == null) return { ...base, status: 'EXCHANGING', providerStatus: 'finished_without_amount' };
      return { ...base, status, providerStatus: tx.status, settledAmount: fmt(tx.to_amount) };
    },
  };
}
