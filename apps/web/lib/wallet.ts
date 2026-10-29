import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hmac } from '@noble/hashes/hmac.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { HDKey } from '@scure/bip32';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bytesToNumberLE, numberToBytesLE } from '@noble/curves/utils.js';
import { base58, base58xmr, bech32, createBase58check } from '@scure/base';

/**
 * Self-custody wallet generation, entirely in the browser. The seed phrase is never sent to the
 * API; only the derived address the merchant picks is saved. Paths follow what common wallets use
 * (MetaMask, TronLink, Phantom, Electrum/BlueWallet), so the phrase imports straight into them.
 */

const EVM = ['ethereum', 'bsc', 'polygon', 'arbitrum', 'optimism', 'base', 'avax', 'zksyncera', 'linea'];

export const WALLET_NETWORKS: Record<string, { family: string; app: string }> = {
  ...Object.fromEntries(EVM.map((n) => [n, { family: 'evm', app: 'MetaMask, Rabby, Trust Wallet' }])),
  tron: { family: 'tron', app: 'TronLink, Trust Wallet' },
  bitcoin: { family: 'bitcoin', app: 'Electrum, BlueWallet, Sparrow' },
  litecoin: { family: 'litecoin', app: 'Electrum-LTC, Trust Wallet' },
  dogecoin: { family: 'dogecoin', app: 'Dogecoin Core, Trust Wallet' },
  solana: { family: 'solana', app: 'Phantom, Solflare' },
  ripple: { family: 'ripple', app: 'Trust Wallet, Ledger Live' },
  bitcoincash: { family: 'bitcoincash', app: 'Electron Cash (BIP39 seed), Trust Wallet' },
  // Not from the phrase: Monero gets its own keys (see newMoneroWallet).
  monero: { family: 'monero', app: 'Feather or Cake Wallet ("Restore from keys")' },
};

/** Families derived from a BIP39 phrase; monero is generated separately. */
export const PHRASE_FAMILIES = ['evm', 'tron', 'bitcoin', 'litecoin', 'dogecoin', 'solana', 'ripple', 'bitcoincash'];

export const FAMILY_LABELS: Record<string, string> = {
  evm: 'Ethereum & EVM chains (BSC, Polygon, Base, Arbitrum…)',
  tron: 'Tron',
  bitcoin: 'Bitcoin',
  litecoin: 'Litecoin',
  dogecoin: 'Dogecoin',
  solana: 'Solana',
  ripple: 'XRP Ledger',
  bitcoincash: 'Bitcoin Cash',
  monero: 'Monero',
};

const b58check = createBase58check(sha256);
const hash160 = (b: Uint8Array) => ripemd160(sha256(b));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function secpKey(seed: Uint8Array, path: string): HDKey {
  const k = HDKey.fromMasterSeed(seed).derive(path);
  if (!k.privateKey || !k.publicKey) throw new Error('Key derivation failed');
  return k;
}

/** Last 20 bytes of keccak(uncompressed pubkey without prefix). */
function evmBytes(k: HDKey): Uint8Array {
  return keccak_256(secp256k1.getPublicKey(k.privateKey!, false).slice(1)).slice(-20);
}

/** EIP-55 mixed-case checksum. */
function evmChecksum(addr: Uint8Array): string {
  const hex = toHex(addr);
  const h = toHex(keccak_256(new TextEncoder().encode(hex)));
  return '0x' + [...hex].map((c, i) => (parseInt(h[i]!, 16) >= 8 ? c.toUpperCase() : c)).join('');
}

const segwit = (hrp: string, k: HDKey) => bech32.encode(hrp, [0, ...bech32.toWords(hash160(k.publicKey!))]);

/** SLIP-0010 ed25519 derivation (hardened only), as used by Phantom/Solflare. */
function ed25519Key(seed: Uint8Array, path: number[]): Uint8Array {
  let I = hmac(sha512, new TextEncoder().encode('ed25519 seed'), seed);
  for (const index of path) {
    const data = new Uint8Array(37);
    data.set(I.slice(0, 32), 1);
    new DataView(data.buffer).setUint32(33, (index | 0x80000000) >>> 0);
    I = hmac(sha512, I.slice(32), data);
  }
  return I.slice(0, 32);
}

