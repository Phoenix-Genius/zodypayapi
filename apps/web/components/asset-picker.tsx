'use client';

import { useEffect, useRef, useState } from 'react';
import type { Asset } from '@/lib/types';
import { CoinIcon, NetworkBadge } from './network-badge';

const keyOf = (a: { coin: string; network: string }) => `${a.coin}:${a.network}`;

function AssetLine({ a }: { a: Pick<Asset, 'coin' | 'network' | 'name' | 'network_name'> }) {
  return (
    <>
      <CoinIcon coin={a.coin} network={a.network} size={28} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-sm font-medium">
          {a.coin} <NetworkBadge network={a.network} title={a.network_name} />
        </span>
        <span className="block truncate text-xs text-muted">
          {a.name} · {a.network_name}
        </span>
      </span>
    </>
  );
}

/** Searchable coin + network dropdown with logos (a native <select> can't show images). */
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
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const selected = assets.find((a) => a.coin === coin && a.network === network);

  const needle = q.trim().toLowerCase();
  const options = needle
    ? assets.filter((a) => [a.coin, a.name, a.network, a.network_name].some((s) => s.toLowerCase().includes(needle)))
    : assets;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    if (open) setActive(Math.max(0, options.findIndex((a) => a.coin === coin && a.network === network)));
    // Only when opening or the search changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, needle]);

  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const pick = (a: Asset) => {
    onChange(a.coin, a.network);
    setOpen(false);
    setQ('');
  };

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
          <AssetLine a={selected} />
        ) : (
          <span className="flex-1 text-sm text-muted">{coin ? `${coin} on ${network}` : 'Select a token…'}</span>
        )}
        <span className="text-xs text-muted">▾</span>
      </button>
      {open && (
        <div className="absolute z-40 mt-1 w-full overflow-hidden rounded-lg border border-border bg-surface shadow-xl">
          <div className="border-b border-border p-2">
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search coin or network"
              className="h-9 w-full rounded-md border border-border bg-surface-2 px-3 text-sm focus:border-brand focus:outline-none"
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActive((i) => Math.min(options.length - 1, i + 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActive((i) => Math.max(0, i - 1));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  if (options[active]) pick(options[active]!);
                } else if (e.key === 'Escape') {
                  setOpen(false);
                }
              }}
            />
          </div>
          <div ref={list} role="listbox" className="max-h-72 overflow-y-auto p-1">
            {options.length === 0 && <p className="p-4 text-center text-sm text-muted">No tokens match.</p>}
            {options.map((a, i) => (
              <button
                key={keyOf(a)}
                type="button"
                role="option"
                aria-selected={a.coin === coin && a.network === network}
                data-i={i}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(a)}
                className={`flex w-full items-center gap-3 rounded-md px-2 py-2 text-left ${i === active ? 'bg-surface-2' : ''} ${
                  a.coin === coin && a.network === network ? 'ring-1 ring-brand/40' : ''
                }`}
              >
                <AssetLine a={a} />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
