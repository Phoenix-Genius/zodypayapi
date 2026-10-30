'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FILTER_NETWORKS, POPULAR_COINS, isStable, recentAssets, sortAssets } from '@/lib/coin-rank';
import { networkMeta } from '@/lib/networks';
import { cx } from './ui';
import { CoinIcon, NetworkBadge } from './network-badge';

export interface CoinItem {
  /** Unique per row: "COIN:network", or a token address. */
  key: string;
  coin: string;
  network: string;
  name: string;
  networkName?: string;
  /** Remote logo (DEX tokens); otherwise the bundled coin icon is used. */
  logo?: string | null;
  /** Extra text matched by search, e.g. a contract address. */
  searchText?: string;
  /** Right-hand tag, e.g. "Direct · no fee". */
  tag?: ReactNode;
}

type Filter = 'all' | 'stable' | string;

/**
 * Searchable coin list in the style of exchange sites: filter chips, then Recent / Popular /
 * All sections. Rows show logo, ticker, a colored network chip and the full name.
 */
export function CoinList({
  items,
  selectedKey,
  onPick,
  showNetworks = true,
  autoFocus,
  maxHeight = 'max-h-80',
  onQueryChange,
  pinned,
}: {
  items: CoinItem[];
  selectedKey?: string;
  onPick: (item: CoinItem) => void;
  /** Off for single-chain lists (DEX tokens): no network chips or filters. */
  showNetworks?: boolean;
  autoFocus?: boolean;
  maxHeight?: string;
  onQueryChange?: (q: string) => void;
  /** Section shown first, before Recent (e.g. direct-payment options). */
  pinned?: { title: string; keys: string[] };
}) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [recent] = useState<string[]>(() => recentAssets());
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const ordered = useMemo(() => sortAssets(items, recent), [items, recent]);
  const networks = useMemo(
    () => (showNetworks ? FILTER_NETWORKS.filter((n) => items.some((i) => i.network === n)) : []),
    [items, showNetworks],
  );

  const sections = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const pass = (i: CoinItem) =>
      (filter === 'all' || (filter === 'stable' ? isStable(i.coin) : i.network === filter)) &&
      (!needle || [i.coin, i.name, i.networkName ?? '', i.network, i.searchText ?? ''].some((s) => s.toLowerCase().includes(needle)));
    const shown = ordered.filter(pass);
    if (needle) {
      // An exact ticker match ("eth") beats coins that merely contain it ("ETHFI").
      const exact = (i: CoinItem) => Number(i.coin.toLowerCase() === needle);
      return [{ title: 'Results', items: [...shown].sort((a, b) => exact(b) - exact(a)) }];
    }
    const out: { title: string; items: CoinItem[] }[] = [];
    const used = new Set<string>();
    const take = (title: string, list: CoinItem[]) => {
      const fresh = list.filter((i) => !used.has(i.key));
      fresh.forEach((i) => used.add(i.key));
      if (fresh.length) out.push({ title, items: fresh });
    };
    if (pinned) take(pinned.title, shown.filter((i) => pinned.keys.includes(i.key)));
    take('Recent', shown.filter((i) => recent.includes(`${i.coin}:${i.network}`)));
    // Popular: each popular coin once, on its most used network.
    take(
      'Popular cryptocurrencies',
      POPULAR_COINS.flatMap((c) => shown.find((i) => i.coin.toUpperCase() === c) ?? []),
    );
    out.push({ title: 'All cryptocurrencies', items: shown });
    return out;
  }, [ordered, q, filter, recent, pinned]);

  const flat = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  useEffect(() => setActive(0), [q, filter]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const chips: { id: Filter; label: ReactNode }[] = [
    { id: 'all', label: 'All' },
    { id: 'stable', label: '$ Stable' },
    ...networks.map((n) => ({ id: n, label: networkMeta(n).tag })),
  ];

  let index = -1;
  return (
    <div>
      <div className="relative">
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">⌕</span>
        <input
          autoFocus={autoFocus}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            onQueryChange?.(e.target.value);
          }}
          placeholder="Type a cryptocurrency or ticker"
          className="h-11 w-full rounded-lg border border-border bg-surface-2 pl-9 pr-3 text-sm focus:border-brand focus:outline-none"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((i) => Math.min(flat.length - 1, i + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((i) => Math.max(0, i - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              if (flat[active]) onPick(flat[active]!);
            }
          }}
        />
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {chips.map((c) => (
          <button
            key={c.id}
            type="button"
            onClick={() => setFilter(c.id)}
            className={cx(
              'rounded-full border px-3 py-1 text-xs font-medium',
              filter === c.id ? 'border-text bg-text text-bg' : 'border-border text-muted hover:text-text',
            )}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div ref={listRef} role="listbox" className={cx('mt-2 overflow-y-auto', maxHeight)}>
        {flat.length === 0 && <p className="p-6 text-center text-sm text-muted">No coins match.</p>}
        {sections.map((s) => (
          <div key={s.title}>
            {s.items.length > 0 && <p className="sticky top-0 z-10 bg-surface px-2 pb-1 pt-3 text-xs font-medium text-muted">{s.title}</p>}
            {s.items.map((i) => {
              index += 1;
              const n = index;
              return (
                <button
                  key={`${s.title}:${i.key}`}
                  type="button"
                  role="option"
                  aria-selected={i.key === selectedKey}
                  data-i={n}
                  onMouseEnter={() => setActive(n)}
                  onClick={() => onPick(i)}
                  className={cx(
                    'flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left',
                    n === active && 'bg-surface-2',
                    i.key === selectedKey && 'ring-1 ring-brand/40',
                  )}
                >
                  <CoinRow item={i} showNetwork={showNetworks} />
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Logo, bold ticker, network chip and full name on one line. */
export function CoinRow({ item, showNetwork = true }: { item: Pick<CoinItem, 'coin' | 'network' | 'name' | 'networkName' | 'logo' | 'tag'>; showNetwork?: boolean }) {
  return (
    <>
      {item.logo !== undefined ? <RemoteLogo src={item.logo} coin={item.coin} /> : <CoinIcon coin={item.coin} network={item.network} size={28} />}
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="shrink-0 text-[15px] font-semibold">{item.coin}</span>
        {showNetwork && <NetworkBadge network={item.network} title={item.networkName} />}
        <span className="min-w-0 truncate text-sm text-muted">
          {item.name}
          {showNetwork && item.networkName ? ` (${item.networkName})` : ''}
        </span>
      </span>
      {item.tag}
    </>
  );
}

function RemoteLogo({ src, coin }: { src: string | null | undefined; coin: string }) {
  const [broken, setBroken] = useState(false);
  if (!src || broken)
    return <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-2 text-[10px] font-bold">{coin.slice(0, 3)}</span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" width={28} height={28} className="h-7 w-7 shrink-0 rounded-full" onError={() => setBroken(true)} />;
}