const XRP_ALPHABET = 'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz';
const BTC_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** XRP classic address: base58check of 0x00 + hash160(pubkey), in Ripple's alphabet. */
export function xrpAddress(pubkey: Uint8Array): string {
  return [...b58check.encode(new Uint8Array([0x00, ...hash160(pubkey)]))].map((c) => XRP_ALPHABET[BTC_ALPHABET.indexOf(c)]).join('');
}

/** Bitcoin Cash CashAddr (P2PKH) per the cashaddr spec. */
export function cashAddress(h160: Uint8Array, prefix = 'bitcoincash'): string {
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const GEN = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];
  const polymod = (v: number[]) => {
    let c = 1n;
    for (const d of v) {
      const c0 = c >> 35n;
      c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d);
      GEN.forEach((g, i) => {
        if ((c0 >> BigInt(i)) & 1n) c ^= g;
      });
    }
    return c ^ 1n;
  };
  const data = bech32.toWords(new Uint8Array([0x00, ...h160])); // version 0 = P2PKH, 160-bit hash
  const mod = polymod([...[...prefix].map((ch) => ch.charCodeAt(0) & 31), 0, ...data, 0, 0, 0, 0, 0, 0, 0, 0]);
  const checksum = Array.from({ length: 8 }, (_, i) => Number((mod >> BigInt(5 * (7 - i))) & 31n));
  return `${prefix}:${[...data, ...checksum].map((d) => CHARSET[d]).join('')}`;
}

export function deriveAddresses(mnemonic: string): Record<string, string> {
  const seed = mnemonicToSeedSync(mnemonic);
  return {
    evm: evmChecksum(evmBytes(secpKey(seed, "m/44'/60'/0'/0/0"))),
    tron: b58check.encode(new Uint8Array([0x41, ...evmBytes(secpKey(seed, "m/44'/195'/0'/0/0"))])),
    bitcoin: segwit('bc', secpKey(seed, "m/84'/0'/0'/0/0")),
    litecoin: segwit('ltc', secpKey(seed, "m/84'/2'/0'/0/0")),
    dogecoin: b58check.encode(new Uint8Array([0x1e, ...hash160(secpKey(seed, "m/44'/3'/0'/0/0").publicKey!)])),
    solana: base58.encode(ed25519.getPublicKey(ed25519Key(seed, [44, 501, 0, 0]))),
    ripple: xrpAddress(secpKey(seed, "m/44'/144'/0'/0/0").publicKey!),
    bitcoincash: cashAddress(hash160(secpKey(seed, "m/44'/145'/0'/0/0").publicKey!)),
  };
}

/**
 * Monero standard wallet from a private spend key (random when omitted). Monero wallets don't use
 * BIP39, so the backup is the key pair, restorable in Feather/Cake via "Restore from keys".
 */
export function newMoneroWallet(spendHex?: string) {
  const spend = spendHex ? xmrReduce(hexBytes(spendHex)) : xmrReduce(crypto.getRandomValues(new Uint8Array(64)));
  // Deterministic view key, as the official wallet does: Keccak-256 of the spend key, mod l.
  const view = xmrReduce(keccak_256(numberToBytesLE(spend, 32)));
  return { address: moneroAddress(spend, view), spendKey: toHex(numberToBytesLE(spend, 32)), viewKey: toHex(numberToBytesLE(view, 32)) };
}

const xmrReduce = (b: Uint8Array) => bytesToNumberLE(b) % ed25519.Point.Fn.ORDER;

/** Network byte 18 (mainnet standard) + public spend + public view + 4-byte Keccak checksum, Monero base58. */
export function moneroAddress(spend: bigint, view: bigint): string {
  const pub = (k: bigint) => ed25519.Point.BASE.multiply(k).toBytes();
  const data = new Uint8Array([0x12, ...pub(spend), ...pub(view)]);
  return base58xmr.encode(new Uint8Array([...data, ...keccak_256(data).slice(0, 4)]));
}

export const moneroPublicKey = (secretHex: string) => toHex(ed25519.Point.BASE.multiply(xmrReduce(hexBytes(secretHex))).toBytes());

const hexBytes = (h: string) => new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16)));

export const newMnemonic = () => generateMnemonic(wordlist, 128);
export const isValidMnemonic = (m: string) => validateMnemonic(m.trim().toLowerCase().split(/\s+/).join(' '), wordlist);
