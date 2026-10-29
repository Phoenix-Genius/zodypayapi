'use client';

import Link from 'next/link';
import { SettlementFields, type SettlementValue } from './settlement-fields';

/** App settlement: inherit the account's payout settings, or override them for this app only. */
export function AppSettlement({
  inherit,
  onInherit,
  value,
  onChange,
}: {
  inherit: boolean;
  onInherit: (v: boolean) => void;
  value: SettlementValue;
  onChange: (v: SettlementValue) => void;
}) {
  return (
    <div className="space-y-4">
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-0.5" checked={inherit} onChange={(e) => onInherit(e.target.checked)} />
        <span>
          Use my account payout settings
          <span className="block text-xs text-muted">
            Token and wallet from <Link href="/dashboard/wallet" className="text-brand hover:underline">Wallet</Link>. Untick to pay this app out
            differently.
          </span>
        </span>
      </label>
      {!inherit && <SettlementFields value={value} onChange={onChange} />}
    </div>
  );
}

/** Request body for an app's settlement; a null coin means "use account settings". */
export function settlementBody(inherit: boolean, v: SettlementValue) {
  return inherit
    ? { settle_coin: null }
    : { ...v, settle_address: v.settle_address || null, settle_memo: v.settle_memo || null };
}
