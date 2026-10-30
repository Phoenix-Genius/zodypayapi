'use client';

/**
 * Minimal EIP-1193 wallet access (MetaMask, Rabby, Coinbase Wallet, Trust, …) for wallet swaps.
 * Everything here asks the user's own wallet to read or sign; nothing touches a private key.
 */

export interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, cb: (...args: unknown[]) => void): void;
  removeListener?(event: string, cb: (...args: unknown[]) => void): void;
}

/** A wallet announced through EIP-6963, so several installed wallets don't fight over window.ethereum. */
export interface WalletInfo {
  id: string;
  name: string;
  icon: string;
  provider: Eip1193;
}

const announced = new Map<string, WalletInfo>();

/** Wallets that announced themselves (EIP-6963), plus window.ethereum if none did. */
export function discoverWallets(onChange: (list: WalletInfo[]) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const emit = () => {
    const list = [...announced.values()];
    const legacy = (window as unknown as { ethereum?: Eip1193 }).ethereum;
    onChange(list.length || !legacy ? list : [{ id: 'injected', name: 'Browser wallet', icon: '', provider: legacy }]);
  };
  const onAnnounce = (e: Event) => {
    const d = (e as CustomEvent<{ info: { uuid: string; name: string; icon: string; rdns?: string }; provider: Eip1193 }>).detail;
    if (!d?.info || !d.provider) return;
    announced.set(d.info.rdns || d.info.uuid, { id: d.info.rdns || d.info.uuid, name: d.info.name, icon: d.info.icon, provider: d.provider });
    emit();
  };
  window.addEventListener('eip6963:announceProvider', onAnnounce);
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  // Extensions that only inject window.ethereum show up after a short wait.
  const t = setTimeout(emit, 400);
  emit();
  return () => {
    window.removeEventListener('eip6963:announceProvider', onAnnounce);
    clearTimeout(t);
  };
}

let active: Eip1193 | null = null;
const STORAGE_KEY = 'zp:wallet';

/** The wallet the user picked (remembered per browser), falling back to window.ethereum. */
export function injected(): Eip1193 | null {
  if (typeof window === 'undefined') return null;
  if (active) return active;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && announced.get(saved)) return (active = announced.get(saved)!.provider);
  } catch {
    // storage blocked; fall through
  }
  return (window as unknown as { ethereum?: Eip1193 }).ethereum ?? null;
}

export function selectWallet(w: WalletInfo) {
  active = w.provider;
  try {
    localStorage.setItem(STORAGE_KEY, w.id);
  } catch {
    // storage blocked: the choice just isn't remembered
  }
}

const need = () => {
  const p = injected();
  if (!p) throw new Error('No browser wallet found. Install MetaMask, Rabby or another EVM wallet extension.');
  return p;
};

/** Turns wallet error codes into something a person can act on. */
export function walletError(err: unknown): string {
  const e = err as { code?: number; message?: string };
  if (e.code === -32002) return 'Your wallet already has a request waiting. Open the wallet extension (puzzle icon in the toolbar) and approve or reject it.';
  if (e.code === 4100) return 'The wallet is locked or this site is not authorised. Unlock it and try again.';
  if (e.code === 4902) return 'Your wallet does not know this network yet.';
  return e.message || String(err);
}

export async function connect(): Promise<string> {
  const [account] = (await need().request({ method: 'eth_requestAccounts' })) as string[];
  if (!account) throw new Error('The wallet did not share an account.');
  return account;
}

export async function currentAccount(): Promise<string | null> {
  const p = injected();
  if (!p) return null;
  const [a] = ((await p.request({ method: 'eth_accounts' })) as string[]) ?? [];
  return a ?? null;
}

export async function chainId(): Promise<number> {
  return Number(await need().request({ method: 'eth_chainId' }));
}

/** Params for wallets that don't know the chain yet. */
const ADD_CHAIN: Record<
  number,
  {
    chainName: string;
    nativeCurrency: { name: string; symbol: string; decimals: 18 };
    rpcUrls: string[];
    blockExplorerUrls: string[];
  }
