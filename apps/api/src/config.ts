import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(4000),
  HOST: z.string().default('0.0.0.0'),
  /** SQLite file, relative to the API's working directory. */
  DATABASE_URL: z.string().default('file:./data/zodypay.db'),
  /** Optional. Without it, background jobs run inside the API process and the cache is in-memory. */
  REDIS_URL: z.string().optional(),
  /** Public URL of the web app; used to build checkout links. */
  WEB_URL: z.string().url().default('http://localhost:3000'),
  /** 32-byte key (hex or base64) used to encrypt webhook secrets at rest. */
  APP_ENCRYPTION_KEY: z.string().min(32),
  TRUST_PROXY: bool.default(false),
  COOKIE_SECURE: bool.default(false),
  ALLOW_REGISTRATION: bool.default(true),
  /** Allow webhooks to private/loopback addresses (development only). */
  ALLOW_PRIVATE_WEBHOOKS: bool.default(false),
  PAYMENT_TTL_MINUTES: z.coerce.number().int().min(15).max(1440).default(60),

  SIDESHIFT_SECRET: z.string().optional(),
  SIDESHIFT_AFFILIATE_ID: z.string().optional(),
  CHANGENOW_API_KEY: z.string().optional(),
  FIXEDFLOAT_API_KEY: z.string().optional(),
  FIXEDFLOAT_API_SECRET: z.string().optional(),
  FIXEDFLOAT_REFCODE: z.string().optional(),
  FIXEDFLOAT_AFFTAX: z.coerce.number().optional(),
  COINGECKO_API_KEY: z.string().optional(),
  /** Chainflip needs no key (channels open through its public backend); float rates only. */
  CHAINFLIP_ENABLED: bool.default(true),

  /** Card and bank payments at checkout. Without a key, live checkouts simply don't offer them. */
  GUARDARIAN_API_KEY: z.string().optional(),
  GUARDARIAN_API_URL: z.string().url().default('https://api-payments.guardarian.com'),

  /** Wallet swaps (DEX). Uniswap, LI.FI, KyberSwap and Velora need no key; 0x and 1inch turn on with theirs. */
  LIFI_API_KEY: z.string().optional(),
  ZEROX_API_KEY: z.string().optional(),
  ONEINCH_API_KEY: z.string().optional(),
  THORNODE_URL: z.string().url().default('https://gateway.liquify.com/chain/thorchain_api'),
  MAYANODE_URL: z.string().url().default('https://mayanode.mayachain.info'),

  /** Direct payments: customers send straight to a registered wallet when the coin matches, no exchange. */
  DIRECT_PAYMENTS: bool.default(true),
  /** Needed to detect native EVM coins (ETH, BNB, POL, AVAX) sent directly; tokens work without it. */
  ETHERSCAN_API_KEY: z.string().optional(),
  TRONGRID_API_KEY: z.string().optional(),
  /** Required for direct Bitcoin Cash payments; also used for Dogecoin when set. */
  BLOCKCHAIR_API_KEY: z.string().optional(),
  BLOCKCYPHER_TOKEN: z.string().optional(),
  /** Override public RPCs, e.g. "bsc=https://…,ethereum=https://…". */
  EVM_RPC_URLS: z.string().optional(),
  SOLANA_RPC_URL: z.string().url().default('https://api.mainnet-beta.solana.com'),
  XRPL_RPC_URL: z.string().url().default('https://xrplcluster.com'),

  /** Seconds a mock swap waits in each stage (test mode). */
  MOCK_STAGE_SECONDS: z.coerce.number().default(15),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
