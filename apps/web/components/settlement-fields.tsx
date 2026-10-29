'use client';

import { useState } from 'react';
import { useApi } from '@/lib/api';
import type { Asset } from '@/lib/types';
import { WALLET_NETWORKS } from '@/lib/wallet';
import { AssetPicker } from './asset-picker';
import { Button, Field, Input } from './ui';
import { WalletGenerator } from './wallet-generator';

export interface SettlementValue {
  settle_coin: string;
  settle_network: string;
  settle_address: string;
  settle_memo: string;
}

/**
 * Settlement asset picker, populated from the provider catalog. The address is optional: without
 * one, payouts go to a ZodyPay platform wallet and are credited to the merchant's balance.
 */
export function SettlementFields({
  value,
  onChange,
  addressRequired,
  coinLabel = 'Token to receive',
}: {
  value: SettlementValue;
  onChange: (v: SettlementValue) => void;
  addressRequired?: boolean;
  coinLabel?: string;
}) {
  const [generating, setGenerating] = useState(false);
  const { data } = useApi<{ live: Asset[]; test: Asset[] }>('/dashboard/assets');
  // Prefer the live catalog; fall back to test assets when no live providers are configured.
  const assets = data ? (data.live.length ? data.live : data.test) : [];
  const key = `${value.settle_coin}:${value.settle_network}`;
  const selected = assets.find((a) => `${a.coin}:${a.network}` === key);
  const popular = ['USDC', 'USDT', 'BTC', 'ETH', 'SOL'];
  const sorted = [...assets].sort(
    (a, b) =>
      (popular.indexOf(a.coin) + 1 || 99) - (popular.indexOf(b.coin) + 1 || 99) || a.coin.localeCompare(b.coin),
  );

  return (
    <div className="space-y-4">
      {/* Not a <label>: the picker contains its own button and search input. */}
      <div className="space-y-1.5">
        <span className="block text-sm font-medium">{coinLabel}</span>
        <AssetPicker
          assets={sorted}
          coin={value.settle_coin}
          network={value.settle_network}
          onChange={(coin, network) => onChange({ ...value, settle_coin: coin, settle_network: network })}
        />
        <span className="block text-xs text-muted">
          {addressRequired
            ? 'The coin and network you want to receive.'
            : "Customers pay with any coin; it's exchanged to this coin and network for you. Stablecoins avoid price risk."}
        </span>
      </div>
      <div className="space-y-1.5">
        <Field
          label={addressRequired ? 'Address' : 'Payout address (optional)'}
          hint={
            addressRequired || value.settle_address
              ? 'Your own wallet on that network. Double-check it: payouts cannot be reversed.'
              : 'Leave empty to receive into your ZodyPay balance, then withdraw whenever you like. Or link your own wallet to be paid directly.'
          }
        >
          <Input
            required={addressRequired}
            spellCheck={false}
            className="font-mono"
            placeholder={addressRequired ? undefined : 'Empty = hold in my ZodyPay balance'}
            value={value.settle_address}
            onChange={(e) => onChange({ ...value, settle_address: e.target.value.trim() })}
          />
        </Field>
        {WALLET_NETWORKS[value.settle_network] && (
          <Button type="button" variant="ghost" className="h-8 px-2 text-xs" onClick={() => setGenerating(true)}>
            Don&apos;t have a wallet? Create one
          </Button>
        )}
      </div>
      {generating && (
        <WalletGenerator
          network={value.settle_network}
          onUse={(address) => onChange({ ...value, settle_address: address })}
          onClose={() => setGenerating(false)}
        />
      )}
      {(selected?.has_memo || value.settle_memo) && (
        <Field label="Memo / destination tag" hint="Required by some exchanges and networks.">
          <Input value={value.settle_memo} onChange={(e) => onChange({ ...value, settle_memo: e.target.value })} />
        </Field>
      )}
    </div>
  );
}
