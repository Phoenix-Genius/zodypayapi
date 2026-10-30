/**
 * Assets ZodyPay can watch on-chain itself, so a customer can pay a registered wallet directly
 * (no exchange). Token contracts were checked on-chain (symbol + decimals); adding one here makes
 * deposits of it detectable, so only add contracts you have verified.
 */

export type DirectKind = 'evm-token' | 'evm-native' | 'trc20' | 'trx' | 'utxo' | 'sol' | 'spl' | 'xrp';

export interface DirectAsset {
  coin: string;
  network: string;
  kind: DirectKind;
  decimals: number;
  /** Token contract / mint, for token kinds. */
  contract?: string;
  /** Decimal places used for the unique amount. */
  precision: number;
  /** Confirmations before the payment counts as paid (0 = API only reports final transactions). */
  confirmations: number;
}

export const EVM_CHAIN_IDS: Record<string, number> = {
  ethereum: 1,
  bsc: 56,
  polygon: 137,
  arbitrum: 42161,
  optimism: 10,
  base: 8453,
  avax: 43114,
};

export const EVM_RPC_DEFAULTS: Record<string, string> = {
  ethereum: 'https://ethereum-rpc.publicnode.com',
  bsc: 'https://bsc-rpc.publicnode.com',
  polygon: 'https://polygon-bor-rpc.publicnode.com',
  arbitrum: 'https://arbitrum-one-rpc.publicnode.com',
  optimism: 'https://optimism-rpc.publicnode.com',
  base: 'https://base-rpc.publicnode.com',
  avax: 'https://avalanche-c-chain-rpc.publicnode.com',
};

const EVM_CONFIRMATIONS: Record<string, number> = { ethereum: 6, bsc: 15, polygon: 30, arbitrum: 20, optimism: 20, base: 20, avax: 3 };

const EVM_TOKENS: Record<string, Record<string, [contract: string, decimals: number]>> = {
  ethereum: {
    USDT: ['0xdAC17F958D2ee523a2206206994597C13D831ec7', 6],
    USDC: ['0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6],
    DAI: ['0x6B175474E89094C44Da98b954EedeAC495271d0F', 18],
  },
  bsc: {
    USDT: ['0x55d398326f99059fF775485246999027B3197955', 18],
    USDC: ['0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', 18],
  },
  polygon: {
    USDT: ['0xc2132D05D31c914a87C6611C10748AEb04B58e8F', 6],
    USDC: ['0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', 6],
  },
  arbitrum: {
    USDT: ['0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 6],
    USDC: ['0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 6],
  },
  optimism: {
    USDT: ['0x94b008aA00579c1307B0EF2c499aD98a8ce58e58', 6],
    USDC: ['0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', 6],
  },
  base: {
    USDC: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6],
    USDT: ['0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', 6],
  },
  avax: {
    USDT: ['0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7', 6],
    USDC: ['0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', 6],
  },
};

const EVM_NATIVE: Record<string, string> = { ethereum: 'ETH', arbitrum: 'ETH', optimism: 'ETH', base: 'ETH', bsc: 'BNB', polygon: 'POL', avax: 'AVAX' };

const STABLES = new Set(['USDT', 'USDC', 'DAI']);
const precisionFor = (coin: string, decimals: number) => (STABLES.has(coin) ? Math.min(6, decimals) : Math.min(8, decimals));

/** Which optional indexer keys are configured; some assets can't be watched without one. */
export interface DirectKeys {
  etherscan: boolean;
  blockchair: boolean;
}

function build(opts: DirectKeys): DirectAsset[] {
  const out: DirectAsset[] = [];
  for (const [network, tokens] of Object.entries(EVM_TOKENS)) {
    for (const [coin, [contract, decimals]] of Object.entries(tokens)) {
      out.push({ coin, network, kind: 'evm-token', contract, decimals, precision: precisionFor(coin, decimals), confirmations: EVM_CONFIRMATIONS[network]! });
    }
  }
  if (opts.etherscan) {
    for (const [network, coin] of Object.entries(EVM_NATIVE)) {
      out.push({ coin, network, kind: 'evm-native', decimals: 18, precision: 8, confirmations: EVM_CONFIRMATIONS[network]! });
    }
  }
  out.push(
    { coin: 'USDT', network: 'tron', kind: 'trc20', contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6, precision: 6, confirmations: 0 },
    { coin: 'TRX', network: 'tron', kind: 'trx', decimals: 6, precision: 6, confirmations: 0 },
    { coin: 'BTC', network: 'bitcoin', kind: 'utxo', decimals: 8, precision: 8, confirmations: 1 },
    { coin: 'LTC', network: 'litecoin', kind: 'utxo', decimals: 8, precision: 8, confirmations: 2 },
    { coin: 'DOGE', network: 'dogecoin', kind: 'utxo', decimals: 8, precision: 8, confirmations: 6 },
    { coin: 'SOL', network: 'solana', kind: 'sol', decimals: 9, precision: 8, confirmations: 0 },
    { coin: 'USDC', network: 'solana', kind: 'spl', contract: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, precision: 6, confirmations: 0 },
    { coin: 'USDT', network: 'solana', kind: 'spl', contract: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6, precision: 6, confirmations: 0 },
    { coin: 'XRP', network: 'ripple', kind: 'xrp', decimals: 6, precision: 6, confirmations: 0 },
  );
  // Keyless Blockchair bans IPs quickly, so Bitcoin Cash is only watched with a key.
  if (opts.blockchair) out.push({ coin: 'BCH', network: 'bitcoincash', kind: 'utxo', decimals: 8, precision: 8, confirmations: 2 });
  return out;
}

export function directAsset(coin: string, network: string, opts: DirectKeys): DirectAsset | null {
  return build(opts).find((a) => a.coin === coin && a.network === network) ?? null;
}
