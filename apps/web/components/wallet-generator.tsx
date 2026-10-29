'use client';

import { useEffect, useMemo, useState } from 'react';
import { FAMILY_LABELS, WALLET_NETWORKS, deriveAddresses, newMnemonic, newMoneroWallet } from '@/lib/wallet';
import { Alert, Button, CopyButton, Field, Input } from './ui';

export interface WalletBackup {
  kind: 'phrase' | 'monero';
  /** First word of the phrase (null for Monero keys), to tell backups apart. */
  hint: string | null;
  text: string;
}

/**
 * Creates a self-custody wallet in the browser. The recovery phrase only lives in this component's
 * state and is dropped on close; ZodyPay saves nothing but the address the merchant chooses to use.
 */
export function WalletGenerator({
  network,
  onUse,
  onClose,
}: {
  network: string;
  /** `backup` holds what's needed to spend from the address; callers may encrypt and store it. */
  onUse: (address: string, backup: WalletBackup) => void;
  onClose: () => void;
}) {
  const family = WALLET_NETWORKS[network]?.family;
  // Monero doesn't use BIP39 phrases: it gets its own key pair, backed up as hex keys.
  const xmr = family === 'monero';
  const [mnemonic] = useState(newMnemonic);
  const [monero] = useState(() => (xmr ? newMoneroWallet() : null));
  const words = mnemonic.split(' ');
  const addresses = useMemo(() => deriveAddresses(mnemonic), [mnemonic]);
  const [step, setStep] = useState<'backup' | 'confirm'>('backup');
  const [saved, setSaved] = useState(false);
  const [checkIndex] = useState(() => Math.floor(Math.random() * words.length));
  const [answer, setAnswer] = useState('');
  const address = monero ? monero.address : family ? addresses[family] : undefined;
  const correct = monero
    ? answer.trim().toLowerCase() === monero.spendKey.slice(0, 6)
    : answer.trim().toLowerCase() === words[checkIndex];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Create a new wallet"
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-border bg-surface p-5 shadow-xl sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <p className="text-lg font-semibold">Create a new wallet</p>
            <p className="mt-1 text-sm text-muted">Made in your browser. You own it, ZodyPay never sees the keys.</p>
          </div>
          <button type="button" onClick={onClose} className="text-muted hover:text-text" aria-label="Close">
            ✕
          </button>
        </div>

        {step === 'backup' && monero && (
          <div className="space-y-4">
            <Alert tone="warning">
              Save both keys below somewhere safe and offline. They are the only way to spend what is sent to this Monero address;
              nobody (including ZodyPay) can recover them. Restore them in {WALLET_NETWORKS.monero!.app}.
            </Alert>
            {[
              ['Address', monero.address],
              ['Private spend key (secret)', monero.spendKey],
              ['Private view key', monero.viewKey],
            ].map(([label, v]) => (
              <div key={label} className="rounded-lg border border-border bg-surface-2 px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-muted">{label}</p>
                  <CopyButton value={v!} />
                </div>
                <p className="mt-1 break-all font-mono text-xs">{v}</p>
              </div>
            ))}
            <p className="text-xs text-muted">
              When restoring, use a restore height of today (or the current block height) so the wallet syncs quickly.
            </p>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
              I have saved the spend key and view key safely.
            </label>
            <Button type="button" disabled={!saved} onClick={() => setStep('confirm')} className="w-full">
              Continue
            </Button>
          </div>
        )}

        {step === 'backup' && !monero && (
          <div className="space-y-4">
            <Alert tone="warning">
              Write these 12 words down on paper, in order, and keep them offline. They are the only way to reach the money sent to
              this wallet. Anyone who has them can take it, and nobody (including ZodyPay) can recover them if they are lost.
            </Alert>
            <ol className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {words.map((w, i) => (
                <li key={i} className="flex items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2 font-mono text-sm">
                  <span className="w-5 text-right text-xs text-muted">{i + 1}</span>
                  {w}
                </li>
              ))}
            </ol>
            <div className="space-y-2 text-sm">
              <p className="font-medium">Addresses from this phrase</p>
              {Object.entries(addresses).map(([f, a]) => (
                <div key={f} className={`rounded-lg border px-3 py-2 ${f === family ? 'border-brand bg-brand-soft' : 'border-border'}`}>
                  <p className="text-xs text-muted">{FAMILY_LABELS[f]}</p>
                  <p className="break-all font-mono text-xs">{a}</p>
                </div>
              ))}
              <p className="text-xs text-muted">
                Import the phrase into {family ? WALLET_NETWORKS[network]!.app : 'a wallet app'} to see and spend your funds.
              </p>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
              I have written down my recovery phrase and stored it safely.
            </label>
            <Button type="button" disabled={!saved} onClick={() => setStep('confirm')} className="w-full">
              Continue
            </Button>
          </div>
        )}

        {step === 'confirm' && (
          <div className="space-y-4">
            <Field
              label={monero ? 'Enter the first 6 characters of your private spend key' : `Enter word #${checkIndex + 1} of your phrase`}
              hint="Just to be sure the backup is right."
            >
              <Input autoFocus autoComplete="off" spellCheck={false} value={answer} onChange={(e) => setAnswer(e.target.value)} />
            </Field>
            {!address && (
              <Alert tone="info">
                Wallet creation isn&apos;t available for this network yet. Pick a coin on Ethereum, BSC, Polygon, Base, Arbitrum, Tron,
                Bitcoin, Litecoin, Dogecoin, Solana, XRP, Bitcoin Cash or Monero, or paste an address from your own wallet.
              </Alert>
            )}
            {address && (
              <div className="rounded-lg border border-border bg-surface-2 p-3">
                <p className="text-xs text-muted">Payout address for {network}</p>
                <div className="mt-1 flex items-center gap-2">
                  <p className="min-w-0 flex-1 break-all font-mono text-sm">{address}</p>
                  <CopyButton value={address} />
                </div>
              </div>
            )}
            <div className="flex gap-2">
              <Button type="button" variant="secondary" onClick={() => setStep('backup')}>
                Back
              </Button>
              <Button
                type="button"
                className="flex-1"
                disabled={!correct || !address}
                onClick={() => {
                  onUse(
                    address!,
                    monero
                      ? {
                          kind: 'monero',
                          hint: null,
                          text: `Monero address: ${monero.address}\nPrivate spend key: ${monero.spendKey}\nPrivate view key: ${monero.viewKey}`,
                        }
                      : { kind: 'phrase', hint: words[0]!, text: mnemonic },
                  );
                  onClose();
                }}
              >
                Use this address
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
