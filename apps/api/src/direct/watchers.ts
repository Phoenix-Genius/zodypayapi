import { sha256 } from '@noble/hashes/sha2.js';
import { createBase58check } from '@scure/base';
import type { Ctx } from '../context.js';
import { Decimal, fmt } from '../lib/money.js';
import { requestJson } from '../providers/http.js';
import { EVM_CHAIN_IDS, EVM_RPC_DEFAULTS, type DirectAsset } from './assets.js';

/** A transfer into a watched address. `final` = the source only reports irreversible transactions. */
export interface Incoming {
  txHash: string;
  amount: string;
  confirmations: number;
  final: boolean;
  /** Unix ms, when known; used to ignore transfers older than the payment. */
  time: number | null;
}

export interface WatchTarget {
  asset: DirectAsset;
  address: string;
  /** Earliest moment a matching deposit could have been made. */
  sinceMs: number;
  /** EVM only: first block to scan (recorded when the payment's deposit was created). */
  fromBlock: number | null;
}

const P = 'direct';
const units = (raw: string | bigint | number, decimals: number) => fmt(new Decimal(raw.toString()).div(new Decimal(10).pow(decimals)));
const json = <T>(ctx: Ctx, url: string, init: RequestInit = {}) => requestJson<T>(ctx.fetch, P, url, { timeoutMs: 10_000, ...init });
const post = <T>(ctx: Ctx, url: string, body: unknown, headers: Record<string, string> = {}) =>
  json<T>(ctx, url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

// ---------------- EVM ----------------

export function evmRpcUrl(ctx: Ctx, network: string): string {
  const overrides = Object.fromEntries(
    (ctx.config.EVM_RPC_URLS ?? '')
      .split(',')
      .map((kv) => kv.split('=').map((x) => x.trim()))
      .filter((kv) => kv.length === 2 && kv[0] && kv[1]),
  );
  const url = overrides[network] ?? EVM_RPC_DEFAULTS[network];
  if (!url) throw new Error(`No RPC for ${network}`);
  return url;
}

async function rpc<T>(ctx: Ctx, network: string, method: string, params: unknown[]): Promise<T> {
  const r = await post<{ result?: T; error?: { message: string } }>(ctx, evmRpcUrl(ctx, network), { jsonrpc: '2.0', id: 1, method, params });
  if (r.error) throw new Error(`${network} ${method}: ${r.error.message}`);
  return r.result as T;
}

export async function evmBlockNumber(ctx: Ctx, network: string): Promise<number> {
  return Number(BigInt(await rpc<string>(ctx, network, 'eth_blockNumber', [])));
}

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MAX_RANGE = 2000;

/** ERC-20 Transfer logs to `address`, scanned from `from` in chunks. Returns the last block scanned. */
async function evmTokenTransfers(ctx: Ctx, t: WatchTarget, from: number) {
  const latest = await evmBlockNumber(ctx, t.asset.network);
  const out: Incoming[] = [];
  let start = Math.max(from, latest - 5 * MAX_RANGE);
  let scanned = start - 1;
  const topicTo = '0x' + t.address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  while (start <= latest) {
    const end = Math.min(latest, start + MAX_RANGE - 1);
    const logs = await rpc<{ transactionHash: string; blockNumber: string; data: string; removed?: boolean }[]>(ctx, t.asset.network, 'eth_getLogs', [
      { address: t.asset.contract, fromBlock: '0x' + start.toString(16), toBlock: '0x' + end.toString(16), topics: [TRANSFER_TOPIC, null, topicTo] },
    ]);
    for (const l of logs) {
      if (l.removed) continue;
      const block = Number(BigInt(l.blockNumber));
      out.push({ txHash: l.transactionHash, amount: units(BigInt(l.data), t.asset.decimals), confirmations: latest - block + 1, final: false, time: null });
    }
    scanned = end;
    start = end + 1;
  }
  return { transfers: out, scanned, latest };
}

/** Re-checks a seen EVM deposit (reorgs, confirmations). Null if the tx is gone or failed. */
export async function evmConfirmations(ctx: Ctx, network: string, txHash: string): Promise<number | null> {
  const [receipt, latest] = await Promise.all([
    rpc<{ status: string; blockNumber: string } | null>(ctx, network, 'eth_getTransactionReceipt', [txHash]),
    evmBlockNumber(ctx, network),
  ]);
  if (!receipt || receipt.status !== '0x1') return null;
  return latest - Number(BigInt(receipt.blockNumber)) + 1;
}

/** Native coin transfers need an indexer: Etherscan's multichain v2 API. */
async function evmNativeTransfers(ctx: Ctx, t: WatchTarget): Promise<Incoming[]> {
  const qs = new URLSearchParams({
    chainid: String(EVM_CHAIN_IDS[t.asset.network]),
    module: 'account',
    action: 'txlist',
    address: t.address,
    startblock: String(t.fromBlock ?? 0),
    sort: 'desc',
    page: '1',
    offset: '100',
    apikey: ctx.config.ETHERSCAN_API_KEY ?? '',
  });
  const r = await json<{ status: string; message: string; result: unknown }>(ctx, `https://api.etherscan.io/v2/api?${qs}`);
  if (!Array.isArray(r.result)) {
    if (r.message === 'No transactions found') return [];
    throw new Error(`etherscan: ${String(r.result)}`);
  }
  return (r.result as { hash: string; to: string; value: string; isError: string; confirmations: string; timeStamp: string }[])
    .filter((x) => x.to?.toLowerCase() === t.address.toLowerCase() && x.isError === '0' && x.value !== '0')
    .map((x) => ({ txHash: x.hash, amount: units(x.value, 18), confirmations: Number(x.confirmations), final: false, time: Number(x.timeStamp) * 1000 }));
}

// ---------------- Tron (TronGrid) ----------------

const tronHex = (address: string) =>
  Array.from(createBase58check(sha256).decode(address), (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toLowerCase();

async function tronTransfers(ctx: Ctx, t: WatchTarget): Promise<Incoming[]> {
  const headers: Record<string, string> = ctx.config.TRONGRID_API_KEY ? { 'TRON-PRO-API-KEY': ctx.config.TRONGRID_API_KEY } : {};
  const base = `https://api.trongrid.io/v1/accounts/${t.address}`;
  const common = `only_to=true&only_confirmed=true&limit=50&min_timestamp=${t.sinceMs}`;
  if (t.asset.kind === 'trc20') {
    const r = await json<{ data: { transaction_id: string; value: string; to: string; block_timestamp: number; token_info: { address: string } }[] }>(
      ctx,
      `${base}/transactions/trc20?${common}&contract_address=${t.asset.contract}`,
      { headers },
    );
    return r.data
      .filter((x) => x.to === t.address && x.token_info?.address === t.asset.contract)
      .map((x) => ({ txHash: x.transaction_id, amount: units(x.value, t.asset.decimals), confirmations: 0, final: true, time: x.block_timestamp }));
  }
  const me = tronHex(t.address);
  const r = await json<{
    data: { txID: string; block_timestamp: number; ret?: { contractRet: string }[]; raw_data: { contract: { type: string; parameter: { value: { amount?: number; to_address?: string } } }[] } }[];
  }>(ctx, `${base}/transactions?${common}`, { headers });
  return r.data.flatMap((x) => {
    const c = x.raw_data.contract[0];
    if (c?.type !== 'TransferContract' || x.ret?.[0]?.contractRet !== 'SUCCESS') return [];
    if (c.parameter.value.to_address?.toLowerCase() !== me || !c.parameter.value.amount) return [];
    return [{ txHash: x.txID, amount: units(c.parameter.value.amount, 6), confirmations: 0, final: true, time: x.block_timestamp }];
  });
}

// ---------------- UTXO chains ----------------

const ESPLORA: Record<string, string> = { bitcoin: 'https://mempool.space/api', litecoin: 'https://litecoinspace.org/api' };
const BLOCKCHAIR: Record<string, string> = { dogecoin: 'dogecoin', bitcoincash: 'bitcoin-cash' };

/** Dogecoin without a Blockchair key: BlockCypher (keyless ~100 requests/hour). */
async function blockcypherTransfers(ctx: Ctx, t: WatchTarget): Promise<Incoming[]> {
  const token = ctx.config.BLOCKCYPHER_TOKEN ? `&token=${ctx.config.BLOCKCYPHER_TOKEN}` : '';
  const r = await json<{
    txrefs?: BlockcypherRef[];
    unconfirmed_txrefs?: BlockcypherRef[];
  }>(ctx, `https://api.blockcypher.com/v1/doge/main/addrs/${t.address}?limit=50${token}`);
  // Each ref is one input or output; outputs to us have tx_input_n = -1. Sum them per transaction.
  const byTx = new Map<string, Incoming>();
  for (const ref of [...(r.txrefs ?? []), ...(r.unconfirmed_txrefs ?? [])]) {
    if (ref.tx_input_n !== -1 || ref.double_spend) continue;
    const prev = byTx.get(ref.tx_hash);
    const amount = new Decimal(prev?.amount ?? 0).add(new Decimal(ref.value).div(1e8));
    const time = Date.parse(ref.confirmed ?? ref.received ?? '') || null;
    byTx.set(ref.tx_hash, { txHash: ref.tx_hash, amount: fmt(amount), confirmations: ref.confirmations ?? 0, final: false, time });
  }
  return [...byTx.values()];
}

interface BlockcypherRef {
  tx_hash: string;
  tx_input_n: number;
  value: number;
  confirmations?: number;
  confirmed?: string;
  received?: string;
  double_spend?: boolean;
}

async function utxoTransfers(ctx: Ctx, t: WatchTarget): Promise<Incoming[]> {
  const esplora = ESPLORA[t.asset.network];
  if (esplora) {
    const [txs, tip] = await Promise.all([
      json<{ txid: string; status: { confirmed: boolean; block_height?: number; block_time?: number }; vout: { scriptpubkey_address?: string; value: number }[] }[]>(
        ctx,
        `${esplora}/address/${t.address}/txs`,
      ),
      json<number>(ctx, `${esplora}/blocks/tip/height`),
    ]);
    return txs.flatMap((x) => {
      const sats = x.vout.filter((o) => o.scriptpubkey_address === t.address).reduce((s, o) => s + o.value, 0);
      if (!sats) return [];
      const conf = x.status.confirmed && x.status.block_height ? tip - x.status.block_height + 1 : 0;
      return [{ txHash: x.txid, amount: units(sats, 8), confirmations: conf, final: false, time: x.status.block_time ? x.status.block_time * 1000 : null }];
    });
  }
  if (t.asset.network === 'dogecoin' && !ctx.config.BLOCKCHAIR_API_KEY) return blockcypherTransfers(ctx, t);
  const chain = BLOCKCHAIR[t.asset.network];
  if (!chain) throw new Error(`No watcher for ${t.asset.network}`);
  const addr = t.address.replace(/^bitcoincash:/, '');
  const key = ctx.config.BLOCKCHAIR_API_KEY ? `&key=${ctx.config.BLOCKCHAIR_API_KEY}` : '';
  const r = await json<{
    data: Record<string, { transactions: { hash: string; time: string; balance_change: number; block_id: number }[] }>;
    context: { state: number };
  }>(ctx, `https://api.blockchair.com/${chain}/dashboards/address/${addr}?transaction_details=true&limit=50${key}`);
  const txs = Object.values(r.data)[0]?.transactions ?? [];
  return txs
    .filter((x) => x.balance_change > 0)
    .map((x) => ({
      txHash: x.hash,
      amount: units(x.balance_change, 8),
      confirmations: x.block_id > 0 ? r.context.state - x.block_id + 1 : 0,
      final: false,
      time: Date.parse(x.time + 'Z'),
    }));
}

// ---------------- Solana ----------------

async function solRpc<T>(ctx: Ctx, method: string, params: unknown[]): Promise<T> {
  const r = await post<{ result?: T; error?: { message: string } }>(ctx, ctx.config.SOLANA_RPC_URL, { jsonrpc: '2.0', id: 1, method, params });
  if (r.error) throw new Error(`solana ${method}: ${r.error.message}`);
  return r.result as T;
}

interface TokenBalance {
  owner?: string;
  mint: string;
  uiTokenAmount: { amount: string };
}

interface SolTx {
  blockTime: number | null;
  meta: { err: unknown; preBalances: number[]; postBalances: number[]; preTokenBalances?: TokenBalance[]; postTokenBalances?: TokenBalance[] } | null;
  transaction: { message: { accountKeys: ({ pubkey: string } | string)[] } };
}

/** Net change of the wallet's SOL or token balance in one transaction (finalized only). */
async function solTransfers(ctx: Ctx, t: WatchTarget): Promise<Incoming[]> {
  // Tokens land in the wallet's token account(s), so watch those signatures.
  let watch = [t.address];
  if (t.asset.kind === 'spl') {
    const accs = await solRpc<{ value: { pubkey: string }[] }>(ctx, 'getTokenAccountsByOwner', [t.address, { mint: t.asset.contract }, { encoding: 'jsonParsed' }]);
    watch = accs.value.map((a) => a.pubkey);
    if (!watch.length) return [];
  }
  const out: Incoming[] = [];
  for (const account of watch) {
    const sigs = await solRpc<{ signature: string; err: unknown; blockTime: number | null }[]>(ctx, 'getSignaturesForAddress', [
      account,
      { limit: 100, commitment: 'finalized' },
    ]);
    let fetched = 0;
    for (const s of sigs) {
      if (s.err || (s.blockTime && s.blockTime * 1000 < t.sinceMs)) continue;
      const cacheKey = `direct:sol:${t.asset.coin}:${s.signature}`;
      let amount = await ctx.kv.get(cacheKey);
      if (amount === null) {
        // The public RPC rate-limits getTransaction hard; the rest are picked up on the next poll.
        if (++fetched > 8) break;
        const tx = await solRpc<SolTx | null>(ctx, 'getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'finalized' }]);
        amount = tx ? solDelta(tx, t) : '0';
        await ctx.kv.set(cacheKey, amount, 3 * 86400);
      }
      if (new Decimal(amount).gt(0)) out.push({ txHash: s.signature, amount, confirmations: 0, final: true, time: s.blockTime ? s.blockTime * 1000 : null });
    }
  }
  return out;
}

function solDelta(tx: SolTx, t: WatchTarget): string {
  if (!tx.meta || tx.meta.err) return '0';
  if (t.asset.kind === 'sol') {
    const i = tx.transaction.message.accountKeys.findIndex((k) => (typeof k === 'string' ? k : k.pubkey) === t.address);
    if (i < 0) return '0';
    return units(BigInt(tx.meta.postBalances[i]! - tx.meta.preBalances[i]!), 9);
  }
  const sum = (list?: TokenBalance[]) =>
    (list ?? []).filter((b) => b.owner === t.address && b.mint === t.asset.contract).reduce((s, b) => s + BigInt(b.uiTokenAmount.amount), 0n);
  return units(sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances), t.asset.decimals);
}

// ---------------- XRP Ledger ----------------

async function xrpTransfers(ctx: Ctx, t: WatchTarget): Promise<Incoming[]> {
  const r = await post<{
    result: {
      transactions?: { validated: boolean; tx?: XrpTx; tx_json?: XrpTx; hash?: string; meta: { TransactionResult: string; delivered_amount?: unknown } }[];
      error_message?: string;
    };
  }>(ctx, ctx.config.XRPL_RPC_URL, { method: 'account_tx', params: [{ account: t.address, limit: 50, ledger_index_min: -1, ledger_index_max: -1, api_version: 1 }] });
  if (!r.result.transactions) throw new Error(`xrpl: ${r.result.error_message ?? 'no result'}`);
  return r.result.transactions.flatMap((x) => {
    const tx = x.tx ?? x.tx_json;
    // delivered_amount (not Amount) is what actually arrived; strings are XRP drops, objects are IOUs.
    const delivered = x.meta.delivered_amount;
    if (!x.validated || !tx || tx.TransactionType !== 'Payment' || tx.Destination !== t.address) return [];
    if (x.meta.TransactionResult !== 'tesSUCCESS' || typeof delivered !== 'string') return [];
    const time = tx.date != null ? (tx.date + 946684800) * 1000 : null; // Ripple epoch
    return [{ txHash: tx.hash ?? x.hash ?? '', amount: units(delivered, 6), confirmations: 0, final: true, time }];
  });
}

interface XrpTx {
  TransactionType: string;
  Destination?: string;
  hash?: string;
  date?: number;
}

// ---------------- dispatch ----------------

/** Recent incoming transfers; EVM token scans also return the last block scanned (a cursor). */
export async function fetchIncoming(ctx: Ctx, t: WatchTarget, cursor: number | null): Promise<{ transfers: Incoming[]; scanned?: number }> {
  switch (t.asset.kind) {
    case 'evm-token': {
      const from = cursor != null ? cursor + 1 : (t.fromBlock ?? (await evmBlockNumber(ctx, t.asset.network)) - MAX_RANGE);
      const r = await evmTokenTransfers(ctx, t, Math.max(from, t.fromBlock ?? 0));
      return { transfers: r.transfers, scanned: r.scanned };
    }
    case 'evm-native':
      return { transfers: await evmNativeTransfers(ctx, t) };
    case 'trc20':
    case 'trx':
      return { transfers: await tronTransfers(ctx, t) };
    case 'utxo':
      return { transfers: await utxoTransfers(ctx, t) };
    case 'sol':
    case 'spl':
      return { transfers: await solTransfers(ctx, t) };
    case 'xrp':
      return { transfers: await xrpTransfers(ctx, t) };
  }
}
