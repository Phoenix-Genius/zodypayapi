'use client';

import { useEffect, useState } from 'react';
import { useSession } from '@/components/app-shell';
import { NetworkBadge } from '@/components/network-badge';
import { SettlementFields, type SettlementValue } from '@/components/settlement-fields';
import { Alert, Button, Card, Empty, Input, PageHeader, Spinner, StatusBadge } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { formatAmount, formatDate, shorten } from '@/lib/format';
import type { AccountWallet, Balance, Withdrawal } from '@/lib/types';

const toValue = (w: AccountWallet): SettlementValue => ({
  settle_coin: w.settle_coin ?? 'USDT',
  settle_network: w.settle_network ?? 'tron',
  settle_address: w.settle_address ?? '',
  settle_memo: w.settle_memo ?? '',
});

export default function WalletPage() {
  const { mode } = useSession();
  const wallet = useApi<AccountWallet>('/dashboard/wallet');
  const balances = useApi<{ data: Balance[] }>(`/dashboard/balances?mode=${mode}`, 15_000);
  const history = useApi<{ data: Withdrawal[] }>(`/dashboard/withdrawals?mode=${mode}`, 15_000);
  const refresh = () => {
    balances.reload();
    history.reload();
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Wallet" subtitle="Where you get paid, and the balance ZodyPay holds for you." />
      {wallet.data ? <PayoutCard wallet={wallet.data} onSaved={wallet.setData} /> : <Spinner />}
      <BalanceCard balances={balances.data?.data} wallet={wallet.data} mode={mode} onChange={refresh} />
      <HistoryCard rows={history.data?.data} onChange={refresh} />
    </div>
  );
}

