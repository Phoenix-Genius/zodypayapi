'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { CoinIcon, NetworkBadge } from '@/components/network-badge';
import { paymentUri, Qr } from '@/components/qr';
import { Alert, CopyButton, Spinner, cx } from '@/components/ui';
import { useApi } from '@/lib/api';
import { formatAmount, timeLeft } from '@/lib/format';
import type { ExchangeOrder } from '@/lib/types';

const STEPS = [
  { key: 'awaiting_deposit', label: 'Waiting for your deposit' },
  { key: 'confirming', label: 'Confirming on the blockchain' },
  { key: 'exchanging', label: 'Exchanging' },
  { key: 'settled', label: 'Sent to your address' },
];

function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export default function ExchangeOrderPage() {
  const { id } = useParams<{ id: string }>();
  const { data: o, error } = useApi<ExchangeOrder>(`/exchange/orders/${id}`, 5000);
  const now = useNow();

  return (
    <div className="mx-auto max-w-xl px-4 py-10 sm:py-14">
      <Link href="/exchange" className="text-sm text-muted hover:text-text">
        ← New exchange
      </Link>
      {!o && !error && (
        <div className="flex justify-center p-16 text-muted">
          <Spinner />
        </div>
      )}
      {error && !o && (
        <div className="mt-4">
          <Alert>{error.status === 404 ? 'This exchange was not found. Check the link.' : error.message}</Alert>
        </div>
      )}
      {o && (
        <div className="mt-4 overflow-hidden rounded-2xl border border-border bg-surface shadow-sm">
          <Header o={o} />
          {o.status === 'awaiting_deposit' && <Deposit o={o} now={now} />}
          {['confirming', 'exchanging', 'on_hold', 'refunding'].includes(o.status) && <Working o={o} />}
          {o.status === 'settled' && <Done o={o} />}
          {['expired', 'refunded', 'failed'].includes(o.status) && <Closed o={o} />}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-6 py-3 text-xs text-muted">
            <span>
              Order {o.id} · via{' '}
              {o.tracking_url ? (
                <a href={o.tracking_url} target="_blank" rel="noreferrer" className="text-brand">
                  {o.provider_name}
                </a>
              ) : (
                o.provider_name
              )}
            </span>
            <CopyButton value={typeof window === 'undefined' ? '' : window.location.href} label="Copy page link" />
          </div>
        </div>
      )}
      {o && !['settled', 'expired', 'refunded', 'failed'].includes(o.status) && (
        <p className="mt-4 text-center text-xs text-muted">Keep this link to check on your exchange later. This page updates automatically.</p>
      )}
    </div>
  );
}

function Header({ o }: { o: ExchangeOrder }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border bg-surface-2/50 px-6 py-4">
      <Side coin={o.from_coin} network={o.from_network} amount={formatAmount(o.deposit_amount)} label="You send" />
      <span className="text-muted">→</span>
      <Side
        coin={o.to_coin}
        network={o.to_network}
        amount={`${o.float && !o.settled_amount ? '≈ ' : ''}${formatAmount(o.settled_amount ?? o.settle_amount)}`}
        label={o.float && !o.settled_amount ? 'You get (estimate)' : 'You get'}
        right
      />
    </div>
  );
}

function Side({ coin, network, amount, label, right }: { coin: string; network: string; amount: string; label: string; right?: boolean }) {
  return (
    <div className={cx('flex min-w-0 items-center gap-2.5', right && 'flex-row-reverse text-right')}>
      <CoinIcon coin={coin} network={network} size={32} />
      <div className="min-w-0">
        <p className="text-xs text-muted">{label}</p>
        <p className="truncate font-semibold tabular-nums">
          {amount} {coin}
        </p>
      </div>
    </div>
  );
}

function Deposit({ o, now }: { o: ExchangeOrder; now: number }) {
  const remaining = new Date(o.expires_at).getTime() - now;
  return (
    <div className="space-y-5 p-6">
      <div className="flex items-center justify-between">
        <p className="flex items-center gap-2 font-medium">
          Send {o.from_coin} <NetworkBadge network={o.from_network} />
        </p>
        <span className={cx('rounded-full px-2.5 py-0.5 text-xs font-medium tabular-nums', remaining < 120_000 ? 'bg-danger-soft text-danger' : 'bg-surface-2 text-muted')}>
          {timeLeft(o.expires_at, now)}
        </span>
      </div>
      <div className="flex justify-center">
        <Qr value={paymentUri(o.from_network, o.from_coin, o.deposit_address, o.deposit_amount)} />
      </div>
      <div className="space-y-3">
        <CopyRow label="Amount" value={o.deposit_amount} display={`${formatAmount(o.deposit_amount, 18)} ${o.from_coin}`} />
        <CopyRow label="Deposit address" value={o.deposit_address} mono />
        {o.deposit_memo && (
          <>
            <CopyRow label="Memo / tag" value={o.deposit_memo} mono />
            <Alert tone="warning">Include the memo exactly, or the deposit can&apos;t be matched to your exchange.</Alert>
          </>
        )}
      </div>
      <p className="text-xs leading-5 text-muted">
        {o.float
          ? `Float rate: send the amount in one transaction before the timer runs out. You get the market rate when ${o.provider_name} exchanges your deposit, so the final ${o.to_coin} amount can differ a little from the estimate.`
          : 'Send the exact amount in one transaction before the timer runs out to keep this rate.'}{' '}
        Your wallet&apos;s network fee is extra.
      </p>
      <Destination o={o} />
      <Timeline status={o.status} />
    </div>
  );
}

