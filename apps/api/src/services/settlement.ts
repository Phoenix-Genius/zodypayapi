import { asc, desc, eq } from 'drizzle-orm';
import type { Ctx } from '../context.js';
import type { DB, Tx } from '../db/index.js';
import { platformWallets, users, type App, type PlatformWallet, type User } from '../db/schema.js';
import { AppError } from '../lib/errors.js';

export interface Settlement {
  coin: string;
  network: string;
  address: string;
  memo: string | null;
  /** True when the payout goes to a platform wallet and is credited to the merchant's balance. */
  custodial: boolean;
}

type SettleFields = Pick<App, 'settleCoin' | 'settleNetwork' | 'settleAddress' | 'settleMemo'>;

/** The coin/network/address config that applies to an app: its own, else its owner's account default. */
export function settleConfig(app: SettleFields, owner: SettleFields | undefined): SettleFields | null {
  if (app.settleCoin && app.settleNetwork) return app;
  if (owner?.settleCoin && owner.settleNetwork) return owner;
  return null;
}

/** Platform wallet for a coin/network, falling back to the default wallet. */
export function pickPlatformWallet(wallets: PlatformWallet[], coin?: string | null, network?: string | null) {
  return wallets.find((w) => w.coin === coin && w.network === network) ?? wallets.find((w) => w.isDefault) ?? null;
}

export async function listPlatformWallets(db: DB | Tx) {
  return db.select().from(platformWallets).orderBy(desc(platformWallets.isDefault), asc(platformWallets.createdAt));
}

/**
 * Where a new payment for `app` settles. Merchants with their own address are paid directly;
 * everyone else is paid into a platform wallet (the one for their chosen coin if it exists).
 */
export async function resolveSettlement(ctx: Ctx, app: App, db: DB | Tx = ctx.db, owner?: User): Promise<Settlement> {
  owner ??= (await db.select().from(users).where(eq(users.id, app.ownerId)))[0];
  const cfg = settleConfig(app, owner);
  if (cfg?.settleAddress) {
    return { coin: cfg.settleCoin!, network: cfg.settleNetwork!, address: cfg.settleAddress, memo: cfg.settleMemo, custodial: false };
  }
  const wallet = pickPlatformWallet(await listPlatformWallets(db), cfg?.settleCoin, cfg?.settleNetwork);
  if (!wallet) {
    throw new AppError(
      400,
      'no_payout_wallet',
      'No payout address is configured. Add your wallet address in Wallet settings (or ask the platform admin to add a platform wallet).',
    );
  }
  return { coin: wallet.coin, network: wallet.network, address: wallet.address, memo: wallet.memo, custodial: true };
}