function PayoutCard({ wallet, onSaved }: { wallet: AccountWallet; onSaved: (w: AccountWallet) => void }) {
  const [value, setValue] = useState(() => toValue(wallet));
  const [msg, setMsg] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => setValue(toValue(wallet)), [wallet]);

  const held = wallet.platform_assets.find((a) => a.coin === value.settle_coin && a.network === value.settle_network);
  const fallback = wallet.platform_assets.find((a) => a.default);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      onSaved(await api<AccountWallet>('/dashboard/wallet', { method: 'PUT', body: { ...value, settle_memo: value.settle_memo || null } }));
      setMsg({ tone: 'success', text: 'Saved. Apps without their own settlement use this for new payments.' });
    } catch (err) {
      setMsg({ tone: 'danger', text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="max-w-2xl">
      <p className="font-medium">Payout settings</p>
      <p className="mt-1 text-sm text-muted">The default for all your apps. An app can override it in its own settings.</p>
      <form onSubmit={save} className="mt-5 space-y-5">
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        <SettlementFields value={value} onChange={setValue} />
        {!value.settle_address && (
          <Alert tone="info">
            {held
              ? `Payments will be received as ${value.settle_coin} on ${value.settle_network} into a ZodyPay wallet and added to your balance below.`
              : fallback
                ? `ZodyPay can't hold ${value.settle_coin} on ${value.settle_network}, so payments are received as ${fallback.coin} on ${fallback.network} and added to your balance. Withdrawals can still be sent in ${value.settle_coin}.`
                : 'No ZodyPay wallet is available yet, so payments need your own address.'}
          </Alert>
        )}
        <Button type="submit" loading={saving}>
          Save payout settings
        </Button>
      </form>
    </Card>
  );
}

function BalanceCard({
  balances,
  wallet,
  mode,
  onChange,
}: {
  balances: Balance[] | undefined;
  wallet: AccountWallet | null;
  mode: 'live' | 'test';
  onChange: () => void;
}) {
  const [open, setOpen] = useState<Balance | null>(null);
  return (
    <Card>
      <p className="font-medium">Balance</p>
      <p className="mt-1 text-sm text-muted">
        Payments received without your own payout address. Withdraw to any wallet, in the same or another token.
      </p>
      <div className="mt-4">
        {!balances && <Spinner />}
        {balances && balances.length === 0 && <Empty title="No balance yet">Payments settled into ZodyPay wallets show up here.</Empty>}
        {balances && balances.length > 0 && (
          <div className="divide-y divide-border rounded-xl border border-border">
            {balances.map((b) => (
              <div key={`${b.coin}:${b.network}`} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                <div className="flex-1">
                  <p className="flex items-center gap-2 text-lg font-semibold">
                    {formatAmount(b.available)} {b.coin} <NetworkBadge network={b.network} />
                  </p>
                  {b.pending_withdrawal !== '0' && <p className="text-xs text-muted">{formatAmount(b.pending_withdrawal)} {b.coin} being withdrawn</p>}
                </div>
                <Button variant="secondary" disabled={b.available === '0'} onClick={() => setOpen(b)}>
                  Withdraw
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
      {open && (
        <WithdrawForm
          key={`${open.coin}:${open.network}`}
          balance={open}
          wallet={wallet}
          mode={mode}
          onDone={() => {
            setOpen(null);
            onChange();
          }}
          onCancel={() => setOpen(null)}
        />
      )}
    </Card>
  );
}

function WithdrawForm({
  balance,
  wallet,
  mode,
  onDone,
  onCancel,
}: {
  balance: Balance;
  wallet: AccountWallet | null;
  mode: 'live' | 'test';
  onDone: () => void;
  onCancel: () => void;
}) {
  const [amount, setAmount] = useState(balance.available);
  // Default to the merchant's preferred token and their linked address, if any.
  const [dest, setDest] = useState<SettlementValue>({
    settle_coin: wallet?.settle_coin ?? balance.coin,
    settle_network: wallet?.settle_network ?? balance.network,
    settle_address: wallet?.settle_address ?? '',
    settle_memo: wallet?.settle_memo ?? '',
  });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const converts = dest.settle_coin !== balance.coin || dest.settle_network !== balance.network;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await api('/dashboard/withdrawals', {
        method: 'POST',
        body: {
          mode,
          coin: balance.coin,
          network: balance.network,
          amount,
          to_coin: dest.settle_coin,
          to_network: dest.settle_network,
          to_address: dest.settle_address,
          to_memo: dest.settle_memo || null,
        },
      });
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-5 max-w-xl space-y-4 rounded-xl border border-border bg-surface-2 p-4">
      <p className="font-medium">
        Withdraw {balance.coin} on {balance.network}
      </p>
      {error && <Alert>{error}</Alert>}
      <div className="flex gap-2">
        <Input required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} />
        <Button type="button" variant="secondary" onClick={() => setAmount(balance.available)}>
          Max
        </Button>
      </div>
      <SettlementFields value={dest} onChange={setDest} addressRequired coinLabel="Receive as" />
      {converts && (
        <Alert tone="info">
          Your {balance.coin} is exchanged to {dest.settle_coin} on {dest.settle_network} at the market rate when it&apos;s sent, so the
          amount you receive may differ slightly.
        </Alert>
      )}
      <p className="text-xs text-muted">Withdrawals are reviewed and sent by the ZodyPay team, usually within one business day.</p>
      <div className="flex gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" loading={saving}>
          Request withdrawal
        </Button>
      </div>
    </form>
  );
}

function HistoryCard({ rows, onChange }: { rows: Withdrawal[] | undefined; onChange: () => void }) {
  if (!rows?.length) return null;
  return (
    <Card>
      <p className="mb-4 font-medium">Withdrawals</p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted">
            <tr>
              <th className="py-2 pr-4 font-medium">Requested</th>
              <th className="py-2 pr-4 font-medium">Amount</th>
              <th className="py-2 pr-4 font-medium">To</th>
              <th className="py-2 pr-4 font-medium">Status</th>
              <th className="py-2 font-medium" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((w) => (
              <tr key={w.id}>
                <td className="whitespace-nowrap py-2.5 pr-4 text-muted">{formatDate(w.created_at)}</td>
                <td className="whitespace-nowrap py-2.5 pr-4">
                  {formatAmount(w.amount)} {w.coin}
                  {(w.to_coin !== w.coin || w.to_network !== w.network) && <span className="text-muted"> → {w.to_coin}</span>}
                </td>
                <td className="py-2.5 pr-4 font-mono text-xs" title={w.to_address}>
                  {shorten(w.to_address)} <span className="font-sans text-muted">({w.to_network})</span>
                </td>
                <td className="py-2.5 pr-4">
                  <StatusBadge status={w.status} />
                  {w.tx_hash && <p className="mt-1 font-mono text-xs text-muted" title={w.tx_hash}>{shorten(w.tx_hash)}</p>}
                  {w.note && <p className="mt-1 text-xs text-muted">{w.note}</p>}
                </td>
                <td className="py-2.5 text-right">
                  {w.status === 'requested' && (
                    <Button
                      variant="ghost"
                      className="h-8 px-2 text-xs"
                      onClick={async () => {
                        await api(`/dashboard/withdrawals/${w.id}/cancel`, { method: 'POST' });
                        onChange();
                      }}
                    >
                      Cancel
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
