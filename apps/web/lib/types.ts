export type PaymentStatus = 'pending' | 'processing' | 'paid' | 'underpaid' | 'expired' | 'failed' | 'refunded' | 'canceled';

export interface Swap {
  id: string;
  provider: string;
  provider_name: string;
  /** Paid straight into the receiving wallet (no exchange); the exact amount identifies it. */
  direct?: boolean;
  /** Paid by card or bank on the provider's page, at `checkout_url`. */
  fiat?: boolean;
  checkout_url?: string | null;
  status: string;
  deposit_coin: string;
  deposit_network: string;
  deposit_address: string;
  deposit_memo: string | null;
  deposit_amount: string;
  settle_amount: string;
  settled_amount: string | null;
  rate: string;
  quote_expires_at: string;
  deposit_tx_hash: string | null;
  deposit_tx_url: string | null;
  settle_tx_hash: string | null;
  tracking_url: string | null;
  created_at: string;
  provider_order_id?: string;
  provider_status?: string;
}

export interface Payment {
  id: string;
  livemode: boolean;
  status: PaymentStatus;
  order_id: string;
  amount: string;
  currency: string;
  description: string | null;
  settlement: {
    coin: string;
    network: string;
    address: string;
    memo: string | null;
    custodial: boolean;
    expected_amount: string;
    received_amount: string | null;
    tx_hash: string | null;
    tx_url: string | null;
  };
  swap: Swap | null;
  checkout_url: string;
  metadata: Record<string, string>;
  expires_at: string;
  paid_at: string | null;
  created_at: string;
  app_id?: string;
}

export interface Delivery {
  id: string;
  event_id: string;
  url: string;
  status: 'pending' | 'succeeded' | 'failed';
  attempts: number;
  last_status_code: number | null;
  last_error: string | null;
  next_attempt_at: string | null;
  created_at: string;
}

export interface PaymentDetail {
  payment: Payment;
  swaps: Swap[];
  events: { id: string; type: string; created_at: string }[];
  deliveries: Delivery[];
}

export interface AppInfo {
  id: string;
  name: string;
  webhook_url: string | null;
  settle_coin: string | null;
  settle_network: string | null;
  settle_address: string | null;
  settle_memo: string | null;
  uses_account_settlement: boolean;
  /** What new payments actually use; null when nothing (not even a platform wallet) is configured. */
  settlement: { coin: string; network: string; address: string | null; custodial: boolean } | null;
  underpay_tolerance_bps: number;
  created_at: string;
}

export interface AccountWallet {
  settle_coin: string | null;
  settle_network: string | null;
  settle_address: string | null;
  settle_memo: string | null;
  platform_assets: { coin: string; network: string; default: boolean }[];
}

export interface Balance {
  coin: string;
  network: string;
  available: string;
  pending_withdrawal: string;
}

export interface Withdrawal {
  id: string;
  livemode: boolean;
  status: 'requested' | 'completed' | 'rejected' | 'canceled';
  coin: string;
  network: string;
  amount: string;
  to_coin: string;
  to_network: string;
  to_address: string;
  to_memo: string | null;
  tx_hash: string | null;
  note: string | null;
  processed_at: string | null;
  created_at: string;
  user_email?: string | null;
}

export interface PlatformWallet {
  id: string;
  coin: string;
  network: string;
  address: string;
  memo: string | null;
  phrase_hint: string | null;
  source: 'phrase' | 'generated' | 'manual';
  secret_id: string | null;
  default: boolean;
  created_at: string;
}

export interface Stats {
  total: number;
  paid: number;
  conversion: number;
  by_status: Record<string, number>;
  volume: { currency: string; amount: string }[];
  settled: { coin: string; network: string; amount: string }[];
  daily: { day: string; created: number; paid: number }[];
}

export interface Asset {
  coin: string;
  network: string;
  name: string;
  network_name: string;
  has_memo?: boolean;
  /** Checkout only: paid directly into a registered wallet, no exchange. */
  direct?: boolean;
}

export interface User {
  id: string;
  email: string;
  role: 'admin' | 'merchant';
}

export interface ExchangeAsset extends Asset {
  can_send: boolean;
  can_receive: boolean;
}

export interface ExchangeQuote {
  ref: string;
  provider: string;
  provider_name: string;
  deposit_amount: string;
  settle_amount: string;
  rate: string;
  float: boolean;
  eta_minutes: number | null;
  /** "measured": median of recent ZodyPay exchanges; "provider": the provider's own estimate. */
  eta_source: 'measured' | 'provider' | null;
  best_rate: boolean;
  fastest: boolean;
  recommended: boolean;
  expires_at: string;
}

export interface ExchangeOrder {
  id: string;
  livemode: boolean;
  status: string;
  provider: string;
  provider_name: string;
  from_coin: string;
  from_network: string;
  to_coin: string;
  to_network: string;
  deposit_address: string;
  deposit_memo: string | null;
  deposit_amount: string;
  settle_amount: string;
  settled_amount: string | null;
  rate: string;
  /** Float: settle_amount is an estimate until settled_amount is known. */
  float: boolean;
  settle_address: string;
  settle_memo: string | null;
  refund_address: string | null;
  expires_at: string;
  deposit_tx_url: string | null;
  settle_tx_url: string | null;
  tracking_url: string | null;
  created_at: string;
}
