/**
 * Ordering for coin lists: the viewer's recently used coins first, then roughly by market cap.
 * The ranking is a hand-kept snapshot (it only needs to feel right, not be exact); coins not
 * listed sort after it alphabetically.
 */

const MARKET_CAP = [
  'BTC', 'ETH', 'USDT', 'XRP', 'BNB', 'SOL', 'USDC', 'DOGE', 'TRX', 'ADA', 'HYPE', 'LINK', 'XLM', 'SUI', 'BCH', 'AVAX',
  'HBAR', 'LTC', 'TON', 'SHIB', 'DOT', 'XMR', 'USDE', 'DAI', 'UNI', 'PEPE', 'NEAR', 'APT', 'AAVE', 'ICP', 'ETC', 'POL',
  'ONDO', 'TAO', 'ARB', 'KAS', 'ATOM', 'VET', 'ENA', 'FIL', 'ALGO', 'RENDER', 'OP', 'WLD', 'SEI', 'INJ', 'FDUSD', 'PYUSD',
  'TIA', 'BONK', 'FET', 'STX', 'JUP', 'IMX', 'GRT', 'CRV', 'LDO', 'ZEC', 'XTZ', 'QNT', 'FLOKI', 'WIF', 'PYTH', 'SAND',
  'MANA', 'THETA', 'EOS', 'NEO', 'FLOW', 'DASH', 'KAVA', 'CAKE', 'TUSD', 'GALA', 'AXS', 'CHZ', 'MKR', 'SNX', 'COMP',
  '1INCH', 'ZRX', 'BAT', 'ENJ', 'XDC', 'XEC', 'DGB', 'RVN', 'ZIL', 'ONE', 'CELO', 'ROSE', 'KSM', 'WAVES', 'IOTA', 'NANO',
];

/**
 * Network order for a coin on several chains (USDT: Ethereum, BSC, Tron, …). Single-chain coins
 * only ever match their own network, so the order here only matters for multi-chain tokens.
 */
const NETWORKS = [
  'ethereum', 'bsc', 'tron', 'solana', 'polygon', 'arbitrum', 'base', 'optimism', 'avax', 'ton', 'bitcoin', 'ripple',
  'litecoin', 'dogecoin', 'monero', 'bitcoincash',
];

const rankOf = (list: string[], v: string) => {
  const i = list.indexOf(v);
  return i < 0 ? list.length : i;
};

const STORAGE_KEY = 'zp:recent-assets';
const MAX_RECENT = 6;
type Ref = { coin: string; network: string };
const keyOf = (a: Ref) => `${a.coin}:${a.network}`;

export function recentAssets(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function rememberAsset(a: Ref) {
  try {
    const next = [keyOf(a), ...recentAssets().filter((k) => k !== keyOf(a))].slice(0, MAX_RECENT);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage blocked (private mode etc.): ordering just falls back to market cap.
  }
}

/** Recent first (most recent on top), then market cap, then network popularity, then A–Z. */
export function sortAssets<T extends Ref>(assets: T[], recent: string[] = []): T[] {
  return [...assets].sort(
    (a, b) =>
      rankOf(recent, keyOf(a)) - rankOf(recent, keyOf(b)) ||
      rankOf(MARKET_CAP, a.coin) - rankOf(MARKET_CAP, b.coin) ||
      a.coin.localeCompare(b.coin) ||
      rankOf(NETWORKS, a.network) - rankOf(NETWORKS, b.network) ||
      a.network.localeCompare(b.network),
  );
}

/** Shown under "Popular" in coin lists, in this order. */
export const POPULAR_COINS = ['BTC', 'ETH', 'USDT', 'USDC', 'XMR', 'SOL', 'LTC', 'XRP', 'BNB', 'TRX', 'DOGE', 'TON'];

const STABLE_COINS = new Set(['USDT', 'USDC', 'USDC.E', 'DAI', 'USDE', 'USDS', 'FDUSD', 'PYUSD', 'TUSD', 'USDP', 'BUSD', 'USD1', 'EURC', 'EURT', 'GUSD', 'LUSD', 'FRAX', 'USDD']);
export const isStable = (coin: string) => STABLE_COINS.has(coin.toUpperCase());

/** Networks offered as quick filters, most used first. */
export const FILTER_NETWORKS = NETWORKS.slice(0, 7);
