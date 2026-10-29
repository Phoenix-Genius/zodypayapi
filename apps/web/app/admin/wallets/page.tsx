'use client';

import { useMemo, useRef, useState } from 'react';
import { CoinIcon, NetworkBadge, NetworkLogo } from '@/components/network-badge';
import { SettlementFields, type SettlementValue } from '@/components/settlement-fields';
import { Alert, Badge, Button, Card, CopyButton, Empty, Input, PageHeader, Select, Spinner, StatusBadge } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { formatAmount, formatDate } from '@/lib/format';
import type { Asset, PlatformWallet, Withdrawal } from '@/lib/types';
import { WalletGenerator, type WalletBackup } from '@/components/wallet-generator';
import { decryptSecret, encryptSecret, type Ciphertext } from '@/lib/vault';
import { FAMILY_LABELS, PHRASE_FAMILIES, WALLET_NETWORKS, deriveAddresses, isValidMnemonic, newMnemonic } from '@/lib/wallet';

const inPhrase = (network: string) => PHRASE_FAMILIES.includes(WALLET_NETWORKS[network]?.family ?? '');

/** Wallet apps to create an address in, for networks a BIP39 phrase can't cover here. */
const MANUAL_APPS: Record<string, string> = {
  ton: 'Tonkeeper',
  cardano: 'Eternl or Yoroi',
};

const POPULAR = ['USDT', 'USDC', 'BTC', 'ETH', 'SOL', 'TRX', 'BNB', 'LTC', 'DOGE', 'POL', 'DAI'];

export default function AdminWallets() {
  return (
    <>
      <PageHeader title="Wallets & withdrawals" subtitle="Platform wallets receive payouts for merchants without their own address." />
      <div className="space-y-10">
        <WalletsSection />
        <LiabilitiesSection />
        <WithdrawalsSection />
      </div>
    </>
  );
}

