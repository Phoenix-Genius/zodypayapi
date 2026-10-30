'use client';

import { useEffect, useRef, useState } from 'react';
import { rememberAsset } from '@/lib/coin-rank';
import type { Asset } from '@/lib/types';
import { CoinList, CoinRow, type CoinItem } from './coin-list';

const keyOf = (a: { coin: string; network: string }) => `${a.coin}:${a.network}`;
export const assetItem = (a: Asset): CoinItem => ({ key: keyOf(a), coin: a.coin, network: a.network, name: a.name, networkName: a.network_name });

/**
 * Coin + network dropdown with logos (a native <select> can't show images). The list is
 * searchable with Recent / Popular / All sections; see CoinList.
 */
export function AssetPicker({
  assets,
  coin,
  network,
  onChange,
}: {
  assets: Asset[];
  coin: string;
  network: string;
  onChange: (coin: string, network: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const selected = assets.find((a) => a.coin === coin && a.network === network);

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

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-12 w-full items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2 text-left focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/20"
      >
        {selected ? (
          <CoinRow item={assetItem(selected)} />
        ) : (
          <span className="flex-1 text-sm text-muted">{coin ? `${coin} on ${network}` : 'Select a token…'}</span>
        )}
        <span className="text-xs text-muted">▾</span>
      </button>
      {open && (
        <div className="absolute right-0 z-40 mt-1 w-full min-w-[22rem] rounded-xl border border-border bg-surface p-3 shadow-xl">
          <CoinList
            autoFocus
            items={assets.map(assetItem)}
            selectedKey={keyOf({ coin, network })}
            onPick={(i) => {
              rememberAsset(i);
              onChange(i.coin, i.network);
              setOpen(false);
            }}
          />
        </div>
      )}
    </div>
  );
}
