import { and, count, desc, eq, gte, inArray, or, sql, type SQLWrapper } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import type { Ctx } from '../context.js';
import {
  apps,
  ledgerEntries,
  payments,
  platformWallets,
  providerConfigs,
  swaps,
  users,
  walletSecrets,
  webhookDeliveries,
  WITHDRAWAL_STATUSES,
} from '../db/schema.js';
import { verifyPassword } from '../lib/crypto.js';
import { AppError, badRequest, isUniqueViolation, likePattern, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { Decimal, fmt } from '../lib/money.js';
import { coinCode, cryptoAddress, memo, modeParam, networkId } from '../lib/validation.js';
import { closeWithdrawal, listWithdrawals, publicWithdrawal } from '../services/balances.js';
import { pollSwap } from '../services/payments.js';
import { getCatalog, setProviderConfig } from '../services/providers.js';
import { listPlatformWallets } from '../services/settlement.js';
import { publicUser } from './auth.js';
import { PAYMENT_STATUSES, listPayments, paymentDetail, publicDelivery } from './shared.js';

// SQLite LIKE is case-insensitive for ASCII.
const contains = (col: SQLWrapper, q: string) => sql`${col} LIKE ${likePattern(q)} ESCAPE '\\'`;

export async function adminRoutes(app: FastifyInstance, ctx: Ctx) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('onRequest', requireUser(ctx, { admin: true }));

  async function providerHealth() {
    const since = new Date(Date.now() - 7 * 86400_000);
    const [configs, swapStats] = await Promise.all([
      ctx.db.select().from(providerConfigs),
      ctx.db
        .select({ provider: swaps.provider, status: swaps.status, n: count() })
        .from(swaps)
        .where(gte(swaps.createdAt, since))
        .groupBy(swaps.provider, swaps.status),
    ]);
    const live = new Set(ctx.providers.forMode('LIVE').map((p) => p.id));
    return ctx.providers.all().map((p) => {
      const c = configs.find((x) => x.id === p.id);
      const stats = Object.fromEntries(swapStats.filter((s) => s.provider === p.id).map((s) => [s.status.toLowerCase(), s.n]));
      const settled = stats.settled ?? 0;
      const failed = (stats.failed ?? 0) + (stats.refunded ?? 0);
      return {
        id: p.id,
        name: p.name,
        livemode: live.has(p.id),
        enabled: c?.enabled ?? true,
        priority: c?.priority ?? 0,
        breaker_open_until: c?.disabledUntil && c.disabledUntil > new Date() ? c.disabledUntil.toISOString() : null,
        last_error: c?.lastError ?? null,
        last_error_at: c?.lastErrorAt?.toISOString() ?? null,
        swaps_7d: stats,
        success_rate_7d: settled + failed ? Math.round((settled / (settled + failed)) * 1000) / 10 : null,
      };
    });
  }

  r.get('/overview', async () => {
    const day = new Date(Date.now() - 86400_000);
    const [[u], [a], byStatus, failedDeliveries, stuckSwaps] = await Promise.all([
      ctx.db.select({ n: count() }).from(users),
      ctx.db.select({ n: count() }).from(apps),
      ctx.db
        .select({ mode: payments.mode, status: payments.status, n: count() })
        .from(payments)
        .where(gte(payments.createdAt, day))
        .groupBy(payments.mode, payments.status),
      ctx.db.select({ n: count() }).from(webhookDeliveries).where(eq(webhookDeliveries.status, 'FAILED')),
      ctx.db
        .select()
        .from(swaps)
        .where(inArray(swaps.status, ['ON_HOLD', 'REFUNDING', 'FAILED']))
        .orderBy(desc(swaps.updatedAt))
        .limit(20),
    ]);
    return {
      users: u?.n ?? 0,
      apps: a?.n ?? 0,
      payments_24h: byStatus.map((s) => ({ mode: s.mode.toLowerCase(), status: s.status.toLowerCase(), count: s.n })),
      failed_webhooks: failedDeliveries[0]?.n ?? 0,
      attention_swaps: stuckSwaps.map((s) => ({
        id: s.id,
        payment_id: s.paymentId,
        provider: s.provider,
        status: s.status.toLowerCase(),
        provider_status: s.providerStatus,
        updated_at: s.updatedAt.toISOString(),
      })),
      providers: await providerHealth(),
    };
  });

  r.get('/users', { schema: { querystring: z.object({ q: z.string().max(254).optional() }) } }, async (req) => {
    const rows = await ctx.db
      .select({
        user: users,
        apps: sql<number>`(select count(*) from apps where apps.owner_id = ${users.id})`,
      })
      .from(users)
      .where(req.query.q ? contains(users.email, req.query.q) : undefined)
      .orderBy(desc(users.createdAt))
      .limit(100);
    return { data: rows.map((r) => ({ ...publicUser(r.user), disabled: !!r.user.disabledAt, app_count: r.apps })) };
  });

  r.patch(
    '/users/:id',
    {
      schema: {
        params: z.object({ id: z.string().max(64) }),
        body: z.object({ disabled: z.boolean().optional(), role: z.enum(['merchant', 'admin']).optional() }),
      },
    },
    async (req) => {
      if (req.params.id === req.user!.id && (req.body.disabled || req.body.role === 'merchant')) {
        throw badRequest('You cannot demote or disable your own account');
      }
      const [row] = await ctx.db
        .update(users)
        .set({
          ...(req.body.disabled !== undefined && { disabledAt: req.body.disabled ? new Date() : null }),
          ...(req.body.role && { role: req.body.role === 'admin' ? ('ADMIN' as const) : ('MERCHANT' as const) }),
        })
        .where(eq(users.id, req.params.id))
        .returning();
      if (!row) throw notFound('User');
      return { ...publicUser(row), disabled: !!row.disabledAt };
    },
  );

  r.get('/apps', { schema: { querystring: z.object({ q: z.string().max(128).optional() }) } }, async (req) => {
    const q = req.query.q;
    const rows = await ctx.db
      .select({ app: apps, owner: users.email })
      .from(apps)
      .innerJoin(users, eq(users.id, apps.ownerId))
      .where(q ? or(contains(apps.name, q), eq(apps.id, q), contains(users.email, q)) : undefined)
      .orderBy(desc(apps.createdAt))
      .limit(100);
    return {
      data: rows.map(({ app: a, owner }) => ({
        id: a.id,
        name: a.name,
        owner,
        settle: a.settleCoin ? `${a.settleCoin}/${a.settleNetwork}${a.settleAddress ? '' : ' (platform wallet)'}` : 'account default',
        webhook_url: a.webhookUrl,
        created_at: a.createdAt.toISOString(),
      })),
    };
  });

  r.get(
    '/payments',
    {
      schema: {
        querystring: z.object({
          mode: modeParam.optional(),
          status: z.enum(PAYMENT_STATUSES).optional(),
          q: z.string().max(128).optional(),
          before: z.iso.datetime().optional(),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
      },
    },
    async (req) => listPayments(ctx, req.query),
  );

  r.get('/payments/:id', { schema: { params: z.object({ id: z.string().max(64) }) } }, async (req) =>
    paymentDetail(ctx, req.params.id),
  );

  r.post('/swaps/:id/poll', { schema: { params: z.object({ id: z.string().max(64) }) } }, async (req) => {
    const [s] = await ctx.db.select().from(swaps).where(eq(swaps.id, req.params.id));
    if (!s) throw notFound('Swap');
    await pollSwap(ctx, s);
    const [after] = await ctx.db.select().from(swaps).where(eq(swaps.id, s.id));
    return { status: after!.status.toLowerCase(), provider_status: after!.providerStatus };
  });

  r.get('/providers', async () => ({ data: await providerHealth() }));

  r.patch(
    '/providers/:id',
    {
      schema: {
        params: z.object({ id: z.string().max(64) }),
        body: z.object({
          enabled: z.boolean().optional(),
          priority: z.number().int().min(-100).max(100).optional(),
          reset_breaker: z.boolean().optional(),
        }),
      },
    },
    async (req) => {
      if (!ctx.providers.get(req.params.id)) throw notFound('Provider');
      await setProviderConfig(ctx, req.params.id, {
        enabled: req.body.enabled,
        priority: req.body.priority,
        resetBreaker: req.body.reset_breaker,
      });
      return { data: await providerHealth() };
    },
  );

  r.post('/providers/refresh-assets', async () => {
    const [live, test] = await Promise.all([getCatalog(ctx, 'LIVE', { refresh: true }), getCatalog(ctx, 'TEST', { refresh: true })]);
    return { live: live.length, test: test.length };
  });

  r.get(
    '/deliveries',
    { schema: { querystring: z.object({ status: z.enum(['pending', 'succeeded', 'failed']).default('failed') }) } },
    async (req) => {
      const rows = await ctx.db
        .select()
        .from(webhookDeliveries)
        .where(and(eq(webhookDeliveries.status, req.query.status.toUpperCase() as 'FAILED')))
        .orderBy(desc(webhookDeliveries.updatedAt))
        .limit(100);
      return { data: rows.map(publicDelivery) };
    },
  );

  // ---- Platform wallets and merchant balances (custodial payouts) ----

  const publicWallet = (w: typeof platformWallets.$inferSelect) => ({
    id: w.id,
    coin: w.coin,
    network: w.network,
    address: w.address,
    memo: w.memo,
    phrase_hint: w.phraseHint,
    source: w.source,
    secret_id: w.secretId,
    default: w.isDefault,
    created_at: w.createdAt.toISOString(),
  });

  /** Keeps exactly one default wallet whenever any wallet exists. */
  async function ensureDefault(preferId?: string) {
    const all = await listPlatformWallets(ctx.db);
    const want = preferId ?? all.find((w) => w.isDefault)?.id ?? all[0]?.id;
    if (!want) return;
    for (const w of all) {
      if (w.isDefault !== (w.id === want)) await ctx.db.update(platformWallets).set({ isDefault: w.id === want }).where(eq(platformWallets.id, w.id));
    }
  }

  r.get('/wallets', async () => ({ data: (await listPlatformWallets(ctx.db)).map(publicWallet) }));

  r.post(
    '/wallets',
    { schema: { body: z.object({ coin: coinCode, network: networkId, address: cryptoAddress, memo: memo.nullish(), default: z.boolean().optional() }) } },
    async (req, reply) => {
      const id = newId('pw', 16);
      try {
        await ctx.db.insert(platformWallets).values({ id, coin: req.body.coin, network: req.body.network, address: req.body.address, memo: req.body.memo || null });
      } catch (err) {
        if (isUniqueViolation(err)) throw badRequest(`A platform wallet for ${req.body.coin} on ${req.body.network} already exists`);
        throw err;
      }
      await ensureDefault(req.body.default ? id : undefined);
      return reply.status(201).send({ data: (await listPlatformWallets(ctx.db)).map(publicWallet) });
    },
  );

  /** Adds or replaces many wallets at once, e.g. every address derived from one recovery phrase. */
  r.post(
    '/wallets/bulk',
    {
      schema: {
        body: z.object({
          wallets: z.array(z.object({ coin: coinCode, network: networkId, address: cryptoAddress })).min(1).max(500),
          default: z.object({ coin: coinCode, network: networkId }).optional(),
          /** First word of the source phrase, shown masked so you know which backup a wallet needs. */
          phrase_hint: z.string().regex(/^[a-z]{3,8}$/).optional(),
          /** `phrase`: the main phrase; a new one replaces every wallet from the previous one. */
          source: z.enum(['phrase', 'generated', 'manual']).default('manual'),
          /** Phrase or Monero keys encrypted in the browser with the admin's password; stored as-is. */
          secret: z
            .object({
              kind: z.enum(['phrase', 'monero']),
              ciphertext: z.object({
                v: z.literal(1),
                salt: z.string().max(64),
                iv: z.string().max(64),
                ct: z.string().max(4096),
                iter: z.number().int().min(100_000).max(10_000_000),
              }),
            })
            .optional(),
          /** Required with `secret`: proves the ciphertext is encrypted with the password that can open it later. */
          password: z.string().max(200).optional(),
        }),
      },
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (req) => {
      const { source, secret } = req.body;
      const phraseHint = source === 'manual' ? null : (req.body.phrase_hint ?? null);
      if (secret && !(req.body.password && (await verifyPassword(req.body.password, req.user!.passwordHash)))) {
        throw new AppError(403, 'wrong_password', 'Wrong password');
      }
      await ctx.db.transaction(async (tx) => {
        let secretId: string | null = null;
        if (secret) {
          secretId = newId('sec', 16);
          await tx.insert(walletSecrets).values({ id: secretId, kind: secret.kind, hint: phraseHint, userId: req.user!.id, ciphertext: secret.ciphertext });
        }
        // In-flight payments snapshot their address, so dropping old wallets never redirects them.
        // Old secrets are kept: funds may still sit at the old addresses.
        if (source === 'phrase') await tx.delete(platformWallets).where(eq(platformWallets.source, 'phrase'));
        for (const w of req.body.wallets) {
          const set = { address: w.address, memo: null, phraseHint, source, secretId };
          await tx
            .insert(platformWallets)
            .values({ id: newId('pw', 16), coin: w.coin, network: w.network, ...set })
            .onConflictDoUpdate({ target: [platformWallets.coin, platformWallets.network], set });
        }
      });
      const all = await listPlatformWallets(ctx.db);
      const d = req.body.default;
      await ensureDefault(d ? all.find((w) => w.coin === d.coin && w.network === d.network)?.id : undefined);
      return { data: (await listPlatformWallets(ctx.db)).map(publicWallet) };
    },
  );

  r.patch(
    '/wallets/:id',
    {
      schema: {
        params: z.object({ id: z.string().max(64) }),
        body: z.object({ address: cryptoAddress.optional(), memo: memo.nullish(), default: z.literal(true).optional() }),
      },
    },
    async (req) => {
      const changes = {
        ...(req.body.address !== undefined && { address: req.body.address, phraseHint: null, source: 'manual' as const, secretId: null }),
        ...(req.body.memo !== undefined && { memo: req.body.memo || null }),
      };
      // "Make default" alone has nothing to update on the row itself.
      const [row] = Object.keys(changes).length
        ? await ctx.db.update(platformWallets).set(changes).where(eq(platformWallets.id, req.params.id)).returning()
        : await ctx.db.select().from(platformWallets).where(eq(platformWallets.id, req.params.id));
      if (!row) throw notFound('Wallet');
      if (req.body.default) await ensureDefault(row.id);
      return { data: (await listPlatformWallets(ctx.db)).map(publicWallet) };
    },
  );

  r.delete('/wallets/:id', { schema: { params: z.object({ id: z.string().max(64) }) } }, async (req) => {
    // In-flight payments snapshot the address, so removing a wallet never redirects them.
    const res = await ctx.db.delete(platformWallets).where(eq(platformWallets.id, req.params.id)).returning({ id: platformWallets.id });
    if (!res.length) throw notFound('Wallet');
    await ensureDefault();
    return { data: (await listPlatformWallets(ctx.db)).map(publicWallet) };
  });

  /** Encrypted backups, newest first; `in_use` = some wallet still points at it. */
  r.get('/wallet-secrets', async (req) => {
    const [rows, used] = await Promise.all([
      ctx.db.select().from(walletSecrets).where(eq(walletSecrets.userId, req.user!.id)).orderBy(desc(walletSecrets.createdAt)),
      ctx.db.select({ id: platformWallets.secretId }).from(platformWallets),
    ]);
    const inUse = new Set(used.map((u) => u.id));
    return { data: rows.map((x) => ({ id: x.id, kind: x.kind, hint: x.hint, in_use: inUse.has(x.id), created_at: x.createdAt.toISOString() })) };
  });

  /** Returns the ciphertext after a password check; decryption happens in the browser. */
  r.post(
    '/wallet-secrets/:id/reveal',
    {
      schema: { params: z.object({ id: z.string().max(64) }), body: z.object({ password: z.string().min(1).max(200) }) },
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    },
    async (req) => {
      if (!(await verifyPassword(req.body.password, req.user!.passwordHash))) throw new AppError(403, 'wrong_password', 'Wrong password');
      const [row] = await ctx.db.select().from(walletSecrets).where(and(eq(walletSecrets.id, req.params.id), eq(walletSecrets.userId, req.user!.id)));
      if (!row) throw notFound('Backup (it was saved by another admin, whose password encrypts it)');
      ctx.log.info({ secret: row.id, user: req.user!.id }, 'wallet secret revealed');
      return { kind: row.kind, hint: row.hint, ciphertext: row.ciphertext };
    },
  );

  /** What the platform owes merchants, per mode and asset. */
  r.get('/liabilities', async () => {
    const rows = await ctx.db
      .select({ mode: ledgerEntries.mode, coin: ledgerEntries.coin, network: ledgerEntries.network, amount: ledgerEntries.amount })
      .from(ledgerEntries);
    const sums = new Map<string, { mode: string; coin: string; network: string; amount: Decimal }>();
    for (const r of rows) {
      const k = `${r.mode}:${r.coin}:${r.network}`;
      const s = sums.get(k) ?? { mode: r.mode.toLowerCase(), coin: r.coin, network: r.network, amount: new Decimal(0) };
      s.amount = s.amount.add(r.amount);
      sums.set(k, s);
    }
    return { data: [...sums.values()].map((s) => ({ ...s, amount: fmt(s.amount) })) };
  });

  r.get(
    '/withdrawals',
    { schema: { querystring: z.object({ status: z.enum(['requested', 'completed', 'rejected', 'canceled']).optional(), mode: modeParam.optional() }) } },
    async (req) => {
      const status = req.query.status?.toUpperCase() as (typeof WITHDRAWAL_STATUSES)[number] | undefined;
      const rows = await listWithdrawals(ctx.db, { status, mode: req.query.mode });
      const emails = new Map(
        (await ctx.db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, [...new Set(rows.map((w) => w.userId))]))).map((u) => [u.id, u.email]),
      );
      return { data: rows.map((w) => ({ ...publicWithdrawal(w), user_email: emails.get(w.userId) ?? null })) };
    },
  );

  r.post(
    '/withdrawals/:id/complete',
    { schema: { params: z.object({ id: z.string().max(64) }), body: z.object({ tx_hash: z.string().trim().min(8).max(200), note: z.string().max(500).nullish() }) } },
    async (req) => publicWithdrawal(await closeWithdrawal(ctx, req.params.id, 'COMPLETED', { txHash: req.body.tx_hash, note: req.body.note })),
  );

  r.post(
    '/withdrawals/:id/reject',
    { schema: { params: z.object({ id: z.string().max(64) }), body: z.object({ note: z.string().trim().min(1).max(500) }) } },
    async (req) => publicWithdrawal(await closeWithdrawal(ctx, req.params.id, 'REJECTED', { note: req.body.note })),
  );
}
