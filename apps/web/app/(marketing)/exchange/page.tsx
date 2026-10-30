'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AssetPicker } from '@/components/asset-picker';
import { DexSwap } from '@/components/dex-swap';
import { CoinIcon } from '@/components/network-badge';
import { Alert, Button, Input, Spinner, cx } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { formatAmount, timeLeft } from '@/lib/format';
import type { ExchangeAsset, ExchangeOrder, ExchangeQuote } from '@/lib/types';

interface QuoteResult {
  quotes: ExchangeQuote[];
  compared: number;
  /** Services that didn't quote, e.g. because the amount is under their minimum. */
  skipped: {
    provider: string;
    provider_name: string;
    reason: string;
    min: string | null;
    max: string | null;
  }[];
}

function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

const eta = (q: ExchangeQuote) => (q.eta_minutes == null ? 'Speed unknown' : `≈ ${q.eta_minutes} min`);

export default function ExchangePage() {
  const router = useRouter();
  const now = useNow();
  const { data, error } = useApi<{
    livemode: boolean;
    assets: ExchangeAsset[];
  }>('/exchange/assets');
  const sendable = useMemo(() => (data?.assets ?? []).filter((a) => a.can_send), [data]);
  const receivable = useMemo(() => (data?.assets ?? []).filter((a) => a.can_receive), [data]);

  const [tab, setTab] = useState<'instant' | 'dex'>('instant');
  const [from, setFrom] = useState({ coin: 'USDT', network: 'tron' });
  const [to, setTo] = useState({ coin: 'BTC', network: 'bitcoin' });
  const [amount, setAmount] = useState('100');
  const [float, setFloat] = useState(false);
  const [result, setResult] = useState<QuoteResult | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [address, setAddress] = useState('');
  const [memo, setMemo] = useState('');
  const [refund, setRefund] = useState('');
  const [creating, setCreating] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const seq = useRef(0);

  const toAsset = receivable.find((a) => a.coin === to.coin && a.network === to.network);
  const fromAsset = sendable.find((a) => a.coin === from.coin && a.network === from.network);
  const validAmount = /^\d+(\.\d+)?$/.test(amount.trim()) && Number(amount) > 0;
  const same = from.coin === to.coin && from.network === to.network;

  // Re-quote shortly after the pair or amount stops changing; ignore answers to older requests.
  useEffect(() => {
    if (!data || !validAmount || same) {
      setResult(null);
      return;
    }
    const id = ++seq.current;
    setQuoting(true);
    setQuoteErr(null);
    const t = setTimeout(async () => {
      try {
        const r = await api<QuoteResult>('/exchange/quotes', {
          method: 'POST',
          body: { from, to, amount: amount.trim(), float },
        });
        if (id !== seq.current) return;
        setResult(r);
        setPicked(r.quotes.find((q) => q.recommended)?.ref ?? null);
      } catch (e) {
        if (id === seq.current) {
          setResult(null);
          setQuoteErr((e as Error).message);
        }
      } finally {
        if (id === seq.current) setQuoting(false);
      }
    }, 600);
    return () => clearTimeout(t);
  }, [data, from, to, amount, float, validAmount, same, refreshTick]);

  const chosen = result?.quotes.find((q) => q.ref === picked) ?? null;
  const chosenExpired = !!chosen && new Date(chosen.expires_at).getTime() <= now + 15_000;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!chosen) return;
    if (chosenExpired) return setRefreshTick((n) => n + 1);
    setCreating(true);
    setCreateErr(null);
    try {
      const order = await api<ExchangeOrder>('/exchange/orders', {
        method: 'POST',
        body: {
          quote_ref: chosen.ref,
          address: address.trim(),
          memo: memo.trim() || null,
          refund_address: refund.trim() || null,
        },
      });
      router.push(`/exchange/${order.id}`);
    } catch (err) {
      setCreateErr((err as Error).message);
      setCreating(false);
      // Quotes are single-use, so a failed attempt needs fresh ones.
      setRefreshTick((n) => n + 1);
    }
  }

  return (
    <div className="mx-auto max-w-xl px-4 py-10 sm:py-14">
      <div className="mb-6 text-center">
        <h1 className="text-3xl font-semibold tracking-tight">Exchange crypto</h1>
        <p className="mt-2 text-sm text-muted">
          No account, no sign-up. We compare rates from several exchange services and pick the best payout and speed for you.
        </p>
      </div>

      <div role="tablist" className="mb-4 grid grid-cols-2 gap-1 rounded-xl border border-border bg-surface p-1 text-sm">
        {[
          {
            id: 'instant' as const,
            label: 'Instant exchange',
            hint: 'Any coin, any chain · send to an address',
          },
          {
            id: 'dex' as const,
            label: 'Wallet swap (DEX)',
            hint: 'Uniswap & aggregators · sign in your wallet',
          },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={cx('rounded-lg px-3 py-2 text-center', tab === t.id ? 'bg-brand text-white' : 'text-muted hover:text-text')}
          >
            <span className="font-medium">{t.label}</span>
            <span className={cx('block text-[11px]', tab === t.id ? 'text-white/80' : 'text-muted')}>{t.hint}</span>
          </button>
        ))}
      </div>

      {tab === 'dex' ? (
        <DexSwap />
      ) : (
        <>
          {data && !data.livemode && (
            <div className="mb-4">
              <Alert tone="info">Test mode: no live exchange services are configured, so orders here are simulated.</Alert>
            </div>
          )}
          {error && <Alert>{error.message}</Alert>}

          <form onSubmit={submit} className="space-y-4 rounded-2xl border border-border bg-surface p-4 shadow-sm sm:p-6">
            <div className="space-y-2">
              <p className="text-sm font-medium">You send</p>
              <div className="grid gap-2 sm:grid-cols-[1fr_1.3fr]">
                <Input
                  inputMode="decimal"
                  aria-label="Amount to send"
                  className="h-12 text-lg tabular-nums"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value.replace(',', '.'))}
                  placeholder="0.0"
                />
                {data ? (
                  <AssetPicker
                    assets={sendable}
                    coin={from.coin}
                    network={from.network}
                    onChange={(coin, network) => setFrom({ coin, network })}
                  />
                ) : (
                  <div className="flex h-12 items-center justify-center rounded-lg border border-border">
                    <Spinner className="h-4 w-4" />
                  </div>
                )}
              </div>
            </div>

            <div className="flex justify-center">
              <button
                type="button"
                aria-label="Swap direction"
                onClick={() => {
                  setFrom(to);
                  setTo(from);
                }}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-border bg-surface-2 text-muted hover:text-text"
              >
                ⇅
              </button>
            </div>

            <div className="space-y-2">
              <p className="text-sm font-medium">You get</p>
              <div className="grid gap-2 sm:grid-cols-[1fr_1.3fr]">
                <div className="flex h-12 items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 text-lg tabular-nums">
                  {quoting ? (
                    <Spinner className="h-4 w-4" />
                  ) : chosen ? (
                    `${chosen.float ? '≈ ' : ''}${formatAmount(chosen.settle_amount)}`
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </div>
                {data ? (
                  <AssetPicker
                    assets={receivable}
                    coin={to.coin}
                    network={to.network}
                    onChange={(coin, network) => setTo({ coin, network })}
                  />
                ) : (
                  <div className="h-12 rounded-lg border border-border" />
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <div role="radiogroup" aria-label="Rate type" className="grid grid-cols-2 gap-1 rounded-lg bg-surface-2 p-1 text-sm">
                {[
                  { v: false, label: 'Fixed rate', hint: 'Amount guaranteed' },
                  {
                    v: true,
                    label: 'Float rate',
                    hint: 'Lower fee, may change',
                  },
                ].map((o) => (
                  <button
                    key={o.label}
                    type="button"
                    role="radio"
                    aria-checked={float === o.v}
                    onClick={() => setFloat(o.v)}
                    className={cx(
                      'rounded-md px-3 py-1.5 text-center',
                      float === o.v ? 'bg-surface font-medium shadow-sm' : 'text-muted hover:text-text',
                    )}
                  >
                    {o.label}
                    <span className="block text-[11px] font-normal text-muted">{o.hint}</span>
                  </button>
                ))}
              </div>
              {float && (
                <p className="text-xs text-muted">
                  Float amounts are estimates: the final payout is set by the market rate when your deposit is exchanged, so it can end up a
                  little higher or lower.
                </p>
              )}
            </div>

            {same && <Alert tone="warning">Pick two different coins.</Alert>}
            {quoteErr && <Alert>{quoteErr}</Alert>}
            {result && !quoting && result.quotes.length === 0 && (
              <Alert tone="warning">No service offers this swap for that amount right now.</Alert>
            )}

            {result && result.quotes.length > 0 && (
              <div className={cx('space-y-2', quoting && 'opacity-60')}>
                <p className="text-xs text-muted">
                  {result.quotes.length} of {result.compared} service
                  {result.compared === 1 ? '' : 's'} quoted · {result.quotes[0]?.float ? 'float-rate estimates' : 'fixed rates'}, all fees
                  included
                </p>
                <div role="radiogroup" className="space-y-2">
                  {result.quotes.map((q) => (
                    <button
                      key={q.ref}
                      type="button"
                      role="radio"
                      aria-checked={q.ref === picked}
                      onClick={() => setPicked(q.ref)}
                      className={cx(
                        'flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left',
                        q.ref === picked ? 'border-brand bg-brand-soft/40' : 'border-border hover:bg-surface-2',
                      )}
                    >
                      <span
                        className={cx(
                          'h-4 w-4 shrink-0 rounded-full border-2',
                          q.ref === picked ? 'border-brand bg-brand' : 'border-border',
                        )}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                          {q.provider_name}
                          {q.recommended && <Tag tone="brand">Recommended</Tag>}
                          {q.best_rate && <Tag tone="success">Best rate</Tag>}
                          {q.fastest && <Tag tone="info">Fastest</Tag>}
                        </span>
                        <span
                          className="block text-xs text-muted"
                          title={
                            q.eta_source === 'measured'
                              ? 'Median of recent ZodyPay exchanges'
                              : q.eta_source === 'provider'
                                ? "Provider's estimate"
                                : undefined
                          }
                        >
                          {eta(q)} · 1 {from.coin} = {formatAmount(q.rate)} {to.coin}
                        </span>
                      </span>
                      <span className="text-right text-sm font-semibold tabular-nums">
                        {q.float && '≈ '}
                        {formatAmount(q.settle_amount)} <span className="font-normal text-muted">{to.coin}</span>
                      </span>
                    </button>
                  ))}
                </div>
                {chosen && (
                  <p className="text-xs text-muted">
                    {chosenExpired
                      ? 'Quote expired — it will refresh when you continue.'
                      : chosen.float
                        ? `Estimate valid for ${timeLeft(chosen.expires_at, now)}.`
                        : `Rate locked for ${timeLeft(chosen.expires_at, now)} after you continue.`}
                  </p>
                )}
              </div>
            )}

            {result && !quoting && result.skipped.length > 0 && (
              <ul className="space-y-1 rounded-xl border border-dashed border-border px-3 py-2 text-xs text-muted">
                {result.skipped.map((x) => (
                  <li key={x.provider} className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      <span className="font-medium text-text">{x.provider_name}</span> didn&apos;t quote: {x.reason}
                    </span>
                    {(x.min ?? x.max) && (
                      <button type="button" className="text-brand hover:underline" onClick={() => setAmount((x.min ?? x.max)!)}>
                        Use {formatAmount((x.min ?? x.max)!)} {from.coin}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}

            {chosen && (
              <div className="space-y-3 border-t border-border pt-4">
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">
                    Your {to.coin} address
                    {toAsset ? ` on ${toAsset.network_name}` : ''}
                  </span>
                  <Input
                    required
                    spellCheck={false}
                    autoComplete="off"
                    className="font-mono"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    placeholder="Where the exchanged coins are sent"
                  />
                </label>
                {toAsset?.has_memo && (
                  <label className="block space-y-1.5">
                    <span className="text-sm font-medium">Memo / destination tag</span>
                    <Input
                      spellCheck={false}
                      className="font-mono"
                      value={memo}
                      onChange={(e) => setMemo(e.target.value)}
                      placeholder="Only if your wallet or exchange needs one"
                    />
                  </label>
                )}
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">
                    Refund address <span className="font-normal text-muted">(recommended)</span>
                  </span>
                  <Input
                    spellCheck={false}
                    autoComplete="off"
                    className="font-mono"
                    value={refund}
                    onChange={(e) => setRefund(e.target.value)}
                    placeholder={`Your ${from.coin} address${fromAsset ? ` on ${fromAsset.network_name}` : ''}`}
                  />
                  <span className="block text-xs text-muted">Used only if the service has to send your {from.coin} back.</span>
                </label>
                {createErr && <Alert>{createErr}</Alert>}
                <Button type="submit" className="h-12 w-full text-base" loading={creating} disabled={!address.trim() || quoting}>
                  {chosenExpired ? (
                    'Refresh rate'
                  ) : (
                    <span className="inline-flex items-center gap-2">
                      <CoinIcon coin={from.coin} network={from.network} size={20} /> Exchange via {chosen.provider_name}
                    </span>
                  )}
                </Button>
              </div>
            )}
          </form>

          <div className="mt-6 space-y-2 text-xs leading-5 text-muted">
            <p>
              ZodyPay doesn&apos;t ask for an account or ID and never holds your coins: you send them to the service you picked, and it pays
              out to your address. Each service runs the swap under its own terms and can pause one for review in rare cases.
            </p>
            <p>Double-check the address and network. Coins sent to a wrong address can&apos;t be recovered.</p>
          </div>
        </>
      )}
    </div>
  );
}

function Tag({ tone, children }: { tone: 'brand' | 'success' | 'info'; children: React.ReactNode }) {
  const cls = {
    brand: 'bg-brand text-white',
    success: 'bg-success-soft text-success',
    info: 'bg-surface-2 text-text',
  }[tone];
  return <span className={cx('rounded-full px-2 py-0.5 text-[10px] font-semibold', cls)}>{children}</span>;
}
