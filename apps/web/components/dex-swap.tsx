'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { NetworkLogo } from '@/components/network-badge';
import { Alert, Button, Input, Select, Spinner, cx } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { SolanaSwap } from '@/components/solana-swap';
import { TokenPicker, type Token } from '@/components/token-picker';
import {
  allowance,
  approveTx,
  balanceOf,
  chainId as walletChainId,
  connect,
  currentAccount,
  discoverWallets,
  injected,
  selectWallet,
  walletError,
  type WalletInfo,
  isUserRejection,
  sendTx,
  switchChain,
  waitForReceipt,
} from '@/lib/evm-wallet';
import { formatAmount, shorten } from '@/lib/format';

const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
/** Ethereum USDT reverts approve() when changing a non-zero allowance, so it's reset to 0 first. */
const RESET_FIRST = new Set(['1:0xdac17f958d2ee523a2206206994597c13d831ec7']);

interface Chain {
  network: string;
  chain_id: number;
  name: string;
}
interface DexQuote {
  ref: string;
  provider: string;
  provider_name: string;
  route: string | null;
  buy_amount: string;
  value_usd: number | null;
  gas_usd: number | null;
  net_usd: number | null;
  best: boolean;
  most_tokens: boolean;
  eta_seconds: number | null;
}
interface QuoteResult {
  cross_chain: boolean;
  sell_usd: number | null;
  quotes: DexQuote[];
  compared: number;
  skipped: { provider: string; provider_name: string; reason: string }[];
}
interface Built {
  chain_id: number;
  sell_token: string;
  sell_amount: string;
  spender: string | null;
  tx: { to: string; data: string; value: string; gas: string | null };
  buy_amount: string;
  min_buy_amount: string | null;
  protocol_fee: string | null;
  explorer_tx: string | null;
  track: { provider: string; id: string | null } | null;
}

const eta = (s: number | null) => (s == null ? null : s < 90 ? `≈ ${Math.max(1, Math.round(s))} s` : `≈ ${Math.round(s / 60)} min`);

