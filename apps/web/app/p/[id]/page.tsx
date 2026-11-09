'use client';

import { useParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { CoinIcon, NetworkBadge } from '@/components/network-badge';
import { paymentUri, Qr } from '@/components/qr';
import { Alert, Button, CopyButton, Input, Spinner, cx } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { assetItem } from '@/components/asset-picker';
import { CoinList } from '@/components/coin-list';
import { rememberAsset } from '@/lib/coin-rank';
import { formatAmount, formatMoney, timeLeft } from '@/lib/format';
import type { Asset, Swap } from '@/lib/types';

interface CheckoutView {
  id: string;
  livemode: boolean;
  status: string;
  merchant_name: string;
  order_id: string;
  description: string | null;
  amount: string;
  currency: string;
  /** The customer picks how much to send; whatever arrives is credited. */
  amount_flexible?: boolean;
  settlement: { coin: string; network: string; expected_amount: string };
  expires_at: string;
  success_url: string | null;
  cancel_url: string | null;
  swap: Swap | null;
}

interface QuoteOption {
  ref: string;
  provider: string;
  provider_name: string;
  deposit_coin: string;
  deposit_network: string;
  deposit_amount: string;
  settle_amount: string;
  rate: string;
  expires_at: string;
  direct?: boolean;
  /** Float rate: settle_amount is an estimate. */
  float?: boolean;
  refund_required?: boolean;
}

interface Quotes {
  quotes: QuoteOption[];
  compared: number;
  /** Flexible payments: the amount these quotes are for. */
  send_amount?: string | null;
  note?: string;
}

interface FiatQuote {
  ref: string;
  provider_name: string;
  fiat_currency: string;
  fiat_amount: string;
  settle_amount: string;
  expires_at: string;
}

const FINAL_OK = ['paid', 'underpaid'];
const FINAL_BAD = ['expired', 'canceled', 'failed', 'refunded'];

function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export default function CheckoutPage() {
  const { id } = useParams<{ id: string }>();
  const view = useApi<CheckoutView>(`/checkout/${id}`, 5000);
  const [changing, setChanging] = useState(false);
  const now = useNow();

  const v = view.data;
  if (view.error && !v) {
    return (
      <Shell>
        <div className="p-8 text-center">
          <p className="font-medium">Payment not found</p>
          <p className="mt-1 text-sm text-muted">Check the link you were given.</p>
        </div>
      </Shell>
    );
  }
  if (!v) {
    return (
      <Shell>
        <div className="flex justify-center p-16 text-muted">
          <Spinner />
        </div>
      </Shell>
    );
  }

  const swap = v.swap;
  const swapPayable = swap?.status === 'awaiting_deposit' && new Date(swap.quote_expires_at).getTime() > now;
  let body: React.ReactNode;
  if (FINAL_OK.includes(v.status)) body = <Success view={v} />;
  else if (FINAL_BAD.includes(v.status) && !(swap && ['confirming', 'exchanging', 'on_hold'].includes(swap.status))) body = <Closed view={v} />;
  else if (v.status === 'processing' || (swap && ['confirming', 'exchanging', 'on_hold', 'refunding'].includes(swap.status))) body = <Progress view={v} swap={swap!} />;
  else if (swapPayable && !changing && swap!.fiat) body = <FiatPayStep swap={swap!} onChange={() => setChanging(true)} />;
  else if (swapPayable && !changing) body = <PayStep view={v} swap={swap!} now={now} onChange={() => setChanging(true)} />;
  else
    body = (
      <SelectStep
        view={v}
        now={now}
        expiredQuote={!!swap && swap.status === 'awaiting_deposit' && !swapPayable}
        onCreated={() => {
          setChanging(false);
          view.reload();
        }}
      />
    );

  return (
    <Shell livemode={v.livemode}>
      <Summary view={v} />
      {body}
    </Shell>
  );
}

function Shell({ children, livemode = true }: { children: React.ReactNode; livemode?: boolean }) {
  return (
    <div className="flex min-h-screen flex-col items-center px-4 py-8 sm:py-14">
      <div className="w-full max-w-md">
        {!livemode && (
          <div className="mb-3 rounded-lg bg-warning-soft px-3 py-1.5 text-center text-xs font-medium text-warning">
            Test payment — no real funds will move
          </div>
        )}
        <div className="overflow-hidden rounded-2xl border border-border bg-surface shadow-xl shadow-black/5">{children}</div>
        <p className="mt-6 text-center text-xs text-muted">
          Secured by <span className="font-medium text-text">ZodyPay</span> · non-custodial
        </p>
      </div>
    </div>
  );
}

function Summary({ view }: { view: CheckoutView }) {
  return (
    <div className="border-b border-border bg-surface-2/60 px-6 py-5">
      <p className="text-sm text-muted">{view.merchant_name}</p>
      <p className="mt-1 text-3xl font-semibold tabular-nums tracking-tight">{formatMoney(view.amount, view.currency)}</p>
      <p className="mt-1 truncate text-sm text-muted">{view.description ?? `Order ${view.order_id}`}</p>
      {view.amount_flexible && <p className="mt-1 text-xs text-muted">Send any amount · you get the best rate</p>}
    </div>
  );
}


function SelectStep({ view, now, expiredQuote, onCreated }: { view: CheckoutView; now: number; expiredQuote: boolean; onCreated: () => void }) {
  const { data, error } = useApi<{
    options: (Asset & { has_memo: boolean; direct?: boolean })[];
    fiat: { provider_name: string; currency: string } | null;
  }>(`/checkout/${view.id}/options`);
  const [selected, setSelected] = useState<(Asset & { direct?: boolean }) | null>(null);
  const [payingFiat, setPayingFiat] = useState(false);
  const [quotes, setQuotes] = useState<Quotes | null>(null);
  const flexible = !!view.amount_flexible;
  const [sendAmt, setSendAmt] = useState('');
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [refund, setRefund] = useState('');
  const [showRefund, setShowRefund] = useState(false);

  const items = useMemo(
    () =>
      (data?.options ?? []).map((o) => ({
        ...assetItem(o),
        tag: o.direct ? <span className="shrink-0 rounded-full bg-success-soft px-2 py-0.5 text-[10px] font-semibold text-success">Direct · no fee</span> : undefined,
      })),
    [data],
  );
  // Direct (no-fee) options get their own section on top.
  const pinned = useMemo(
    () => ({ title: 'Pay directly · no fee', keys: (data?.options ?? []).filter((o) => o.direct).map((o) => `${o.coin}:${o.network}`) }),
    [data],
  );

  async function pick(a: Asset, amount?: string) {
    rememberAsset(a);
    if (!amount) setSendAmt('');
    setSelected(a);
    setQuotes(null);
    setErr(null);
    setLoading(true);
    try {
      const body = { coin: a.coin, network: a.network, ...(flexible && amount ? { amount } : {}) };
      const q = await api<Quotes>(`/checkout/${view.id}/quotes`, { method: 'POST', body });
      setQuotes(q);
      if (flexible && !amount && q.send_amount) setSendAmt(q.send_amount);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function confirm(ref: string) {
    setCreating(true);
    setErr(null);
    try {
      await api(`/checkout/${view.id}/swaps`, { method: 'POST', body: { quote_ref: ref, refund_address: refund.trim() || null } });
      onCreated();
    } catch (e) {
      setErr((e as Error).message);
      setCreating(false);
      // A used or stale quote can't be retried; fetch fresh ones.
      if (selected) void pick(selected);
    }
  }

  const best = quotes?.quotes[0];
  const bestExpired = best && new Date(best.expires_at).getTime() <= now;
  const validAmt = /^\d+(\.\d+)?$/.test(sendAmt.trim()) && Number(sendAmt) > 0;
  const amountChanged = flexible && validAmt && quotes?.send_amount != null && Number(sendAmt) !== Number(quotes.send_amount);
  const needRefund = !!best?.refund_required && !refund.trim();

  if (payingFiat) return <FiatStep view={view} onBack={() => setPayingFiat(false)} onCreated={onCreated} />;

  if (selected) {
    return (
      <div className="space-y-5 p-6">
        <button onClick={() => setSelected(null)} className="text-sm text-muted hover:text-text">
          ← Choose another coin
        </button>
        <div className="flex items-center gap-3">
          <CoinIcon coin={selected.coin} network={selected.network} size={40} />
          <div>
            <p className="text-sm text-muted">Pay with</p>
            <p className="text-lg font-semibold">
              <span className="inline-flex items-center gap-1.5">
                {selected.coin} <NetworkBadge network={selected.network} />
              </span>{' '}
              <span className="font-normal text-muted">on {selected.network_name}</span>
            </p>
          </div>
        </div>
        {loading && (
          <div className="flex items-center gap-3 rounded-xl bg-surface-2 p-4 text-sm text-muted">
            <Spinner className="h-4 w-4" /> {selected.direct ? 'Preparing your payment…' : 'Comparing exchange rates…'}
          </div>
        )}
        {err && <Alert>{err}</Alert>}
        {flexible && (sendAmt || quotes) && (
          <form
            className="space-y-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (validAmt) void pick(selected, sendAmt.trim());
            }}
          >
            <span className="text-sm font-medium">How much {selected.coin} do you send?</span>
            <div className="flex gap-2">
              <Input inputMode="decimal" className="tabular-nums" value={sendAmt} onChange={(e) => setSendAmt(e.target.value)} placeholder="Amount" />
              <Button type="submit" variant={amountChanged ? 'primary' : 'secondary'} disabled={!validAmt || loading}>
                Get rate
              </Button>
            </div>
          </form>
        )}
        {quotes && !best && (
          <Alert tone="warning">{quotes.note ?? `No route is available for ${selected.coin} right now. Please try another coin.`}</Alert>
        )}
        {best && !amountChanged && (
          <>
            <div className="rounded-xl border border-brand/30 bg-brand-soft/40 p-4">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-sm text-muted">You send</span>
                <span className="inline-flex items-center gap-2 text-right text-xl font-semibold tabular-nums">
                  <CoinIcon coin={best.deposit_coin} network={best.deposit_network} size={22} />
                  {formatAmount(best.deposit_amount)} {best.deposit_coin}
                </span>
              </div>
              {best.direct ? (
                <p className="mt-3 text-xs text-muted">
                  Direct transfer to {view.merchant_name} · no exchange, no fees · send this exact amount (the last digits identify
                  your payment)
                </p>
              ) : (
                <>
                  <div className="mt-2 flex items-baseline justify-between gap-3 text-sm">
                    <span className="text-muted">{flexible ? 'You receive' : 'Merchant receives'}</span>
                    <span className="inline-flex items-center gap-1.5 tabular-nums">
                      <CoinIcon coin={view.settlement.coin} network={view.settlement.network} size={16} />
                      {best.float ? '≈' : ''}
                      {formatAmount(best.settle_amount, 6)} {view.settlement.coin}
                    </span>
                  </div>
                  <p className="mt-3 text-xs text-muted">
                    Best rate of {quotes.compared} quote{quotes.compared === 1 ? '' : 's'} · via {best.provider_name} ·{' '}
                    {best.float ? 'float rate: an estimate, set when your coins are exchanged' : 'fixed rate'} · exchange and payout fees included
                    {!bestExpired && !best.float && ` · locked for ${timeLeft(best.expires_at, now)}`}
                  </p>
                </>
              )}
            </div>
            {quotes.quotes.length > 1 && (
              <details className="text-sm">
                <summary className="cursor-pointer text-muted">Compare {quotes.quotes.length} quotes</summary>
                <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
                  {quotes.quotes.map((qt, i) => (
                    <li key={qt.ref} className="flex justify-between px-3 py-2">
                      <span>
                        {qt.provider_name} {flexible && <span className="text-xs text-muted">{qt.float ? 'float' : 'fixed'}</span>}{' '}
                        {i === 0 && <span className="text-xs text-success">best</span>}
                      </span>
                      <span className="tabular-nums">
                        {flexible ? `${qt.float ? '≈' : ''}${formatAmount(qt.settle_amount, 6)} ${view.settlement.coin}` : formatAmount(qt.deposit_amount)}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {best.direct ? null : showRefund || best.refund_required ? (
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">
                  Refund address ({selected.coin} on {selected.network_name}){best.refund_required ? ' · required for this rate' : ''}
                </span>
                <Input spellCheck={false} className="font-mono" value={refund} onChange={(e) => setRefund(e.target.value)} placeholder="Your wallet address" />
                <span className="block text-xs text-muted">Used only if the exchange has to return your funds.</span>
              </label>
            ) : (
              <button onClick={() => setShowRefund(true)} className="text-sm text-brand">
                + Add a refund address (recommended)
              </button>
            )}
            {bestExpired ? (
              <Button className="w-full" onClick={() => pick(selected)}>
                Refresh rate
              </Button>
            ) : (
              <Button className="h-12 w-full text-base" loading={creating} disabled={needRefund} onClick={() => confirm(best.ref)}>
                Continue to payment
              </Button>
            )}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="p-6">
      {expiredQuote && (
        <div className="mb-4">
          <Alert tone="warning">Your previous quote expired. If you already sent funds, keep this page open — we&apos;ll update it automatically.</Alert>
        </div>
      )}
      <p className="mb-3 font-medium">Choose how to pay</p>
      {data?.fiat && (
        <button
          onClick={() => setPayingFiat(true)}
          className="mb-4 flex w-full items-center justify-between gap-3 rounded-xl border border-brand/40 bg-brand-soft/40 p-4 text-left hover:border-brand"
        >
          <span>
            <span className="block font-medium">Pay by card or bank</span>
            <span className="block text-xs text-muted">No crypto needed · Pay in {data.fiat.currency} · via {data.fiat.provider_name}</span>
          </span>
          <span aria-hidden className="text-muted">→</span>
        </button>
      )}
      {!data && !error && (
        <div className="flex justify-center p-8 text-muted">
          <Spinner />
        </div>
      )}
      {error && <Alert>{error.message}</Alert>}
      {data && data.options.length === 0 && (
        <p className="p-6 text-center text-sm text-muted">No payment methods are available for this merchant right now. Please try again later.</p>
      )}
      {data && data.options.length > 0 && (
        <CoinList
          items={items}
          pinned={pinned}
          maxHeight="max-h-[400px]"
          onPick={(i) => {
            const o = data.options.find((x) => `${x.coin}:${x.network}` === i.key);
            if (o) void pick(o);
          }}
        />
      )}
      {view.cancel_url && (
        <a href={view.cancel_url} className="mt-4 block text-center text-sm text-muted hover:text-text">
          Cancel and return to {view.merchant_name}
        </a>
      )}
    </div>
  );
}

function FiatStep({ view, onBack, onCreated }: { view: CheckoutView; onBack: () => void; onCreated: () => void }) {
  const [quote, setQuote] = useState<FiatQuote | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    api<FiatQuote>(`/checkout/${view.id}/fiat/quotes`, { method: 'POST' })
      .then(setQuote)
      .catch((e: Error) => setErr(e.message));
  }, [view.id]);

  async function start() {
    if (!quote) return;
    setCreating(true);
    setErr(null);
    try {
      const swap = await api<Swap>(`/checkout/${view.id}/fiat/orders`, { method: 'POST', body: { quote_ref: quote.ref } });
      onCreated();
      if (swap.checkout_url) window.location.href = swap.checkout_url;
    } catch (e) {
      setErr((e as Error).message);
      setCreating(false);
    }
  }

  return (
    <div className="space-y-5 p-6">
      <button onClick={onBack} className="text-sm text-muted hover:text-text">
        ← Choose another way to pay
      </button>
      <p className="text-lg font-semibold">Pay by card or bank</p>
      {!quote && !err && (
        <div className="flex items-center gap-3 rounded-xl bg-surface-2 p-4 text-sm text-muted">
          <Spinner className="h-4 w-4" /> Getting your price…
        </div>
      )}
      {err && <Alert>{err}</Alert>}
      {quote && (
        <>
          <div className="rounded-xl border border-brand/30 bg-brand-soft/40 p-4">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm text-muted">You pay about</span>
              <span className="text-xl font-semibold tabular-nums">{formatMoney(quote.fiat_amount, quote.fiat_currency)}</span>
            </div>
            <div className="mt-2 flex items-baseline justify-between gap-3 text-sm">
              <span className="text-muted">Merchant receives</span>
              <span className="tabular-nums">
                {formatAmount(quote.settle_amount, 6)} {view.settlement.coin}
              </span>
            </div>
            <p className="mt-3 text-xs text-muted">
              Paid securely on {quote.provider_name}&apos;s page. The final price is shown there, and {quote.provider_name} may ask you to verify
              your identity.
            </p>
          </div>
          <Button className="h-12 w-full text-base" loading={creating} onClick={start}>
            Continue to {quote.provider_name}
          </Button>
        </>
      )}
    </div>
  );
}

function FiatPayStep({ swap, onChange }: { swap: Swap; onChange: () => void }) {
  return (
    <div className="space-y-5 p-6">
      <p className="font-medium">Finish paying on {swap.provider_name}</p>
      <p className="text-sm text-muted">
        Complete your {formatMoney(swap.deposit_amount, swap.deposit_coin)} card or bank payment there. This page updates automatically.
      </p>
      {swap.checkout_url && (
        <a
          href={swap.checkout_url}
          className="flex h-12 w-full items-center justify-center rounded-lg bg-brand text-base font-medium text-white hover:bg-brand-strong"
        >
          Continue to {swap.provider_name}
        </a>
      )}
      <Timeline status={swap.status} fiat />
      <button onClick={onChange} className="text-xs text-muted hover:text-text">
        Choose another way to pay
      </button>
    </div>
  );
}

function PayStep({ view, swap, now, onChange }: { view: CheckoutView; swap: Swap; now: number; onChange: () => void }) {
  const uri = paymentUri(swap.deposit_network, swap.deposit_coin, swap.deposit_address, swap.deposit_amount);
  const remaining = new Date(swap.quote_expires_at).getTime() - now;
  return (
    <div className="space-y-5 p-6">
      <div className="flex items-center justify-between">
        <p className="flex items-center gap-2 font-medium">
          <CoinIcon coin={swap.deposit_coin} network={swap.deposit_network} size={28} />
          Send {swap.deposit_coin} <NetworkBadge network={swap.deposit_network} />
        </p>
        <span className={cx('rounded-full px-2.5 py-0.5 text-xs font-medium tabular-nums', remaining < 120_000 ? 'bg-danger-soft text-danger' : 'bg-surface-2 text-muted')}>
          {timeLeft(swap.quote_expires_at, now)}
        </span>
      </div>

      <div className="flex justify-center">
        <Qr value={uri} />
      </div>

      <div className="space-y-3">
        <CopyRow label="Amount" value={swap.deposit_amount} display={`${formatAmount(swap.deposit_amount)} ${swap.deposit_coin}`} />
        <CopyRow label="Address" value={swap.deposit_address} mono />
        {swap.deposit_memo && (
          <>
            <CopyRow label="Memo / tag" value={swap.deposit_memo} mono />
            <Alert tone="warning">Include the memo exactly, or your payment cannot be credited.</Alert>
          </>
        )}
      </div>

      {swap.direct ? (
        <Alert tone="warning">
          Send <strong>exactly {formatAmount(swap.deposit_amount, 18)} {swap.deposit_coin}</strong> in one transaction: the last digits identify
          your payment. If you send from an exchange, make sure this exact amount arrives (add the withdrawal fee on top).
        </Alert>
      ) : (
        <p className="text-xs leading-5 text-muted">
          Send the exact amount in a single transaction from a wallet you control. Your wallet&apos;s network fee is
          extra. This page updates automatically.
        </p>
      )}

      <Timeline status={swap.status} direct={swap.direct} />

      <div className="flex items-center justify-between text-xs text-muted">
        <span>
          {swap.direct ? 'Direct transfer · no exchange' : 'Exchange by '}
          {swap.direct ? null : swap.tracking_url ? (
            <a href={swap.tracking_url} target="_blank" rel="noreferrer" className="text-brand">
              {swap.provider_name}
            </a>
          ) : (
            swap.provider_name
          )}
        </span>
        <button onClick={onChange} className="hover:text-text">
          Change coin
        </button>
      </div>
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

const STEPS = [
  { key: 'awaiting_deposit', label: 'Waiting for your payment' },
  { key: 'confirming', label: 'Confirming on the blockchain' },
  { key: 'exchanging', label: 'Exchanging' },
  { key: 'settled', label: 'Paid' },
];

function Timeline({ status, direct, fiat }: { status: string; direct?: boolean; fiat?: boolean }) {
  // Direct transfers have no exchange step; card and bank payments have no deposit to confirm on-chain.
  const steps = direct ? STEPS.filter((s) => s.key !== 'exchanging') : fiat ? STEPS.filter((s) => s.key !== 'confirming') : STEPS;
  const idx = Math.max(0, steps.findIndex((s) => s.key === (status === 'on_hold' ? 'exchanging' : status)));
  return (
    <ol className="space-y-2.5">
      {steps.map((s, i) => (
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

function Progress({ view, swap }: { view: CheckoutView; swap: Swap }) {
  return (
    <div className="space-y-5 p-6">
      <div className="flex items-center gap-3">
        <Spinner className="h-5 w-5 text-brand" />
        <p className="font-medium">Payment received — processing</p>
      </div>
      <p className="text-sm text-muted">
        {swap.fiat
          ? `${swap.provider_name} received your payment and is sending the crypto to ${view.merchant_name}. You can safely close this page.`
          : swap.direct
          ? `We detected your ${swap.deposit_coin} payment and are waiting for blockchain confirmations. You can safely close this page.`
          : `We detected your ${swap.deposit_coin} deposit. The exchange is completing; this usually takes a few minutes. You can safely close this page.`}
      </p>
      {swap.status === 'on_hold' && (
        <Alert tone="warning">
          The exchange provider is reviewing this transaction.{' '}
          {swap.tracking_url ? (
            <a className="underline" href={swap.tracking_url} target="_blank" rel="noreferrer">
              Follow it on {swap.provider_name}
            </a>
          ) : (
            `Contact ${swap.provider_name} support with order ${swap.id}.`
          )}
        </Alert>
      )}
      {swap.status === 'refunding' && <Alert tone="warning">The provider is refunding this deposit.</Alert>}
      <Timeline status={swap.status} direct={swap.direct} fiat={swap.fiat} />
      {swap.deposit_tx_url && (
        <a href={swap.deposit_tx_url} target="_blank" rel="noreferrer" className="block text-sm text-brand">
          View your transaction ↗
        </a>
      )}
      <p className="text-xs text-muted">Order {view.order_id}</p>
    </div>
  );
}

function Success({ view }: { view: CheckoutView }) {
  const [left, setLeft] = useState(6);
  useEffect(() => {
    if (!view.success_url) return;
    const t = setInterval(() => setLeft((n) => n - 1), 1000);
    return () => clearInterval(t);
  }, [view.success_url]);
  useEffect(() => {
    if (view.success_url && left <= 0) window.location.href = view.success_url;
  }, [left, view.success_url]);

  return (
    <div className="p-8 text-center">
      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-success-soft text-2xl text-success">✓</div>
      <p className="mt-4 text-lg font-semibold">{view.status === 'paid' ? 'Payment complete' : 'Payment received'}</p>
      <p className="mt-1 text-sm text-muted">
        {view.status === 'paid'
          ? `${view.merchant_name} has received your payment.`
          : `The amount received was lower than expected. ${view.merchant_name} will be in touch.`}
      </p>
      {view.swap?.deposit_tx_url && (
        <a href={view.swap.deposit_tx_url} target="_blank" rel="noreferrer" className="mt-3 inline-block text-sm text-brand">
          View transaction ↗
        </a>
      )}
      {view.success_url && (
        <a
          href={view.success_url}
          className="mt-6 flex h-10 w-full items-center justify-center rounded-lg bg-brand text-sm font-medium text-white hover:bg-brand-strong"
        >
          Return to {view.merchant_name}
          {left > 0 ? ` (${left})` : ''}
        </a>
      )}
    </div>
  );
}

function Closed({ view }: { view: CheckoutView }) {
  const msg: Record<string, string> = {
    expired: 'This payment link has expired.',
    canceled: 'This payment was canceled by the merchant.',
    failed: 'This payment could not be completed.',
    refunded: 'This payment was refunded.',
  };
  return (
    <div className="p-8 text-center">
      <p className="text-lg font-semibold">{msg[view.status] ?? 'This payment is closed.'}</p>
      <p className="mt-1 text-sm text-muted">If you already sent funds, contact {view.merchant_name} with order {view.order_id}.</p>
      {view.cancel_url && (
        <a href={view.cancel_url} className="mt-6 inline-block text-sm text-brand">
          Return to {view.merchant_name}
        </a>
      )}
    </div>
  );
}
