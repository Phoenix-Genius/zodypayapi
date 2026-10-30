'use client';

/**
 * Solana browser wallets (Phantom, Solflare, Backpack). They sign and send the transaction
 * themselves; ZodyPay only passes them the transaction Jupiter built.
 */

interface SolProvider {
  publicKey?: { toString(): string } | null;
  connect(): Promise<{ publicKey?: { toString(): string } } | void>;
  signAndSendTransaction(tx: unknown): Promise<{ signature: string } | string>;
}

export interface SolWallet {
  id: string;
  name: string;
  provider: SolProvider;
}

export function solanaWallets(): SolWallet[] {
  if (typeof window === 'undefined') return [];
  const w = window as unknown as { phantom?: { solana?: SolProvider & { isPhantom?: boolean } }; solflare?: SolProvider & { isSolflare?: boolean }; backpack?: SolProvider };
  const out: SolWallet[] = [];
  if (w.phantom?.solana?.isPhantom) out.push({ id: 'phantom', name: 'Phantom', provider: w.phantom.solana });
  if (w.solflare?.isSolflare) out.push({ id: 'solflare', name: 'Solflare', provider: w.solflare });
  if (w.backpack?.connect) out.push({ id: 'backpack', name: 'Backpack', provider: w.backpack });
  return out;
}

export async function connectSolana(wallet: SolWallet): Promise<string> {
  const r = await wallet.provider.connect();
  const key = (r && 'publicKey' in r ? r.publicKey : null) ?? wallet.provider.publicKey;
  if (!key) throw new Error(`${wallet.name} did not share an account.`);
  return key.toString();
}

/** Signs and sends a base64 versioned transaction; returns the signature. */
export async function signAndSend(wallet: SolWallet, base64Tx: string): Promise<string> {
  // Loaded only when a Solana swap actually happens, to keep the page light.
  const { VersionedTransaction } = await import('@solana/web3.js');
  const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(base64Tx), (c) => c.charCodeAt(0)));
  const r = await wallet.provider.signAndSendTransaction(tx);
  return typeof r === 'string' ? r : r.signature;
}