function Working({ o }: { o: ExchangeOrder }) {
  return (
    <div className="space-y-5 p-6">
      <div className="flex items-center gap-3">
        <Spinner className="h-5 w-5 text-brand" />
        <p className="font-medium">Deposit received — exchanging</p>
      </div>
      {o.status === 'on_hold' && (
        <Alert tone="warning">
          {o.provider_name} is reviewing this exchange.{' '}
          {o.tracking_url ? (
            <a className="underline" href={o.tracking_url} target="_blank" rel="noreferrer">
              Follow it on {o.provider_name}
            </a>
          ) : (
            `Contact ${o.provider_name} support with this order.`
          )}
        </Alert>
      )}
      {o.status === 'refunding' && <Alert tone="warning">{o.provider_name} is refunding your deposit.</Alert>}
      <Timeline status={o.status} />
      <Destination o={o} />
      {o.deposit_tx_url && (
        <a href={o.deposit_tx_url} target="_blank" rel="noreferrer" className="block text-sm text-brand">
          View your deposit ↗
        </a>
      )}
    </div>
  );
}

function Done({ o }: { o: ExchangeOrder }) {
  return (
    <div className="p-8 text-center">
      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-success-soft text-2xl text-success">✓</div>
      <p className="mt-4 text-lg font-semibold">Exchange complete</p>
      <p className="mt-1 text-sm text-muted">
        {formatAmount(o.settled_amount ?? o.settle_amount)} {o.to_coin} was sent to your address.
      </p>
      <div className="mt-4 text-left">
        <Destination o={o} />
      </div>
      <div className="mt-4 flex justify-center gap-4 text-sm">
        {o.settle_tx_url && (
          <a href={o.settle_tx_url} target="_blank" rel="noreferrer" className="text-brand">
            View payout ↗
          </a>
        )}
        {o.deposit_tx_url && (
          <a href={o.deposit_tx_url} target="_blank" rel="noreferrer" className="text-brand">
            View deposit ↗
          </a>
        )}
      </div>
    </div>
  );
}

function Closed({ o }: { o: ExchangeOrder }) {
  const msg: Record<string, string> = {
    expired: 'This exchange expired before a deposit arrived.',
    refunded: 'Your deposit was refunded.',
    failed: 'This exchange could not be completed.',
  };
  return (
    <div className="p-8 text-center">
      <p className="text-lg font-semibold">{msg[o.status]}</p>
      <p className="mt-1 text-sm text-muted">
        {o.status === 'expired'
          ? `If you already sent ${o.from_coin}, contact ${o.provider_name} support with order ${o.id}.`
          : `Contact ${o.provider_name} support with order ${o.id} if you have questions.`}
      </p>
      <Link href="/exchange" className="mt-6 inline-block text-sm text-brand">
        Start a new exchange
      </Link>
    </div>
  );
}

function Destination({ o }: { o: ExchangeOrder }) {
  return (
    <div className="rounded-xl border border-border px-4 py-3 text-xs">
      <p className="text-muted">
        {o.to_coin} is sent to <NetworkBadge network={o.to_network} />
      </p>
      <p className="mt-1 break-all font-mono">{o.settle_address}</p>
      {o.settle_memo && <p className="mt-1 font-mono text-muted">Memo {o.settle_memo}</p>}
    </div>
  );
}

function CopyRow({ label, value, display, mono }: { label: string; value: string; display?: string; mono?: boolean }) {
  return (
    <div className="rounded-xl bg-surface-2 px-4 py-3">
      <p className="text-xs text-muted">{label}</p>
      <div className="mt-1 flex items-center gap-3">
        <p className={cx('min-w-0 flex-1 break-all', mono ? 'font-mono text-sm' : 'text-lg font-semibold tabular-nums')}>{display ?? value}</p>
        <CopyButton value={value} />
      </div>
    </div>
  );
}

function Timeline({ status }: { status: string }) {
  const idx = Math.max(0, STEPS.findIndex((s) => s.key === (status === 'on_hold' || status === 'refunding' ? 'exchanging' : status)));
  return (
    <ol className="space-y-2.5">
      {STEPS.map((s, i) => (
        <li key={s.key} className="flex items-center gap-3 text-sm">
          <span
            className={cx(
              'flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold',
              i < idx ? 'bg-success text-white' : i === idx ? 'bg-brand text-white' : 'bg-surface-2 text-muted',
            )}
          >
            {i < idx ? '✓' : i === idx ? <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" /> : ''}
          </span>
          <span className={i <= idx ? 'text-text' : 'text-muted'}>{s.label}</span>
        </li>
      ))}
    </ol>
  );
}
