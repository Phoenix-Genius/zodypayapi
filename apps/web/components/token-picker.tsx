'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { rememberAsset } from '@/lib/coin-rank';
import { shorten } from '@/lib/format';
import { CoinList, CoinRow, type CoinItem } from './coin-list';
import { Spinner } from './ui';

const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

export interface Token {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  price_usd: number | null;
  logo: string | null;
}

/** Token dropdown keyed by contract address (one chain can have several tokens with the same symbol). */
export function TokenPicker({
  tokens,
  network,
  value,
  onChange,
  loading,
}: {
  tokens: Token[];
  network: string;
  value: string;
  onChange: (t: Token) => void;
  loading: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const selected = tokens.find((t) => t.address === value);
  // The initial list holds the main tokens; searching also asks the server's full list.
  const [found, setFound] = useState<Token[]>([]);
  useEffect(() => {
    const n = q.trim();
    setFound([]);
    if (n.length < 2) return;
    const t = setTimeout(() => {
      api<{ tokens: Token[] }>(`/exchange/dex/tokens?network=${network}&q=${encodeURIComponent(n)}`).then((r) => setFound(r.tokens), () => {});
    }, 250);
    return () => clearTimeout(t);
  }, [q, network]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const all = useMemo(() => [...tokens, ...found.filter((f) => !tokens.some((t) => t.address === f.address))], [tokens, found]);
  const items = useMemo(() => all.map((t) => tokenItem(t, network)), [all, network]);

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex h-12 w-full items-center gap-2.5 rounded-lg border border-border bg-surface px-3 text-left focus:border-brand focus:outline-none"
      >
        {loading ? (
          <Spinner className="h-4 w-4" />
        ) : selected ? (
          <CoinRow item={tokenItem(selected, network)} showNetwork={false} />
        ) : (
          <span className="flex-1 text-sm text-muted">Select a token</span>
        )}
        <span className="text-xs text-muted">▾</span>
      </button>
      {open && (
        <div className="absolute right-0 z-40 mt-1 w-full min-w-[22rem] rounded-xl border border-border bg-surface p-3 shadow-xl">
          <CoinList
            autoFocus
            items={items}
            selectedKey={value}
            showNetworks={false}
            onQueryChange={setQ}
            onPick={(i) => {
              const t = all.find((x) => x.address === i.key);
              if (!t) return;
              rememberAsset({ coin: i.coin, network });
              onChange(t);
              setOpen(false);
              setQ('');
            }}
          />
        </div>
      )}
    </div>
  );
}

function tokenItem(t: Token, network: string): CoinItem {
  return {
    key: t.address,
    coin: t.symbol.toUpperCase(),
    network,
    name: t.address === NATIVE || !t.address.startsWith('0x') ? t.name : `${t.name} · ${shorten(t.address, 6, 4)}`,
    // No remote logo: fall back to the bundled coin icon.
    logo: t.logo || undefined,
    searchText: t.address,
  };
}
