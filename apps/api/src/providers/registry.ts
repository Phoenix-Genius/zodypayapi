import type { Config } from '../config.js';
import type { Mode } from '../db/schema.js';
import { createChainflipProvider } from './chainflip.js';
import { createChangeNowProvider } from './changenow.js';
import { createMockFiatProvider, type FiatProvider } from './fiat.js';
import { createFixedFloatProvider } from './fixedfloat.js';
import { createGuardarianProvider } from './guardarian.js';
import type { FetchFn } from './http.js';
import { createMockProvider } from './mock.js';
import { createSideShiftProvider } from './sideshift.js';
import type { SwapProvider } from './types.js';

export interface ProviderRegistry {
  forMode(mode: Mode): SwapProvider[];
  get(id: string): SwapProvider | undefined;
  /** Card and bank on-ramp for this mode. Kept apart from swap providers: it never takes a coin deposit. */
  fiatFor(mode: Mode): FiatProvider | null;
  fiatById(id: string): FiatProvider | undefined;
  all(): SwapProvider[];
}

/** Live providers are enabled by the presence of their credentials; test mode uses mocks only. */
export function createProviderRegistry(config: Config, fetchFn: FetchFn = fetch): ProviderRegistry {
  const live: SwapProvider[] = [];
  if (config.SIDESHIFT_SECRET && config.SIDESHIFT_AFFILIATE_ID) {
    live.push(
      createSideShiftProvider({
        secret: config.SIDESHIFT_SECRET,
        affiliateId: config.SIDESHIFT_AFFILIATE_ID,
        fetch: fetchFn,
      }),
    );
  }
  if (config.CHANGENOW_API_KEY) {
    live.push(createChangeNowProvider({ apiKey: config.CHANGENOW_API_KEY, fetch: fetchFn }));
  }
  if (config.FIXEDFLOAT_API_KEY && config.FIXEDFLOAT_API_SECRET) {
    live.push(
      createFixedFloatProvider({
        apiKey: config.FIXEDFLOAT_API_KEY,
        apiSecret: config.FIXEDFLOAT_API_SECRET,
        refcode: config.FIXEDFLOAT_REFCODE,
        afftax: config.FIXEDFLOAT_AFFTAX,
        fetch: fetchFn,
      }),
    );
  }
  if (config.CHAINFLIP_ENABLED) live.push(createChainflipProvider());
  const test: SwapProvider[] = [
    createMockProvider({ id: 'mock-swap', name: 'MockSwap', feeBps: 80, stageSeconds: config.MOCK_STAGE_SECONDS, etaMinutes: 5 }),
    createMockProvider({
      id: 'mock-dex',
      name: 'MockDEX',
      feeBps: 50,
      stageSeconds: config.MOCK_STAGE_SECONDS,
      etaMinutes: 30,
      excludeCoins: ['LTC'],
    }),
  ];
  const byId = new Map([...live, ...test].map((p) => [p.id, p]));
  const liveFiat = config.GUARDARIAN_API_KEY
    ? createGuardarianProvider({ apiKey: config.GUARDARIAN_API_KEY, baseUrl: config.GUARDARIAN_API_URL, fetch: fetchFn })
    : null;
  const testFiat = createMockFiatProvider({ stageSeconds: config.MOCK_STAGE_SECONDS });
  return {
    forMode: (mode) => (mode === 'LIVE' ? live : test),
    get: (id) => byId.get(id),
    fiatFor: (mode) => (mode === 'LIVE' ? liveFiat : testFiat),
    fiatById: (id) => [liveFiat, testFiat].find((p) => p?.id === id) ?? undefined,
    all: () => [...live, ...test],
  };
}
