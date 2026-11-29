import { openSyncDb, type SealedBlob } from "./sync-store";

/**
 * Encryption of the synchronization layer (Step 17) — the approved design B, option 2
 * ("recordar neste dispositivo", docs/architecture/data-security.md, approved 2026-11-24):
 *
 *   DEK  random AES-256-GCM data key per user; encrypts every queued payload and the cached
 *        snapshot. Generated extractable ONLY to be wrapped; used in memory as non-extractable.
 *   KEK  non-extractable AES-KW key per user, kept in IndexedDB (a CryptoKey object: the raw
 *        bytes never leave the browser's crypto implementation). Wraps the DEK.
 *   AAD  "aureon.sync|<purpose>|<userId>|<id>": a ciphertext only opens for its owner, its
 *        purpose and its item (swapping items or users fails the GCM check).
 *
 * Web Crypto primitives only; no custom algorithm. What it protects: a copy of the browser
 * profile's files (the payloads are unreadable without the browser's key store). What it does
 * NOT protect: someone using this browser unlocked — as the approved design states and the
 * interface says. No passphrase is involved (the passphrase part of design B is Step 18).
 */
const enc = new TextEncoder();
const dec = new TextDecoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("Web Crypto unavailable");
  return s;
}

async function dataKey(userId: string): Promise<CryptoKey> {
  const db = await openSyncDb();
  const existing = await db.get("keys", userId);
  if (existing && existing.userId === userId) {
    return subtle().unwrapKey("raw", existing.wrappedDek, existing.kek, "AES-KW", { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  const kek = await subtle().generateKey({ name: "AES-KW", length: 256 }, false, ["wrapKey", "unwrapKey"]);
  const dek = await subtle().generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const wrappedDek = await subtle().wrapKey("raw", dek, kek, "AES-KW");
  // Two tabs may race to create the key: the first one written wins and both use it.
  const tx = db.transaction("keys", "readwrite");
  const raced = await tx.store.get(userId);
  if (!raced) await tx.store.put({ userId, kek, wrappedDek, createdAt: new Date().toISOString() });
  await tx.done;
  const stored = raced ?? { kek, wrappedDek };
  return subtle().unwrapKey("raw", stored.wrappedDek, stored.kek, "AES-KW", { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

function keyFor(userId: string): Promise<CryptoKey> {
  let k = keyCache.get(userId);
  if (!k) {
    k = dataKey(userId);
    k.catch(() => keyCache.delete(userId));
    keyCache.set(userId, k);
  }
  return k;
}

function aad(purpose: "op" | "conflict" | "cache" | "vault", userId: string, id: string): Uint8Array {
  return enc.encode(`aureon.sync|${purpose}|${userId}|${id}`);
}

export async function seal(purpose: "op" | "conflict" | "cache" | "vault", userId: string, id: string, value: unknown): Promise<SealedBlob> {
  const key = await keyFor(userId);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = await subtle().encrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: aad(purpose, userId, id) as BufferSource, tagLength: 128 }, key, enc.encode(JSON.stringify(value)));
  return { iv, data };
}

/** Throws if the blob was altered, belongs to another user/item, or the key is gone. */
export async function open<T>(purpose: "op" | "conflict" | "cache" | "vault", userId: string, id: string, blob: SealedBlob): Promise<T> {
  const key = await keyFor(userId);
  const plain = await subtle().decrypt({ name: "AES-GCM", iv: blob.iv as BufferSource, additionalData: aad(purpose, userId, id) as BufferSource, tagLength: 128 }, key, blob.data);
  return JSON.parse(dec.decode(plain)) as T;
}

/** Tests: forget the in-memory unwrapped keys (as a page reload would). */
export function forgetKeys(): void {
  keyCache.clear();
}