> = {
  56: {
    chainName: 'BNB Smart Chain',
    nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
    rpcUrls: ['https://bsc-rpc.publicnode.com'],
    blockExplorerUrls: ['https://bscscan.com'],
  },
  137: {
    chainName: 'Polygon',
    nativeCurrency: { name: 'POL', symbol: 'POL', decimals: 18 },
    rpcUrls: ['https://polygon-bor-rpc.publicnode.com'],
    blockExplorerUrls: ['https://polygonscan.com'],
  },
  42161: {
    chainName: 'Arbitrum One',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: ['https://arbitrum-one-rpc.publicnode.com'],
    blockExplorerUrls: ['https://arbiscan.io'],
  },
  10: {
    chainName: 'OP Mainnet',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: ['https://optimism-rpc.publicnode.com'],
    blockExplorerUrls: ['https://optimistic.etherscan.io'],
  },
  8453: {
    chainName: 'Base',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: ['https://base-rpc.publicnode.com'],
    blockExplorerUrls: ['https://basescan.org'],
  },
  43114: {
    chainName: 'Avalanche C-Chain',
    nativeCurrency: { name: 'AVAX', symbol: 'AVAX', decimals: 18 },
    rpcUrls: ['https://avalanche-c-chain-rpc.publicnode.com'],
    blockExplorerUrls: ['https://snowtrace.io'],
  },
};

export async function switchChain(id: number) {
  const p = need();
  const hex = `0x${id.toString(16)}`;
  try {
    await p.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: hex }],
    });
  } catch (err) {
    // 4902: the wallet doesn't have this chain configured.
    if ((err as { code?: number }).code !== 4902 || !ADD_CHAIN[id]) throw err;
    await p.request({
      method: 'wallet_addEthereumChain',
      params: [{ chainId: hex, ...ADD_CHAIN[id] }],
    });
  }
}

const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const word = (addr: string) => addr.toLowerCase().replace(/^0x/, '').padStart(64, '0');

export async function balanceOf(token: string, owner: string): Promise<bigint> {
  const p = need();
  if (token.toLowerCase() === NATIVE)
    return BigInt(
      (await p.request({
        method: 'eth_getBalance',
        params: [owner, 'latest'],
      })) as string,
    );
  const out = (await p.request({
    method: 'eth_call',
    params: [{ to: token, data: `0x70a08231${word(owner)}` }, 'latest'],
  })) as string;
  return BigInt(out === '0x' ? 0 : out);
}

export async function allowance(token: string, owner: string, spender: string): Promise<bigint> {
  const out = (await need().request({
    method: 'eth_call',
    params: [{ to: token, data: `0xdd62ed3e${word(owner)}${word(spender)}` }, 'latest'],
  })) as string;
  return BigInt(out === '0x' ? 0 : out);
}

/** Approves exactly `amount` (never unlimited). */
export function approveTx(token: string, spender: string, amount: bigint) {
  return {
    to: token,
    data: `0x095ea7b3${word(spender)}${amount.toString(16).padStart(64, '0')}`,
    value: '0x0',
  };
}

export async function sendTx(from: string, tx: { to: string; data: string; value: string; gas?: string | null }): Promise<string> {
  return (await need().request({
    method: 'eth_sendTransaction',
    params: [
      {
        from,
        to: tx.to,
        data: tx.data,
        value: tx.value,
        ...(tx.gas ? { gas: tx.gas } : {}),
      },
    ],
  })) as string;
}

/** Waits for the transaction to be mined; throws if it reverted. */
export async function waitForReceipt(hash: string, timeoutMs = 10 * 60_000): Promise<void> {
  const p = need();
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = (await p.request({
      method: 'eth_getTransactionReceipt',
      params: [hash],
    })) as { status?: string } | null;
    if (r?.status) {
      if (r.status !== '0x1') throw new Error('The transaction failed on-chain (reverted). No tokens were swapped; only gas was spent.');
      return;
    }
    await new Promise((res) => setTimeout(res, 2500));
  }
  throw new Error('Still waiting for the transaction. Check it in your wallet or on the block explorer.');
}

/** User rejected in the wallet: not an error worth a red banner. */
export const isUserRejection = (err: unknown) => (err as { code?: number }).code === 4001;
