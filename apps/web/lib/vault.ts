/**
 * Client-side encryption for wallet backups: PBKDF2-SHA256 (600k rounds) of the admin's password →
 * AES-256-GCM. Only the resulting ciphertext is sent to the API, so a database leak alone doesn't
 * expose any phrase; it would still take guessing the password.
 */

export interface Ciphertext {
  v: 1;
  salt: string;
  iv: string;
  ct: string;
  iter: number;
}

const ITERATIONS = 600_000;
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))));
const unb64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function subtle(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) throw new Error('Encrypted backups need HTTPS (or localhost) in the browser.');
  return crypto.subtle;
}

async function deriveKey(password: string, salt: Uint8Array<ArrayBuffer>, iter: number) {
  const base = await subtle().importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, base, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function encryptSecret(plaintext: string, password: string): Promise<Ciphertext> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, ITERATIONS);
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
  return { v: 1, salt: b64(salt), iv: b64(iv), ct: b64(ct), iter: ITERATIONS };
}

export async function decryptSecret(c: Ciphertext, password: string): Promise<string> {
  const key = await deriveKey(password, unb64(c.salt), c.iter);
  try {
    return new TextDecoder().decode(await subtle().decrypt({ name: 'AES-GCM', iv: unb64(c.iv) }, key, unb64(c.ct)));
  } catch {
    // The server accepted the password, so this means it was changed since the backup was made.
    throw new Error("Couldn't decrypt: this backup was encrypted with a different password.");
  }
}
