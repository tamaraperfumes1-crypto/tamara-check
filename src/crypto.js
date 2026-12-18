// Password encryption shared by the cloud check (Node) and the phone dashboard (browser).
// PBKDF2-SHA256 -> AES-256-GCM over gzip'd JSON. Same format on both sides, so the
// public website only ever holds ciphertext: supplier links and prices stay private.
import { webcrypto } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

const subtle = webcrypto.subtle;
const enc = new TextEncoder();
export const ITERATIONS = 250000;

async function deriveKey(password, salt, iterations) {
  const base = await subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function encryptJson(value, password, { iterations = ITERATIONS } = {}) {
  if (!password || String(password).length < 8) throw new Error('password must be at least 8 characters');
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, iterations);
  const plain = gzipSync(Buffer.from(JSON.stringify(value), 'utf8'));
  const data = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  const b64 = (u) => Buffer.from(u).toString('base64');
  return { v: 1, kdf: 'PBKDF2-SHA256', cipher: 'AES-256-GCM', zip: 'gzip', iter: iterations, salt: b64(salt), iv: b64(iv), data: b64(data) };
}

export async function decryptJson(box, password) {
  if (!box || box.v !== 1) throw new Error('unknown encrypted file format');
  const u = (s) => new Uint8Array(Buffer.from(s, 'base64'));
  const key = await deriveKey(password, u(box.salt), box.iter || ITERATIONS);
  let plain;
  try { plain = await subtle.decrypt({ name: 'AES-GCM', iv: u(box.iv) }, key, u(box.data)); }
  catch { throw new Error('wrong password (or damaged file)'); }
  const buf = Buffer.from(plain);
  return JSON.parse((box.zip === 'gzip' ? gunzipSync(buf) : buf).toString('utf8'));
}