const usd = (n: number | null) =>
  n == null ? '—' : `$${n < 0.01 && n > 0 ? '<0.01' : n.toLocaleString(undefined, { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const toUnits = (amount: string, decimals: number) => {
  const [i = '0', f = ''] = amount.trim().split('.');
  return BigInt(i + f.padEnd(decimals, '0').slice(0, decimals));
};
const fromUnits = (v: bigint, decimals: number) => {
  const s = v.toString().padStart(decimals + 1, '0');
  const f = s.slice(-decimals).replace(/0+$/, '');
  return `${s.slice(0, -decimals) || '0'}${f ? `.${f}` : ''}`;
};

type Step = { label: string; hash?: string } | null;

export function DexSwap() {
  const chains = useApi<{
    chains: Chain[];
    native_destinations: { network: string; name: string }[];
    providers: { id: string; name: string }[];
  }>('/exchange/dex/chains');
  const [network, setNetworkRaw] = useState('base');
  const [toNetwork, setToNetwork] = useState('base');
  // Changing the source chain moves the destination along unless the user picked another one.
  const setNetwork = (n: string) => {
    if (toNetwork === network) setToNetwork(n);
    setNetworkRaw(n);
  };
  const tokens = useApi<{ tokens: Token[] }>(`/exchange/dex/tokens?network=${network}`);
  const buyTokens = useApi<{ tokens: Token[] }>(`/exchange/dex/tokens?network=${toNetwork}`);
  const chain = chains.data?.chains.find((c) => c.network === network);
  const toChain = chains.data?.chains.find((c) => c.network === toNetwork);
  const cross = network !== toNetwork;
  const nativeDest = chains.data?.native_destinations.find((d) => d.network === toNetwork) ?? null;
  // Payout address on a non-EVM chain (Bitcoin, …); EVM payouts go to the connected wallet.
  const [recipient, setRecipient] = useState('');
  const destName = toChain?.name ?? nativeDest?.name ?? toNetwork;
  const [sell, setSell] = useState<string>(NATIVE);
  const [buy, setBuy] = useState<string>('');
  const [amount, setAmount] = useState('0.01');
  const [slippage, setSlippage] = useState(50);
  const [account, setAccount] = useState<string | null>(null);
  const [walletChain, setWalletChain] = useState<number | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [result, setResult] = useState<QuoteResult | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<Step>(null);
  const [done, setDone] = useState<{ hash: string; url: string | null; destUrl?: string | null } | null>(null);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  // Checked after mount: the server render can't see browser extensions.
  const [wallets, setWallets] = useState<WalletInfo[] | null>(null);
  const [choosing, setChoosing] = useState(false);
  // Bumped when the user picks a wallet, to re-attach account/chain listeners to it.
  const [walletVersion, setWalletVersion] = useState(0);
  useEffect(() => discoverWallets(setWallets), []);
  const hasWallet = wallets == null || wallets.length > 0;

  // Tokens found through search aren't in the initial list, so keep the ones picked.
  const [extra, setExtra] = useState<Token[]>([]);
  const [extraBuy, setExtraBuy] = useState<Token[]>([]);
  const merge = (base: Token[], more: Token[]) => [...base, ...more.filter((e) => !base.some((t) => t.address === e.address))];
  const list = useMemo(() => merge(tokens.data?.tokens ?? [], extra), [tokens.data, extra]);
  const buyList = useMemo(() => merge(buyTokens.data?.tokens ?? [], extraBuy), [buyTokens.data, extraBuy]);
  const choose = (setter: (a: string) => void, keep: (f: (x: Token[]) => Token[]) => void) => (t: Token) => {
    keep((x) => (x.some((e) => e.address === t.address) ? x : [...x, t]));
    setter(t.address);
  };
  const sellTok = list.find((t) => t.address === sell);
  const buyTok = buyList.find((t) => t.address === buy);

  // Defaults whenever a chain changes: sell the native coin, buy USDC (or USDT).
  useEffect(() => {
    setExtra([]);
    const l = tokens.data?.tokens ?? [];
    if (l.length) setSell((cur) => (l.some((t) => t.address === cur) ? cur : NATIVE));
  }, [tokens.data]);
  useEffect(() => {
    setExtraBuy([]);
    const l = buyTokens.data?.tokens ?? [];
    if (!l.length) return;
    setBuy((cur) =>
      l.some((t) => t.address === cur) ? cur : (l.find((t) => t.symbol === 'USDC') ?? l.find((t) => t.symbol === 'USDT') ?? l[1] ?? l[0]!).address,
    );
  }, [buyTokens.data]);

  // Follow the wallet's account and chain.
  useEffect(() => {
    const p = injected();
    if (!p) return;
    void currentAccount().then(setAccount);
    void walletChainId()
      .then(setWalletChain)
      .catch(() => {});
    const onAcc = (a: unknown) => setAccount((a as string[])[0] ?? null);
    const onChain = (c: unknown) => setWalletChain(Number(c));
    p.on?.('accountsChanged', onAcc);
    p.on?.('chainChanged', onChain);
    return () => {
      p.removeListener?.('accountsChanged', onAcc);
      p.removeListener?.('chainChanged', onChain);
    };
  }, [walletVersion, wallets]);

  const onChain = !!chain && walletChain === chain.chain_id;
  useEffect(() => {
    setBalance(null);
    if (!account || !onChain || !sellTok) return;
    balanceOf(sellTok.address, account).then(setBalance, () => setBalance(null));
  }, [account, onChain, sellTok, done]);

  const validAmount = /^\d+(\.\d+)?$/.test(amount.trim()) && Number(amount) > 0;
  useEffect(() => {
    if (!sellTok || !buyTok || !validAmount || (!cross && sell === buy)) {
      setResult(null);
      return;
    }
    const id = ++seq.current;
    setQuoting(true);
    setErr(null);
    const t = setTimeout(async () => {
      try {
        const r = await api<QuoteResult>('/exchange/dex/quotes', {
          method: 'POST',
          body: {
            network,
            to_network: toNetwork,
            sell,
            buy,
            amount: amount.trim(),
            taker: account,
            slippage_bps: slippage,
          },
        });
        if (id !== seq.current) return;
        setResult(r);
        setPicked(r.quotes[0]?.ref ?? null);
      } catch (e) {
        if (id === seq.current) {
          setResult(null);
          setErr((e as Error).message);
        }
      } finally {
        if (id === seq.current) setQuoting(false);
      }
    }, 600);
    return () => clearTimeout(t);
  }, [network, toNetwork, cross, sell, buy, amount, slippage, account, validAmount, sellTok, buyTok, tick]);

  // Quotes live two minutes on the server; refresh before then.
  useEffect(() => {
    if (!result || step) return;
    const t = setTimeout(() => setTick((n) => n + 1), 60_000);
    return () => clearTimeout(t);
  }, [result, step]);

  const chosen = result?.quotes.find((q) => q.ref === picked) ?? null;
  const insufficient = balance != null && sellTok && validAmount && toUnits(amount, sellTok.decimals) > balance;

  const sellChainCoin = () => list.find((t) => t.address === NATIVE)?.symbol ?? 'native coin';

  async function doConnect(w?: WalletInfo) {
    // Several wallets installed: let the user say which one, instead of whichever grabbed window.ethereum.
    if (!w && wallets && wallets.length > 1) return setChoosing(true);
    const pick = w ?? wallets?.[0];
    if (pick) selectWallet(pick);
    setChoosing(false);
    setWalletVersion((n) => n + 1);
    setErr(null);
    try {
      setAccount(await connect());
      setWalletChain(await walletChainId());
    } catch (e) {
      if (!isUserRejection(e)) setErr(walletError(e));
    }
  }

  async function swap() {
    if (!chosen || !account || !chain || !sellTok) return;
    setErr(null);
    setDone(null);
    try {
      if (walletChain !== chain.chain_id) {
        setStep({ label: `Switch your wallet to ${chain.name}…` });
        await switchChain(chain.chain_id);
        setWalletChain(chain.chain_id);
      }
      setStep({ label: 'Preparing the swap…' });
      const b = await api<Built>('/exchange/dex/build', {
        method: 'POST',
        body: { ref: chosen.ref, taker: account, recipient: nativeDest ? recipient.trim() : null },
      });
      const need = BigInt(b.sell_amount);
      if (b.spender) {
        const have = await allowance(b.sell_token, account, b.spender);
        if (have < need) {
          if (have > 0n && RESET_FIRST.has(`${b.chain_id}:${b.sell_token.toLowerCase()}`)) {
            setStep({
              label: `Reset the old ${sellTok.symbol} approval in your wallet…`,
            });
            const h0 = await sendTx(account, approveTx(b.sell_token, b.spender, 0n));
            setStep({ label: 'Waiting for the reset…', hash: h0 });
            await waitForReceipt(h0);
          }
          setStep({
            label: `Approve ${formatAmount(amount)} ${sellTok.symbol} in your wallet (exact amount only)…`,
          });
          const h1 = await sendTx(account, approveTx(b.sell_token, b.spender, need));
          setStep({ label: 'Waiting for the approval to confirm…', hash: h1 });
          await waitForReceipt(h1);
        }
      }
      setStep({
        label: `Confirm the swap in your wallet (at least ${formatAmount(b.min_buy_amount ?? b.buy_amount)} ${buyTok?.symbol}${
          b.protocol_fee ? `; includes a ${b.protocol_fee} ${sellChainCoin()} ${chosen.provider_name} fee` : ''
        })…`,
      });
      const hash = await sendTx(account, b.tx);
      setStep({ label: 'Swapping on-chain…', hash });
      await waitForReceipt(hash);
      const url = b.explorer_tx ? b.explorer_tx + hash : null;
      let destUrl: string | null = null;
      if (b.track) {
        // The source transaction is final; now wait for delivery on the destination chain.
        setStep({ label: `Sent. Waiting for ${chosen.provider_name} to deliver on ${destName}…`, hash });
        const end = Date.now() + 30 * 60_000;
        for (;;) {
          const qs = new URLSearchParams({ provider: b.track.provider, tx: hash, network, to_network: toNetwork, ...(b.track.id ? { id: b.track.id } : {}) });
          const st = await api<{ status: string; dest_tx_url: string | null }>(`/exchange/dex/status?${qs}`).catch(() => null);
          if (st?.status === 'done') {
            destUrl = st.dest_tx_url;
            break;
          }
          if (st?.status === 'failed' || st?.status === 'refunded') {
            throw new Error(
              st.status === 'refunded'
                ? `${chosen.provider_name} could not complete the transfer and refunded it to your wallet on ${chain.name}.`
                : `${chosen.provider_name} reports the transfer failed. Check the transaction and contact ${chosen.provider_name} support.`,
            );
          }
          if (Date.now() > end) throw new Error(`Still waiting for delivery on ${destName}. Your funds are with ${chosen.provider_name}; check back later.`);
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
      setDone({ hash, url, ...(b.track ? { destUrl } : {}) });
      setTick((n) => n + 1);
    } catch (e) {
      if (!isUserRejection(e)) setErr(walletError(e));
    } finally {
      setStep(null);
    }
  }

  const networkPicker = (
    <>
      <NetworkLogo network={network} size={20} />
      <Select
        aria-label="Network"
        value={network}
        onChange={(e) => {
          const n = e.target.value;
          // Solana has its own panel and wallet; leaving it resets the destination to the new chain.
          if (n === 'solana' || network === 'solana') {
            setNetworkRaw(n);
            setToNetwork(n);
          } else setNetwork(n);
        }}
        className="max-w-56"
      >
        <optgroup label="EVM wallets (MetaMask, Rabby, …)">
          {(chains.data?.chains ?? [{ network: 'base', chain_id: 8453, name: 'Base' }]).map((c) => (
            <option key={c.network} value={c.network}>
              {c.name}
            </option>
          ))}
        </optgroup>
        <optgroup label="Solana wallets (Phantom, …)">
          <option value="solana">Solana</option>
        </optgroup>
      </Select>
    </>
  );

  if (network === 'solana') return <SolanaSwap networkPicker={networkPicker} />;

  return (
    <div className="space-y-4 rounded-2xl border border-border bg-surface p-4 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">{networkPicker}</div>
        {account ? (
          <span className="rounded-full bg-surface-2 px-3 py-1.5 font-mono text-xs">{shorten(account, 6, 4)}</span>
        ) : (
          <Button type="button" variant="secondary" onClick={() => doConnect()}>
            Connect wallet
          </Button>
        )}
      </div>
      {choosing && wallets && (
        <div className="space-y-2 rounded-xl border border-border bg-surface-2 p-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">Choose a wallet</p>
            <button type="button" className="text-sm text-muted hover:text-text" onClick={() => setChoosing(false)} aria-label="Close">
              ✕
            </button>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {wallets.map((w) => (
              <button
                key={w.id}
                type="button"
                onClick={() => doConnect(w)}
                className="flex items-center gap-2.5 rounded-lg border border-border bg-surface px-3 py-2.5 text-left text-sm hover:border-brand"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {w.icon ? <img src={w.icon} alt="" width={24} height={24} className="h-6 w-6 rounded" /> : <span className="h-6 w-6 rounded bg-border" />}
                {w.name}
              </button>
            ))}
          </div>
        </div>
      )}
      {!hasWallet && (
        <Alert tone="info">Wallet swaps need a browser wallet such as MetaMask or Rabby. Nothing is installed in this browser.</Alert>
      )}
      {account && chain && walletChain != null && !onChain && (
        <Alert tone="warning">
          Your wallet is on another network.{' '}
          <button
            type="button"
            className="underline"
            onClick={() =>
              switchChain(chain.chain_id).then(
                () => setWalletChain(chain.chain_id),
                (e) => !isUserRejection(e) && setErr(walletError(e)),
              )
            }
          >
            Switch to {chain.name}
          </button>
        </Alert>
      )}

      <div className="space-y-2">
        <div className="flex items-baseline justify-between text-sm">
          <span className="font-medium">You sell</span>
          {balance != null && sellTok && (
            <button
              type="button"
              className="text-xs text-muted hover:text-text"
              onClick={() => setAmount(fromUnits(balance, sellTok.decimals))}
            >
              Balance {formatAmount(fromUnits(balance, sellTok.decimals))} {sellTok.symbol}
            </button>
          )}
        </div>
        <div className="grid gap-2 sm:grid-cols-[1fr_1.3fr]">
          <Input
            inputMode="decimal"
            aria-label="Amount to sell"
            className="h-12 text-lg tabular-nums"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(',', '.'))}
          />
          <TokenPicker tokens={list} network={network} value={sell} onChange={choose(setSell, setExtra)} loading={!tokens.data} />
        </div>
        {result?.sell_usd != null && <p className="text-xs text-muted">≈ {usd(result.sell_usd)}</p>}
      </div>

      <div className="flex justify-center">
        <button
          type="button"
          aria-label="Swap direction"
          // A native payout chain (Bitcoin, …) can't be the selling side: there's no wallet to connect there.
          disabled={!!nativeDest}
          onClick={() => {
            setSell(buy);
            setBuy(sell);
            setNetworkRaw(toNetwork);
            setToNetwork(network);
          }}
          className="flex h-9 w-9 items-center justify-center rounded-full border border-border bg-surface-2 text-muted hover:text-text"
        >
          ⇅
        </button>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium">You get{cross ? ` on ${destName}` : ''}</p>
          <label className="flex items-center gap-1.5 text-xs text-muted">
            <NetworkLogo network={toNetwork} size={16} />
            <span>to</span>
            <Select aria-label="Destination network" value={toNetwork} onChange={(e) => setToNetwork(e.target.value)} className="h-8 max-w-48 text-xs">
              <optgroup label="EVM chains">
                {(chains.data?.chains ?? []).map((c) => (
                  <option key={c.network} value={c.network}>
                    {c.name}
                    {c.network === network ? ' (same chain)' : ''}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Receive natively (THORChain / Maya)">
                {(chains.data?.native_destinations ?? []).map((c) => (
                  <option key={c.network} value={c.network}>
                    {c.name}
                  </option>
                ))}
              </optgroup>
            </Select>
          </label>
        </div>
        <div className="grid gap-2 sm:grid-cols-[1fr_1.3fr]">
          <div className="flex h-12 items-center rounded-lg border border-border bg-surface-2 px-3 text-lg tabular-nums">
            {quoting ? <Spinner className="h-4 w-4" /> : chosen ? formatAmount(chosen.buy_amount) : <span className="text-muted">—</span>}
          </div>
          <TokenPicker tokens={buyList} network={toNetwork} value={buy} onChange={choose(setBuy, setExtraBuy)} loading={!buyTokens.data} />
        </div>
        {nativeDest && (
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Your {buyTok?.symbol ?? ''} address on {nativeDest.name}</span>
            <Input
              spellCheck={false}
              autoComplete="off"
              className="font-mono"
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
              placeholder={`Where the ${buyTok?.symbol ?? 'coins'} are sent`}
            />
            <span className="block text-xs text-muted">Double-check it: payouts on {nativeDest.name} can&apos;t be reversed.</span>
          </label>
        )}
      </div>

      <div className="flex items-center justify-between text-xs text-muted">
        <span>Max slippage</span>
        <div className="flex gap-1">
          {[10, 50, 100].map((b) => (
            <button
              key={b}
              type="button"
              onClick={() => setSlippage(b)}
              className={cx('rounded-md px-2 py-1', slippage === b ? 'bg-brand text-white' : 'bg-surface-2 hover:text-text')}
            >
              {b / 100}%
            </button>
          ))}
        </div>
      </div>

      {err && <Alert>{err}</Alert>}
      {result && !quoting && result.quotes.length === 0 && <Alert tone="warning">No DEX route found for this pair and amount.</Alert>}

      {result && result.quotes.length > 0 && (
        <div className={cx('space-y-2', quoting && 'opacity-60')}>
          <p className="text-xs text-muted">
            {result.quotes.length} of {result.compared} sources quoted · ranked by value after fees{result.cross_chain ? ' · cross-chain' : ''}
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
                  className={cx('h-4 w-4 shrink-0 rounded-full border-2', q.ref === picked ? 'border-brand bg-brand' : 'border-border')}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                    {q.provider_name}
                    {q.best && (
                      <span className="rounded-full bg-brand px-2 py-0.5 text-[10px] font-semibold text-white">Best after fees</span>
                    )}
                    {q.most_tokens && !q.best && (
                      <span className="rounded-full bg-success-soft px-2 py-0.5 text-[10px] font-semibold text-success">Most tokens</span>
                    )}
                  </span>
                  <span className="block truncate text-xs text-muted">
                    {q.route ? `${q.route} · ` : ''}fees ≈ {usd(q.gas_usd)}
                    {q.eta_seconds != null ? ` · arrives ${eta(q.eta_seconds)}` : ''}
                  </span>
                </span>
                <span className="text-right text-sm tabular-nums">
                  <span className="font-semibold">{formatAmount(q.buy_amount)}</span>
                  <span className="block text-xs text-muted">net {usd(q.net_usd)}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {result && !quoting && result.skipped.length > 0 && (
        <ul className="space-y-1 rounded-xl border border-dashed border-border px-3 py-2 text-xs text-muted">
          {result.skipped.map((x) => (
            <li key={x.provider}>
              <span className="font-medium text-text">{x.provider_name}</span> didn&apos;t quote: {x.reason}
            </li>
          ))}
        </ul>
      )}

      {step && (
        <div className="flex items-center gap-3 rounded-xl bg-surface-2 p-3 text-sm">
          <Spinner className="h-4 w-4" /> {step.label}
        </div>
      )}
      {done && (
        <Alert tone="success">
          {done.destUrl !== undefined ? 'Delivered.' : 'Swap complete.'}{' '}
          {done.url ? (
            <a className="underline" href={done.url} target="_blank" rel="noreferrer">
              View transaction ↗
            </a>
          ) : (
            done.hash
          )}
          {done.destUrl && (
            <>
              {' · '}
              <a className="underline" href={done.destUrl} target="_blank" rel="noreferrer">
                View delivery ↗
              </a>
            </>
          )}
        </Alert>
      )}

      {account ? (
        <Button
          type="button"
          className="h-12 w-full text-base"
          disabled={!chosen || !!step || quoting || !!insufficient || (!!nativeDest && recipient.trim().length < 10)}
          loading={!!step}
          onClick={swap}
        >
          {insufficient ? `Not enough ${sellTok?.symbol}` : chosen ? `Swap via ${chosen.provider_name}` : 'Swap'}
        </Button>
      ) : (
        <Button type="button" className="h-12 w-full text-base" onClick={() => doConnect()} disabled={!hasWallet}>
          Connect wallet to swap
        </Button>
      )}
      <p className="text-xs leading-5 text-muted">
        Your wallet signs every step and the swap happens on-chain in one transaction, so ZodyPay never holds your funds. Approvals are for
        the exact amount only, and ZodyPay checks that each transaction goes to the chosen DEX&apos;s known contract.
      </p>
    </div>
  );
}
