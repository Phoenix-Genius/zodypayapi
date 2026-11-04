import { randomToken } from '../lib/ids.js';
import { Decimal, fmt } from '../lib/money.js';
import type { AssetRef, SwapState } from './types.js';

/** `swaps.deposit_network` of a card or bank payment: the customer pays fiat, not a coin. */
export const FIAT_NETWORK = 'fiat';

export interface FiatEstimateRequest {
  fiatCurrency: string;
  to: AssetRef;
  /** Crypto the merchant should receive. */
  settleAmount: string;
  /** What the customer roughly pays in `fiatCurrency`. Only the simulated provider uses it. */
  approxFiat: string;
  userIp: string;
}

export interface FiatOrderRequest {
  fiatCurrency: string;
  fiatAmount: string;
  to: AssetRef;
  settleAddress: string;
  settleMemo: string | null;
  settleAmount: string;
  /** Page the customer returns to after the provider's checkout. */
  returnUrl: string;
  externalId: string;
  userIp: string;
}

export interface FiatOrder {
  providerOrderId: string;
  providerToken: string | null;
  /** Hosted page where the customer pays by card or bank. */
  checkoutUrl: string;
  providerStatus: string;
  raw: unknown;
}

/** A fiat on-ramp: the customer pays the provider, who sends crypto straight to the merchant's wallet. */
export interface FiatProvider {
  id: string;
  name: string;
  trackingUrl(providerOrderId: string): string | null;
  currencies(): Promise<string[]>;
  supports(to: AssetRef): Promise<boolean>;
  /** Fiat needed for the merchant to receive `settleAmount`. An estimate: on-ramp rates aren't locked. */
  estimate(req: FiatEstimateRequest): Promise<string>;
  createOrder(req: FiatOrderRequest): Promise<FiatOrder>;
  getSwap(ref: { providerOrderId: string; providerToken: string | null }): Promise<SwapState>;
}

/** Test mode: walks the on-ramp lifecycle by elapsed time, with no real checkout or money. */
export function createMockFiatProvider(opts: { stageSeconds: number }): FiatProvider {
  return {
    id: 'mock-fiat',
    name: 'MockRamp',
    trackingUrl: () => null,
    currencies: async () => ['USD', 'EUR', 'GBP'],
    supports: async () => true,
    estimate: async ({ approxFiat }) => fmt(new Decimal(approxFiat).mul(1.02)),
    async createOrder({ settleAmount, returnUrl }) {
      return {
        providerOrderId: `mockfiat_${Date.now()}_${randomToken(8)}`,
        providerToken: settleAmount,
        checkoutUrl: returnUrl,
        providerStatus: 'waiting_for_deposit',
        raw: { simulated: true },
      };
    },
    async getSwap({ providerOrderId, providerToken }) {
      const created = Number(providerOrderId.split('_')[1]);
      const elapsed = (Date.now() - created) / 1000;
      const stage = opts.stageSeconds <= 0 ? 2 : Math.floor(elapsed / opts.stageSeconds);
      const base = { depositTxHash: null, settleTxHash: null, settledAmount: null, raw: { elapsed } };
      if (stage === 0) return { ...base, status: 'AWAITING_DEPOSIT', providerStatus: 'waiting_for_deposit' };
      if (stage === 1) return { ...base, status: 'EXCHANGING', providerStatus: 'exchanging' };
      return {
        ...base,
        status: 'SETTLED',
        providerStatus: 'finished',
        settleTxHash: `0xmockfiat${providerOrderId.slice(-8)}`,
        settledAmount: providerToken,
      };
    },
  };
}