function WalletsSection() {
  const { data, setData } = useApi<{ data: PlatformWallet[] }>('/admin/wallets');
  const catalog = useApi<{ live: Asset[]; test: Asset[] }>('/dashboard/assets');
  const assetInfo = (coin: string, network: string) =>
    [...(catalog.data?.live ?? []), ...(catalog.data?.test ?? [])].find((a) => a.coin === coin && a.network === network);
  const [form, setForm] = useState<SettlementValue>({ settle_coin: 'USDT', settle_network: 'tron', settle_address: '', settle_memo: '' });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const addCard = useRef<HTMLDivElement>(null);
  const [generating, setGenerating] = useState<{ network: string; coins: string[] } | null>(null);
  const [pendingSave, setPendingSave] = useState<{ network: string; coins: string[]; address: string; backup: WalletBackup } | null>(null);

  // Networks merchants can be paid on that have no platform wallet at all.
  const missing = useMemo(() => {
    const d = catalog.data;
    if (!d || !data) return [];
    const have = new Set(data.data.map((w) => w.network));
    const byNetwork = new Map<string, Asset[]>();
    for (const a of d.live.length ? d.live : d.test) {
      if (have.has(a.network)) continue;
      byNetwork.set(a.network, [...(byNetwork.get(a.network) ?? []), a]);
    }
    return [...byNetwork.entries()]
      .map(([network, assets]) => ({
        network,
        name: assets[0]!.network_name,
        assets: assets.sort((a, b) => (POPULAR.indexOf(a.coin) + 1 || 99) - (POPULAR.indexOf(b.coin) + 1 || 99) || a.coin.localeCompare(b.coin)),
        fromPhrase: inPhrase(network),
        canGenerate: !!WALLET_NETWORKS[network],
      }))
      .sort((a, b) => Number(b.fromPhrase) - Number(a.fromPhrase) || a.name.localeCompare(b.name));
  }, [catalog.data, data]);

  async function run(fn: () => Promise<{ data: PlatformWallet[] }>) {
    setError(null);
    try {
      setData(await fn());
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    await run(() =>
      api('/admin/wallets', {
        method: 'POST',
        body: { coin: form.settle_coin, network: form.settle_network, address: form.settle_address, memo: form.settle_memo || null },
      }),
    );
    setForm({ ...form, settle_address: '', settle_memo: '' });
    setSaving(false);
  }

  return (
    <section>
      <h2 className="mb-1 text-lg font-semibold">Platform wallets</h2>
      <p className="mb-4 text-sm text-muted">
        A merchant who picks a token you hold here gets paid in it. Everyone else is paid into the default wallet. Use wallets you
        control; you owe these funds to merchants until they withdraw.
      </p>
      {error && <div className="mb-3"><Alert>{error}</Alert></div>}
      {!data && <Spinner />}
      {data && data.data.length === 0 && <Empty title="No platform wallets">Without one, merchants must set their own payout address.</Empty>}
      {data && data.data.length > 0 && (
        <Card className="!p-0 overflow-hidden">
          <div className="divide-y divide-border">
            {groupByAddress(data.data).map((g) => (
              <div key={g.key} className="space-y-3 px-5 py-4">
                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
                  <p className="w-56 shrink-0 text-sm font-medium">
                    {g.wallets.every((w) => WALLET_NETWORKS[w.network]?.family === 'evm')
                      ? FAMILY_LABELS.evm
                      : (assetInfo(g.wallets[0]!.coin, g.wallets[0]!.network)?.network_name ?? g.wallets[0]!.network)}
                  </p>
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="truncate font-mono text-xs">{g.address}</span>
                    <CopyButton value={g.address} />
                    {g.memo && <span className="text-xs text-muted">memo {g.memo}</span>}
                  </div>
                  <SourceBadge w={g.wallets[0]!} />
                </div>
                <div className="flex flex-wrap gap-2">
                  {g.wallets.map((w) => (
                    <span
                      key={w.id}
                      title={`${assetInfo(w.coin, w.network)?.name ?? w.coin} · ${assetInfo(w.coin, w.network)?.network_name ?? w.network}`}
                      className={`inline-flex items-center gap-2 rounded-full border py-1 pl-1 pr-2 text-sm ${w.default ? 'border-brand bg-brand-soft' : 'border-border'}`}
                    >
                      <CoinIcon coin={w.coin} network={w.network} size={22} />
                      <span className="font-medium">{w.coin}</span>
                      <NetworkBadge network={w.network} />
                      {w.default ? (
                        <span className="text-xs font-medium text-brand">Default</span>
                      ) : (
                        <button
                          type="button"
                          title="Make default"
                          className="text-xs text-muted hover:text-brand"
                          onClick={() => run(() => api(`/admin/wallets/${w.id}`, { method: 'PATCH', body: { default: true } }))}
                        >
                          ☆
                        </button>
                      )}
                      <button
                        type="button"
                        title="Remove"
                        className="text-xs text-muted hover:text-danger"
                        onClick={() =>
                          confirm(`Remove the ${w.coin}/${w.network} wallet? In-flight payments keep their address.`) &&
                          run(() => api(`/admin/wallets/${w.id}`, { method: 'DELETE' }))
                        }
                      >
                        ✕
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
      {missing.length > 0 && (
        <Card className="mt-4">
          <p className="font-medium">Missing addresses ({missing.length})</p>
          <p className="mt-1 text-sm text-muted">
            Networks merchants can choose that have no platform wallet yet. Their payments fall back to the default wallet.
          </p>
          <div className="mt-4 divide-y divide-border">
            {missing.map((m) => (
              <div key={m.network} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center">
                <div className="flex w-56 shrink-0 items-center gap-2">
                  <NetworkLogo network={m.network} size={22} />
                  <span className="font-medium">{m.name}</span>
                </div>
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-1.5 text-xs">
                    {m.assets.slice(0, 8).map((a) => (
                      <span key={a.coin} title={a.name} className="inline-flex items-center gap-1 rounded-full border border-border py-0.5 pl-0.5 pr-2">
                        <CoinIcon coin={a.coin} network={a.network} size={16} />
                        {a.coin}
                      </span>
                    ))}
                    {m.assets.length > 8 && <span className="text-muted">+{m.assets.length - 8} more</span>}
                  </p>
                  <p className="mt-1 text-xs text-muted">
                    {m.fromPhrase
                      ? 'Generate a new wallet, or import your recovery phrase below with these tokens ticked to use the same 12 words.'
                      : m.canGenerate
                        ? "Monero doesn't use 12-word phrases: generate a separate wallet with its own keys."
                        : `Can't be generated here. Create it in ${MANUAL_APPS[m.network] ?? 'a wallet app for this network'}, then add it by hand.`}
                  </p>
                </div>
                {m.canGenerate && (
                  <Button className="h-8 px-3 text-xs" onClick={() => setGenerating({ network: m.network, coins: m.assets.map((a) => a.coin) })}>
                    Generate
                  </Button>
                )}
                <Button
                  variant="secondary"
                  className="h-8 px-3 text-xs"
                  onClick={() => {
                    setForm({ settle_coin: m.assets[0]!.coin, settle_network: m.network, settle_address: '', settle_memo: '' });
                    addCard.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }}
                >
                  Add
                </Button>
              </div>
            ))}
          </div>
        </Card>
      )}
      {generating && (
        <WalletGenerator
          network={generating.network}
          onClose={() => setGenerating(null)}
          // One address receives every token on that network.
          onUse={(address, backup) => setPendingSave({ ...generating, address, backup })}
        />
      )}
      {pendingSave && (
        <PasswordDialog
          title="Save an encrypted backup?"
          description={`Your ${pendingSave.backup.kind === 'monero' ? 'Monero keys are' : 'recovery phrase is'} encrypted in this browser with your account password, so you can copy ${pendingSave.backup.kind === 'monero' ? 'them' : 'it'} later from the badge. ZodyPay only stores the encrypted copy. Keep your paper backup too.`}
          submitLabel="Encrypt & save"
          skipLabel="Save without backup"
          onClose={() => setPendingSave(null)}
          onSubmit={async (password) => {
            const p = pendingSave;
            const body = {
              source: 'generated',
              phrase_hint: p.backup.hint ?? undefined,
              wallets: p.coins.map((coin) => ({ coin, network: p.network, address: p.address })),
              ...(password && { secret: { kind: p.backup.kind, ciphertext: await encryptSecret(p.backup.text, password) }, password }),
            };
            setData(await api('/admin/wallets/bulk', { method: 'POST', body }));
            setPendingSave(null);
          }}
        />
      )}
      <PhraseImport
        current={data?.data.find((w) => w.source === 'phrase')?.phrase_hint ?? null}
        currentCount={data?.data.filter((w) => w.source === 'phrase').length ?? 0}
        existing={data?.data.map((w) => `${w.coin}:${w.network}`) ?? []}
        onImported={setData}
      />
      <div ref={addCard}>
      <Card className="mt-4 max-w-xl">
        <form onSubmit={add} className="space-y-4">
          <p className="font-medium">Add a wallet</p>
          <SettlementFields value={form} onChange={setForm} addressRequired coinLabel="Token" />
          <Button type="submit" loading={saving}>
            Add wallet
          </Button>
        </form>
      </Card>
      </div>
    </section>
  );
}

/**
 * Derives one address per network from a 12-word phrase, in the browser, and saves a platform
 * wallet for each chosen token. The phrase is never sent to the API.
 */
function PhraseImport({
  current,
  currentCount,
  existing,
  onImported,
}: {
  current: string | null;
  currentCount: number;
  existing: string[];
  onImported: (d: { data: PlatformWallet[] }) => void;
}) {
  const catalog = useApi<{ live: Asset[]; test: Asset[] }>('/dashboard/assets');
  const [phrase, setPhrase] = useState('');
  const [generated, setGenerated] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [msg, setMsg] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [backup, setBackup] = useState(true);
  const [password, setPassword] = useState('');

  const normalized = phrase.trim().toLowerCase().split(/\s+/).join(' ');
  const valid = normalized.split(' ').length === 12 && isValidMnemonic(normalized);
  const addresses = useMemo(() => (valid ? deriveAddresses(normalized) : null), [valid, normalized]);

  // Every token the providers can pay out on a network we can derive an address for.
  const assets = useMemo(() => {
    const d = catalog.data;
    const list = d ? (d.live.length ? d.live : d.test) : [];
    return list
      .filter((a) => inPhrase(a.network))
      .sort((a, b) => (POPULAR.indexOf(a.coin) + 1 || 99) - (POPULAR.indexOf(b.coin) + 1 || 99) || a.coin.localeCompare(b.coin));
  }, [catalog.data]);
  const key = (a: Asset) => `${a.coin}:${a.network}`;
  // Pre-tick popular tokens plus every token you already hold, so a re-import doesn't drop any.
  const selected = picked ?? new Set(assets.filter((a) => POPULAR.includes(a.coin) || existing.includes(key(a))).map(key));
  const shown = showAll ? assets : assets.filter((a) => POPULAR.includes(a.coin));
  const toggle = (k: string) => {
    const next = new Set(selected);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setPicked(next);
  };

  async function save() {
    if (!addresses) return;
    if (
      current &&
      !confirm(
        `This replaces all ${currentCount} wallets from the current phrase (${maskPhrase(current, 3)}) with addresses from the new one. ` +
          'Funds already at the old addresses stay there, so keep the old phrase.',
      )
    )
      return;
    setSaving(true);
    setMsg(null);
    const wallets = assets
      .filter((a) => selected.has(key(a)))
      .map((a) => ({ coin: a.coin, network: a.network, address: addresses[WALLET_NETWORKS[a.network]!.family]! }));
    try {
      const preferred = wallets.find((w) => w.coin === 'USDT' && w.network === 'tron') ?? wallets.find((w) => w.coin === 'USDT');
      onImported(
        await api('/admin/wallets/bulk', {
          method: 'POST',
          body: {
            wallets,
            default: preferred && { coin: preferred.coin, network: preferred.network },
            phrase_hint: normalized.split(' ')[0],
            source: 'phrase',
            ...(backup && { secret: { kind: 'phrase', ciphertext: await encryptSecret(normalized, password) }, password }),
          },
        }),
      );
      setPhrase('');
      setPassword('');
      setGenerated(false);
      setMsg({
        tone: 'success',
        text: `Saved ${wallets.length} wallets${backup ? ' and an encrypted backup (click the badge to copy it)' : ''}. The phrase itself never left this browser.`,
      });
    } catch (e) {
      setMsg({ tone: 'danger', text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="mt-4">
      <p className="font-medium">Import from recovery phrase</p>
      <p className="mt-1 text-sm text-muted">
        Enter your 12 words and every address is derived from them, in this browser only. ZodyPay saves just the addresses; you keep
        the phrase to spend the funds (import it into MetaMask, TronLink, Phantom, Electrum…).
      </p>
      <div className="mt-4 space-y-3">
        {current && (
          <div className="rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm">
            <p className="text-xs text-muted">Current phrase ({currentCount} wallets)</p>
            <p className="mt-0.5 font-mono">{maskPhrase(current)}</p>
            <p className="mt-1 text-xs text-muted">Entering a new phrase replaces all of them.</p>
          </div>
        )}
        <textarea
          rows={2}
          spellCheck={false}
          autoComplete="off"
          placeholder="word1 word2 … word12"
          className="w-full rounded-lg border border-border bg-surface px-3 py-2 font-mono text-sm focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/20"
          value={phrase}
          onChange={(e) => {
            setPhrase(e.target.value);
            setGenerated(false);
          }}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              setPhrase(newMnemonic());
              setGenerated(true);
            }}
          >
            Generate new phrase
          </Button>
          {phrase && (
            <Button type="button" variant="ghost" onClick={() => setPhrase('')}>
              Clear
            </Button>
          )}
        </div>
        {generated && (
          <Alert tone="warning">
            Write these words down on paper now and keep them offline. They are the only way to spend what merchants are owed, and they
            can&apos;t be shown again or recovered.
          </Alert>
        )}
        {phrase && !valid && <p className="text-xs text-danger">Not a valid BIP39 recovery phrase yet.</p>}
      </div>

      {addresses && (
        <div className="mt-5 space-y-5">
          <div className="space-y-2">
            {Object.entries(addresses).map(([f, a]) => (
              <div key={f} className="flex items-center gap-2 rounded-lg border border-border px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="text-xs text-muted">{FAMILY_LABELS[f]}</p>
                  <p className="break-all font-mono text-xs">{a}</p>
                </div>
                <CopyButton value={a} />
              </div>
            ))}
          </div>
          <div>
            <div className="mb-2 flex items-center justify-between">
              <p className="text-sm font-medium">Tokens to receive ({selected.size} selected)</p>
              <Button type="button" variant="ghost" className="h-8 px-2 text-xs" onClick={() => setShowAll(!showAll)}>
                {showAll ? 'Popular only' : `Show all ${assets.length}`}
              </Button>
            </div>
            {!catalog.data && <Spinner />}
            <div className="grid max-h-72 gap-1 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
              {shown.map((a) => (
                <label key={key(a)} className="flex items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-surface-2">
                  <input type="checkbox" checked={selected.has(key(a))} onChange={() => toggle(key(a))} />
                  {a.coin} <span className="text-xs text-muted">{a.network_name}</span>
                </label>
              ))}
            </div>
          </div>
          {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
          <div className="space-y-2 rounded-lg border border-border p-3">
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5" checked={backup} onChange={(e) => setBackup(e.target.checked)} />
              <span>
                Save an encrypted backup so I can copy the phrase later
                <span className="block text-xs text-muted">
                  Encrypted in this browser with your account password; ZodyPay only stores the encrypted copy.
                </span>
              </span>
            </label>
            {backup && (
              <Input type="password" autoComplete="current-password" placeholder="Your account password" value={password} onChange={(e) => setPassword(e.target.value)} />
            )}
          </div>
          <Button type="button" loading={saving} disabled={!selected.size || (backup && !password)} onClick={save}>
            Save {selected.size} wallets
          </Button>
          <p className="text-xs text-muted">Existing wallets for the same token and network are replaced with the new address.</p>
        </div>
      )}
    </Card>
  );
}

/** Which backup a wallet needs: the main phrase, its own phrase/keys, or none known (pasted). */
function SourceBadge({ w }: { w: PlatformWallet }) {
  const [revealing, setRevealing] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const label =
    w.source === 'phrase'
      ? `main phrase ${maskPhrase(w.phrase_hint ?? '?', 3)}`
      : w.source === 'generated'
        ? w.phrase_hint
          ? `own phrase ${maskPhrase(w.phrase_hint, 3)}`
          : 'own keys (Monero backup)'
        : 'added by hand';
  const tone = w.source === 'phrase' ? 'brand' : w.source === 'generated' ? 'warning' : 'neutral';
  if (w.source === 'manual') return <Badge>{label}</Badge>;
  if (!w.secret_id) {
    return (
      <span title="No encrypted backup saved for this wallet. Re-import or regenerate it with a backup to copy it from here.">
        <Badge tone={tone}>{label}</Badge>
      </span>
    );
  }
  return (
    <>
      <button type="button" title="Copy the backup (asks for your password)" onClick={() => setRevealing(true)} className="hover:opacity-80">
        <Badge tone={tone}>{label} 🔑</Badge>
      </button>
      {revealing && (
        <PasswordDialog
          title="Copy backup"
          description="Enter your account password. The backup is decrypted in this browser and copied to your clipboard."
          submitLabel="Copy"
          onClose={() => {
            setRevealing(false);
            setShown(null);
          }}
          shown={shown}
          onSubmit={async (password) => {
            const r = await api<{ ciphertext: Ciphertext }>(`/admin/wallet-secrets/${w.secret_id}/reveal`, { method: 'POST', body: { password } });
            const text = await decryptSecret(r.ciphertext, password);
            try {
              await navigator.clipboard.writeText(text);
              setRevealing(false);
              alert('Copied to clipboard. Paste it where you need it, then clear your clipboard.');
            } catch {
              setShown(text); // Clipboard blocked: show it once so it can be copied by hand.
            }
          }}
        />
      )}
    </>
  );
}

/** Password prompt for encrypting or revealing a wallet backup. */
function PasswordDialog({
  title,
  description,
  submitLabel,
  skipLabel,
  shown,
  onSubmit,
  onClose,
}: {
  title: string;
  description: string;
  submitLabel: string;
  /** When set, offers continuing without a password (onSubmit receives ''). */
  skipLabel?: string;
  shown?: string | null;
  onSubmit: (password: string) => Promise<void>;
  onClose: () => void;
}) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (pw: string) => {
    setBusy(true);
    setError(null);
    try {
      await onSubmit(pw);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <form
        className="w-full max-w-md space-y-4 rounded-2xl border border-border bg-surface p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          void submit(password);
        }}
      >
        <p className="text-lg font-semibold">{title}</p>
        <p className="text-sm text-muted">{description}</p>
        {shown ? (
          <>
            <Alert tone="warning">Your browser blocked the clipboard. Copy it from here, then close this window.</Alert>
            <textarea readOnly rows={4} value={shown} className="w-full rounded-lg border border-border bg-surface-2 p-2 font-mono text-xs" onFocus={(e) => e.target.select()} />
          </>
        ) : (
          <Input type="password" autoFocus autoComplete="current-password" placeholder="Account password" value={password} onChange={(e) => setPassword(e.target.value)} />
        )}
        {error && <Alert>{error}</Alert>}
        <div className="flex justify-end gap-2">
          {skipLabel && !shown && (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void submit('')}>
              {skipLabel}
            </Button>
          )}
          <Button type={shown ? 'button' : 'submit'} loading={busy} disabled={!shown && !password} onClick={shown ? onClose : undefined}>
            {shown ? 'Done' : submitLabel}
          </Button>
        </div>
      </form>
    </div>
  );
}

/** "abandon *** *** …": only the first word is ever stored server-side. */
function maskPhrase(first: string, stars = 11) {
  return [first, ...Array(stars).fill('***')].join(' ') + (stars < 11 ? ' …' : '');
}

/** Wallets sharing an address (e.g. one EVM address on many chains) are shown together. */
function groupByAddress(wallets: PlatformWallet[]) {
  const groups = new Map<string, { key: string; address: string; memo: string | null; wallets: PlatformWallet[] }>();
  for (const w of wallets) {
    const key = `${w.address.toLowerCase()}|${w.memo ?? ''}`;
    if (!groups.has(key)) groups.set(key, { key, address: w.address, memo: w.memo, wallets: [] });
    groups.get(key)!.wallets.push(w);
  }
  return [...groups.values()];
}

function LiabilitiesSection() {
  const { data } = useApi<{ data: { mode: string; coin: string; network: string; amount: string }[] }>('/admin/liabilities', 30_000);
  const rows = data?.data.filter((r) => r.amount !== '0') ?? [];
  return (
    <section>
      <h2 className="mb-1 text-lg font-semibold">Owed to merchants</h2>
      <p className="mb-4 text-sm text-muted">Merchant balances still held in platform wallets (requested withdrawals already subtracted).</p>
      {!data && <Spinner />}
      {data && rows.length === 0 && <Empty title="Nothing owed" />}
      {rows.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {rows.map((r) => (
            <Card key={`${r.mode}:${r.coin}:${r.network}`} className="!p-4">
              <p className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted">
                {r.mode} <NetworkBadge network={r.network} />
              </p>
              <p className="mt-2 text-xl font-semibold tabular-nums">
                {formatAmount(r.amount)} {r.coin}
              </p>
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}

function WithdrawalsSection() {
  const [status, setStatus] = useState('requested');
  const { data, reload } = useApi<{ data: Withdrawal[] }>(`/admin/withdrawals${status ? `?status=${status}` : ''}`, 20_000);
  return (
    <section>
      <div className="mb-4 flex items-end justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">Withdrawal requests</h2>
          <p className="text-sm text-muted">Send the funds from your wallet (converting if a different token is asked), then record the tx hash.</p>
        </div>
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="!w-40">
          <option value="requested">Requested</option>
          <option value="completed">Completed</option>
          <option value="rejected">Rejected</option>
          <option value="canceled">Canceled</option>
          <option value="">All</option>
        </Select>
      </div>
      {!data && <Spinner />}
      {data && data.data.length === 0 && <Empty title="No withdrawals" />}
      <div className="space-y-3">
        {data?.data.map((w) => (
          <WithdrawalRow key={w.id} w={w} onChange={reload} />
        ))}
      </div>
    </section>
  );
}

function WithdrawalRow({ w, onChange }: { w: Withdrawal; onChange: () => void }) {
  const [tx, setTx] = useState('');
  const [error, setError] = useState<string | null>(null);
  const converts = w.to_coin !== w.coin || w.to_network !== w.network;

  async function act(path: string, body: object) {
    setError(null);
    try {
      await api(`/admin/withdrawals/${w.id}/${path}`, { method: 'POST', body });
      onChange();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <Card className="!p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1 space-y-1 text-sm">
          <p className="flex flex-wrap items-center gap-2">
            <StatusBadge status={w.status} />
            {!w.livemode && <Badge tone="warning">test</Badge>}
            <span className="font-semibold">
              {formatAmount(w.amount)} {w.coin}
            </span>
            <span className="text-muted">on {w.network}</span>
            {converts && (
              <span className="text-warning">
                → send as {w.to_coin} on {w.to_network}
              </span>
            )}
          </p>
          <p className="text-muted">
            {w.user_email} · {formatDate(w.created_at)}
          </p>
          <p className="flex items-center gap-2">
            <span className="break-all font-mono text-xs">{w.to_address}</span>
            <CopyButton value={w.to_address} />
            {w.to_memo && <span className="text-xs text-muted">memo {w.to_memo}</span>}
          </p>
          {w.tx_hash && <p className="break-all font-mono text-xs text-muted">tx {w.tx_hash}</p>}
          {w.note && <p className="text-xs text-muted">{w.note}</p>}
        </div>
        {w.status === 'requested' && (
          <div className="flex w-full flex-col gap-2 sm:w-72">
            <Input placeholder="Payout tx hash" spellCheck={false} className="font-mono" value={tx} onChange={(e) => setTx(e.target.value.trim())} />
            <div className="flex gap-2">
              <Button className="flex-1" disabled={tx.length < 8} onClick={() => act('complete', { tx_hash: tx })}>
                Mark sent
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  const note = prompt('Reason for rejecting (shown to the merchant):');
                  if (note?.trim()) void act('reject', { note: note.trim() });
                }}
              >
                Reject
              </Button>
            </div>
          </div>
        )}
      </div>
      {error && <div className="mt-3"><Alert>{error}</Alert></div>}
    </Card>
  );
}
