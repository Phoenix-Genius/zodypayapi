'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, Input, Spinner, cx } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { formatAmount, shorten } from '@/lib/format';
import { connectSolana, signAndSend, solanaWallets, type SolWallet } from '@/lib/solana-wallet';
import { TokenPicker, type Token } from './token-picker';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

interface Quote {
  ref: string;
  provider_name: string;
  route: string | null;
  buy_amount: string;
  gas_usd: number | null;
  net_usd: number | null;
}
interface QuoteResult {
  sell_usd: number | null;
  quotes: Quote[];
  skipped: { provider: string; provider_name: string; reason: string }[];
}

const usd = (n: number | null) => (n == null ? '—' : `$${n < 0.01 && n > 0 ? '<0.01' : n.toFixed(2)}`);
const isRejection = (e: unknown) => (e as { code?: number }).code === 4001 || /reject|cancel/i.test(String((e as Error)?.message));

/** Solana swaps through Jupiter, signed by Phantom, Solflare or Backpack. */
export function SolanaSwap({ networkPicker }: { networkPicker: ReactNode }) {
  const tokens = useApi<{ tokens: Token[] }>('/exchange/dex/tokens?network=solana');
  const [extra, setExtra] = useState<Token[]>([]);
  const list = useMemo(() => {
    const base = tokens.data?.tokens ?? [];
    return [...base, ...extra.filter((e) => !base.some((t) => t.address === e.address))];
  }, [tokens.data, extra]);
  const [sell, setSell] = useState(SOL);
  const [buy, setBuy] = useState(USDC);
  const [amount, setAmount] = useState('0.1');
  const [slippage, setSlippage] = useState(50);
  const [wallets, setWallets] = useState<SolWallet[]>([]);
  const [wallet, setWallet] = useState<SolWallet | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [result, setResult] = useState<QuoteResult | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);

  // Wallet extensions inject a moment after load.
  useEffect(() => {
    setWallets(solanaWallets());
    const t = setTimeout(() => setWallets(solanaWallets()), 500);
    return () => clearTimeout(t);
  }, []);

  const sellTok = list.find((t) => t.address === sell);
  const buyTok = list.find((t) => t.address === buy);
  const valid = /^\d+(\.\d+)?$/.test(amount.trim()) && Number(amount) > 0;

  useEffect(() => {
    if (!sellTok || !buyTok || !valid || sell === buy) return setResult(null);
    const id = ++seq.current;
    setQuoting(true);
    setErr(null);
    const t = setTimeout(async () => {
      try {
        const r = await api<QuoteResult>('/exchange/dex/quotes', {
          method: 'POST',
          body: { network: 'solana', sell, buy, amount: amount.trim(), slippage_bps: slippage },
        });
        if (id === seq.current) setResult(r);
      } catch (e) {
        if (id === seq.current) setErr((e as Error).message);
      } finally {
        if (id === seq.current) setQuoting(false);
      }
    }, 600);
    return () => clearTimeout(t);
  }, [sell, buy, amount, slippage, valid, sellTok, buyTok, tick]);

  // Jupiter quotes live a minute on the server.
  useEffect(() => {
    if (!result || step) return;
    const t = setTimeout(() => setTick((n) => n + 1), 30_000);
    return () => clearTimeout(t);
  }, [result, step]);

  const quote = result?.quotes[0] ?? null;

  async function doConnect(w: SolWallet) {
    setErr(null);
    try {
      setAccount(await connectSolana(w));
      setWallet(w);
    } catch (e) {
      if (!isRejection(e)) setErr((e as Error).message);
    }
  }

  async function swap() {
    if (!quote || !wallet || !account) return;
    setErr(null);
    setDone(null);
    try {
      setStep('Preparing the swap…');
      const b = await api<{ solana_tx: string; min_buy_amount: string }>('/exchange/dex/build', { method: 'POST', body: { ref: quote.ref, taker: account } });
      setStep(`Confirm in ${wallet.name} (at least ${formatAmount(b.min_buy_amount)} ${buyTok?.symbol})…`);
      const sig = await signAndSend(wallet, b.solana_tx);
      setStep('Confirming on Solana…');
      const end = Date.now() + 3 * 60_000;
      for (;;) {
        const st = await api<{ status: string }>(`/exchange/dex/sol-status?sig=${sig}`).catch(() => null);
        if (st?.status === 'done') break;
        if (st?.status === 'failed') throw new Error('The swap failed on-chain (price moved past your slippage limit). Only the network fee was spent.');
        if (Date.now() > end) throw new Error('Still not confirmed. Check the transaction in your wallet.');
        await new Promise((r) => setTimeout(r, 2000));
      }
      setDone(`https://solscan.io/tx/${sig}`);
      setTick((n) => n + 1);
    } catch (e) {
      if (!isRejection(e)) setErr((e as Error).message);
    } finally {
      setStep(null);
    }
  }

  return (
    <div className="space-y-4 rounded-2xl border border-border bg-surface p-4 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">{networkPicker}</div>
        {account ? (
          <span className="rounded-full bg-surface-2 px-3 py-1.5 font-mono text-xs">{shorten(account, 4, 4)}</span>
        ) : (
          wallets.map((w) => (
            <Button key={w.id} type="button" variant="secondary" onClick={() => doConnect(w)}>
              Connect {w.name}
            </Button>
          ))
        )}
      </div>
      {wallets.length === 0 && <Alert tone="info">Solana swaps need a Solana wallet extension such as Phantom, Solflare or Backpack.</Alert>}

      <div className="space-y-2">
        <p className="text-sm font-medium">You sell</p>
        <div className="grid gap-2 sm:grid-cols-[1fr_1.3fr]">
          <Input inputMode="decimal" aria-label="Amount to sell" className="h-12 text-lg tabular-nums" value={amount} onChange={(e) => setAmount(e.target.value.replace(',', '.'))} />
          <TokenPicker tokens={list} network="solana" value={sell} onChange={(t) => (setExtra((x) => [...x, t]), setSell(t.address))} loading={!tokens.data} />
        </div>
        {result?.sell_usd != null && <p className="text-xs text-muted">≈ {usd(result.sell_usd)}</p>}
      </div>
      <div className="flex justify-center">
        <button
          type="button"
          aria-label="Swap direction"
          onClick={() => {
            setSell(buy);
            setBuy(sell);
          }}
          className="flex h-9 w-9 items-center justify-center rounded-full border border-border bg-surface-2 text-muted hover:text-text"
        >
          ⇅
        </button>
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium">You get</p>
        <div className="grid gap-2 sm:grid-cols-[1fr_1.3fr]">
          <div className="flex h-12 items-center rounded-lg border border-border bg-surface-2 px-3 text-lg tabular-nums">
            {quoting ? <Spinner className="h-4 w-4" /> : quote ? formatAmount(quote.buy_amount) : <span className="text-muted">—</span>}
          </div>
          <TokenPicker tokens={list} network="solana" value={buy} onChange={(t) => (setExtra((x) => [...x, t]), setBuy(t.address))} loading={!tokens.data} />
        </div>
      </div>

      <div className="flex items-center justify-between text-xs text-muted">
        <span>Max slippage</span>
        <div className="flex gap-1">
          {[10, 50, 100].map((b) => (
            <button key={b} type="button" onClick={() => setSlippage(b)} className={cx('rounded-md px-2 py-1', slippage === b ? 'bg-brand text-white' : 'bg-surface-2 hover:text-text')}>
              {b / 100}%
            </button>
          ))}
        </div>
      </div>

      {err && <Alert>{err}</Alert>}
      {quote && (
        <div className="flex items-center justify-between rounded-xl border border-brand bg-brand-soft/40 px-3 py-2.5 text-sm">
          <span>
            <span className="font-medium">{quote.provider_name}</span>
            <span className="block text-xs text-muted">
              {quote.route ? `${quote.route} · ` : ''}fees ≈ {usd(quote.gas_usd)}
            </span>
          </span>
          <span className="text-right tabular-nums">
            <span className="font-semibold">{formatAmount(quote.buy_amount)}</span>
            <span className="block text-xs text-muted">net {usd(quote.net_usd)}</span>
          </span>
        </div>
      )}
      {result && !quoting && result.skipped.map((x) => (
        <p key={x.provider} className="text-xs text-muted">
          <span className="font-medium text-text">{x.provider_name}</span> didn&apos;t quote: {x.reason}
        </p>
      ))}
      {step && (
        <div className="flex items-center gap-3 rounded-xl bg-surface-2 p-3 text-sm">
          <Spinner className="h-4 w-4" /> {step}
        </div>
      )}
      {done && (
        <Alert tone="success">
          Swap complete.{' '}
          <a className="underline" href={done} target="_blank" rel="noreferrer">
            View transaction ↗
          </a>
        </Alert>
      )}
      <Button type="button" className="h-12 w-full text-base" disabled={!quote || !account || !!step || quoting} loading={!!step} onClick={swap}>
        {account ? (quote ? `Swap via ${quote.provider_name}` : 'Swap') : 'Connect a Solana wallet to swap'}
      </Button>
      <p className="text-xs leading-5 text-muted">
        Your Solana wallet signs and sends the swap itself, so ZodyPay never holds funds. Before your wallet sees it, ZodyPay checks the transaction is paid by your
        account and runs through Jupiter&apos;s program.
      </p>
    </div>
  );
}
