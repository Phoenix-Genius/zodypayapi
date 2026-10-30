'use client';

import { useEffect, useRef, useState } from 'react';
import { cx } from './ui';

/** Every exchange service ZodyPay compares, plus ones being considered. Links open the service's own site. */
const GROUPS: { title: string; live: boolean; links: { name: string; url: string; note: string }[] }[] = [
  {
    title: 'Instant exchanges · in ZodyPay',
    live: true,
    links: [
      { name: 'ChangeNOW', url: 'https://changenow.io', note: 'Fixed & float' },
      { name: 'FixedFloat', url: 'https://ff.io', note: 'Fixed & float' },
      { name: 'SideShift.ai', url: 'https://sideshift.ai', note: 'Fixed rate' },
      { name: 'Chainflip', url: 'https://chainflip.io', note: 'Float rate · no memo' },
    ],
  },
  {
    title: 'DEX & aggregators · in ZodyPay',
    live: true,
    links: [
      { name: 'Uniswap', url: 'https://app.uniswap.org', note: 'v3 pools' },
      { name: 'LI.FI (Jumper)', url: 'https://jumper.exchange', note: 'Swaps + bridges' },
      { name: 'KyberSwap', url: 'https://kyberswap.com', note: 'Aggregator' },
      { name: 'Velora (ParaSwap)', url: 'https://www.velora.xyz', note: 'Aggregator' },
      { name: 'Relay', url: 'https://relay.link', note: 'Cross-chain' },
      { name: 'deBridge', url: 'https://app.debridge.finance', note: 'Cross-chain' },
      { name: 'THORChain', url: 'https://thorchain.org', note: 'Pays out native BTC, LTC…' },
      { name: 'Maya Protocol', url: 'https://www.mayaprotocol.com', note: 'Pays out BTC, DASH, ZEC…' },
      { name: 'Jupiter', url: 'https://jup.ag', note: 'Solana DEX' },
      { name: '0x (Matcha)', url: 'https://matcha.xyz', note: 'Needs API key' },
      { name: '1inch', url: 'https://1inch.io', note: 'Needs API key' },
    ],
  },
  {
    title: 'Not in ZodyPay yet',
    live: false,
    links: [
      { name: 'StealthEX', url: 'https://stealthex.io', note: 'Instant' },
      { name: 'SimpleSwap', url: 'https://simpleswap.io', note: 'Instant' },
      { name: 'Exolix', url: 'https://exolix.com', note: 'Instant' },
      { name: 'LetsExchange', url: 'https://letsexchange.io', note: 'Instant' },
      { name: 'ChangeHero', url: 'https://changehero.io', note: 'Instant' },
      { name: 'Changelly', url: 'https://changelly.com', note: 'Instant' },
      { name: 'Godex', url: 'https://godex.io', note: 'Instant' },
      { name: 'Swapuz', url: 'https://swapuz.com', note: 'Instant' },
      { name: 'Houdini Swap', url: 'https://houdiniswap.com', note: 'Private swaps' },
      { name: 'Swapzone', url: 'https://swapzone.io', note: 'Aggregator' },
      { name: 'Trocador', url: 'https://trocador.app', note: 'Aggregator' },
      { name: 'CoW Swap', url: 'https://swap.cow.fi', note: 'MEV-protected' },
      { name: 'Across', url: 'https://across.to', note: 'Bridge' },
      { name: 'Stargate', url: 'https://stargate.finance', note: 'Bridge' },
      { name: 'Mayan', url: 'https://mayan.finance', note: 'Solana ↔ EVM' },
      { name: 'Odos', url: 'https://www.odos.xyz', note: 'Aggregator' },
      { name: 'OpenOcean', url: 'https://openocean.finance', note: 'Aggregator' },
    ],
  },
];

/** Bundled favicon (public/services/<domain>.png), so viewing the list doesn't call any third party. */
const iconFor = (url: string) => `/services/${new URL(url).hostname.replace(/^(www|app|swap)\./, '')}.png`;

function Favicon({ url }: { url: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <span className="h-5 w-5 shrink-0 rounded bg-surface-2" />;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={iconFor(url)} alt="" width={20} height={20} className="h-5 w-5 shrink-0 rounded" onError={() => setBroken(true)} />;
}

/** Floating "Exchange services" button in the bottom-right corner with a panel of links. */
export function ServiceLinks() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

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
    <div ref={root} className="fixed bottom-4 right-4 z-50 flex flex-col items-end">
      {open && (
        <div className="mb-2 max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto rounded-2xl border border-border bg-surface p-4 shadow-2xl">
          <p className="font-semibold">Exchange services</p>
          <p className="mt-0.5 text-xs text-muted">Every service ZodyPay compares, and ones we may add. Links open their own sites.</p>
          {GROUPS.map((g) => (
            <div key={g.title} className="mt-4">
              <p className="flex items-center gap-1.5 text-xs font-medium text-muted">
                <span className={cx('h-1.5 w-1.5 rounded-full', g.live ? 'bg-success' : 'bg-border')} />
                {g.title}
              </p>
              <ul className="mt-1.5 grid grid-cols-2 gap-1">
                {g.links.map((l) => (
                  <li key={l.name}>
                    <a
                      href={l.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-surface-2"
                    >
                      <Favicon url={l.url} />
                      <span className="min-w-0">
                        <span className="block truncate text-sm">{l.name} ↗</span>
                        <span className="block truncate text-[11px] text-muted">{l.note}</span>
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2 rounded-full bg-brand px-4 py-2.5 text-sm font-medium text-white shadow-lg hover:bg-brand-strong"
      >
        {open ? '✕ Close' : '⇄ Exchange services'}
      </button>
    </div>
  );
}
