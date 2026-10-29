import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Ctx } from '../context.js';
import type { DB, Tx } from '../db/index.js';
import { apps, ledgerEntries, withdrawals, type Mode, type Payment, type Withdrawal } from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { Decimal, fmt } from '../lib/money.js';

export interface Balance {
  coin: string;
  network: string;
  available: string;
  pending_withdrawal: string;
}

/**
 * A user's balances per asset. Withdrawal requests debit the ledger right away (a reservation),
 * so `available` is simply the sum of entries; rejected/canceled requests are credited back.
 */
export async function balancesFor(db: DB | Tx, userId: string, mode: Mode): Promise<Balance[]> {
  const [entries, open] = await Promise.all([
    db
      .select({ coin: ledgerEntries.coin, network: ledgerEntries.network, amount: ledgerEntries.amount })
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.userId, userId), eq(ledgerEntries.mode, mode))),
    db
      .select({ coin: withdrawals.coin, network: withdrawals.network, amount: withdrawals.amount })
      .from(withdrawals)
      .where(and(eq(withdrawals.userId, userId), eq(withdrawals.mode, mode), eq(withdrawals.status, 'REQUESTED'))),
  ]);
  const map = new Map<string, { coin: string; network: string; available: Decimal; pending: Decimal }>();
  const slot = (coin: string, network: string) => {
    const k = `${coin}:${network}`;
    if (!map.has(k)) map.set(k, { coin, network, available: new Decimal(0), pending: new Decimal(0) });
    return map.get(k)!;
  };
  for (const e of entries) slot(e.coin, e.network).available = slot(e.coin, e.network).available.add(e.amount);
  for (const w of open) slot(w.coin, w.network).pending = slot(w.coin, w.network).pending.add(w.amount);
  return [...map.values()]
    .filter((b) => !b.available.isZero() || !b.pending.isZero())
    .map((b) => ({ coin: b.coin, network: b.network, available: fmt(b.available), pending_withdrawal: fmt(b.pending) }));
}

/** Credits a settled custodial payment to its merchant. Called inside the status transition. */
export async function creditPayment(tx: Tx, p: Payment) {
  if (!p.custodial || !p.settleReceived) return;
  const [app] = await tx.select({ ownerId: apps.ownerId }).from(apps).where(eq(apps.id, p.appId));
  if (!app) return;
  await tx
    .insert(ledgerEntries)
    .values({
      id: newId('led', 20),
      userId: app.ownerId,
      mode: p.mode,
      coin: p.settleCoin,
      network: p.settleNetwork,
      amount: fmt(p.settleReceived),
      type: 'PAYMENT',
      paymentId: p.id,
    })
    .onConflictDoNothing();
}

export interface WithdrawalInput {
  mode: Mode;
  coin: string;
  network: string;
  amount: string;
  toCoin: string;
  toNetwork: string;
  toAddress: string;
  toMemo: string | null;
}

export async function requestWithdrawal(ctx: Ctx, userId: string, input: WithdrawalInput): Promise<Withdrawal> {
  return ctx.db.transaction(async (tx) => {
    // Write transactions are BEGIN IMMEDIATE, so the balance check can't race another request.
    const bal = (await balancesFor(tx, userId, input.mode)).find((b) => b.coin === input.coin && b.network === input.network);
    if (!bal || new Decimal(bal.available).lt(input.amount)) {
      throw badRequest(`Insufficient balance: ${bal?.available ?? '0'} ${input.coin} available on ${input.network}`);
    }
    const [w] = await tx
      .insert(withdrawals)
      .values({ id: newId('wd', 20), userId, ...input })
      .returning();
    await tx.insert(ledgerEntries).values({
      id: newId('led', 20),
      userId,
      mode: input.mode,
      coin: input.coin,
      network: input.network,
      amount: fmt(new Decimal(input.amount).neg()),
      type: 'WITHDRAWAL',
      withdrawalId: w!.id,
    });
    return w!;
  });
}

/**
 * Closes an open withdrawal. `COMPLETED` keeps the debit; `REJECTED`/`CANCELED` credit it back.
 * Pass `userId` to restrict to the owner (merchant cancel).
 */
export async function closeWithdrawal(
  ctx: Ctx,
  id: string,
  to: 'COMPLETED' | 'REJECTED' | 'CANCELED',
  opts: { userId?: string; txHash?: string | null; note?: string | null } = {},
): Promise<Withdrawal> {
  return ctx.db.transaction(async (tx) => {
    const [w] = await tx
      .select()
      .from(withdrawals)
      .where(and(eq(withdrawals.id, id), opts.userId ? eq(withdrawals.userId, opts.userId) : undefined));
    if (!w) throw notFound('Withdrawal');
    const [row] = await tx
      .update(withdrawals)
      .set({
        status: to,
        txHash: opts.txHash ?? null,
        note: opts.note ?? null,
        processedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(withdrawals.id, id), inArray(withdrawals.status, ['REQUESTED'])))
      .returning();
    if (!row) throw conflict(`Withdrawal is already ${w.status.toLowerCase()}`);
    if (to !== 'COMPLETED') {
      await tx.insert(ledgerEntries).values({
        id: newId('led', 20),
        userId: w.userId,
        mode: w.mode,
        coin: w.coin,
        network: w.network,
        amount: fmt(w.amount),
        type: 'WITHDRAWAL_REVERSAL',
        withdrawalId: w.id,
      });
    }
    return row;
  });
}

export function publicWithdrawal(w: Withdrawal) {
  return {
    id: w.id,
    livemode: w.mode === 'LIVE',
    status: w.status.toLowerCase(),
    coin: w.coin,
    network: w.network,
    amount: fmt(w.amount),
    to_coin: w.toCoin,
    to_network: w.toNetwork,
    to_address: w.toAddress,
    to_memo: w.toMemo,
    tx_hash: w.txHash,
    note: w.note,
    processed_at: w.processedAt?.toISOString() ?? null,
    created_at: w.createdAt.toISOString(),
  };
}

export async function listWithdrawals(db: DB | Tx, where: { userId?: string; mode?: Mode; status?: Withdrawal['status'] }) {
  return db
    .select()
    .from(withdrawals)
    .where(
      and(
        where.userId ? eq(withdrawals.userId, where.userId) : undefined,
        where.mode ? eq(withdrawals.mode, where.mode) : undefined,
        where.status ? eq(withdrawals.status, where.status) : undefined,
      ),
    )
    .orderBy(desc(withdrawals.createdAt))
    .limit(100);
}
