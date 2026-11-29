import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { EntityName } from "@/domain/schemas";

/**
 * Step 17 — the ONLY data the app keeps in IndexedDB: the synchronization layer.
 *
 *   keys   the device key of each user (approved design B, option 2 — "recordar neste
 *          dispositivo"): a non-extractable AES-KW key that wraps that user's data key.
 *   queue  operations that have not reached Supabase yet. Metadata in clear (ids, entity,
 *          kind, status, retries — no amounts, no descriptions); the payload ENCRYPTED.
 *   cache  the last authoritative snapshot of the user, ENCRYPTED — only so the app can open
 *          offline for a while. Deleted on logout and replaced after every successful sync.
 *   meta   per-user sync cursor and timestamps (no financial data).
 *   vault  Step 18, "recordar en este dispositivo": the user's root key ENCRYPTED with this
 *          device's non-extractable key (approved design B, option 2), plus the user's wrapped
 *          key material (not secret). Lets this device unlock without the passphrase.
 *
 * Never: tokens, passwords, credentials, the service_role key, or any financial value in clear.
 * Supabase stays the source of truth; nothing here is authoritative.
 */
export const SYNC_DB_NAME = "aureon-sync";
const SYNC_DB_VERSION = 2;

export interface SealedBlob {
  /** AES-GCM IV (12 random bytes, new for every encryption). */
  iv: Uint8Array;
  /** Ciphertext + GCM tag. */
  data: ArrayBuffer;
}

export type QueueKind = "insert" | "update" | "delete" | "preferences";
export type QueueStatus = "pending" | "failed" | "conflict";

export interface QueuedOperation {
  /** Unique operation id (uuidv7) — the server's idempotency key (sync_operations). */
  opId: string;
  /** Authenticated owner. Checked before processing; another user's items are never touched. */
  userId: string;
  /** Operations committed together (one in-app transaction) are sent together, atomically. */
  groupId: string;
  /** Global order (FIFO). */
  seq: number;
  entity: EntityName | "preferences";
  entityId: string;
  kind: QueueKind;
  createdAt: string;
  retryCount: number;
  status: QueueStatus;
  /** Epoch ms before which the item is not retried (exponential backoff). */
  nextAttemptAt: number;
  /** Safe error code of the last failure (no message, no data). */
  lastError: string | null;
  /** { record, baseRev } or the preferences payload — encrypted. */
  payload: SealedBlob;
  /** Conflict: the server's version at the time (encrypted), to show both and let the user choose. */
  server?: SealedBlob | null;
}

export interface KeyEntry {
  userId: string;
  /** Non-extractable AES-KW key (stays inside the browser's crypto implementation). */
  kek: CryptoKey;
  /** The user's AES-256-GCM data key, wrapped by `kek`. */
  wrappedDek: ArrayBuffer;
  createdAt: string;
}

export interface CacheEntry {
  userId: string;
  savedAt: string;
  cursor: string;
  snapshot: SealedBlob;
}

export interface VaultEntry {
  userId: string;
  rootVersion: number;
  /** { urk } sealed with the device key (AAD binds user and purpose). */
  root: SealedBlob;
  /** Wrapped key material as the server has it (nothing in it opens without the root key). */
  material: unknown;
  savedAt: string;
}

export interface MetaEntry {
  userId: string;
  cursor: string | null;
  lastSyncAt: string | null;
}

interface SyncSchema extends DBSchema {
  keys: { key: string; value: KeyEntry };
  queue: { key: string; value: QueuedOperation; indexes: { byUser: [string, number] } };
  cache: { key: string; value: CacheEntry };
  meta: { key: string; value: MetaEntry };
  vault: { key: string; value: VaultEntry };
}

export type SyncDb = IDBPDatabase<SyncSchema>;
let dbPromise: Promise<SyncDb> | null = null;

export function openSyncDb(): Promise<SyncDb> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB unavailable"));
  dbPromise ??= openDB<SyncSchema>(SYNC_DB_NAME, SYNC_DB_VERSION, {
    upgrade(db, oldVersion) {
      if (oldVersion < 1) {
        db.createObjectStore("keys", { keyPath: "userId" });
        const queue = db.createObjectStore("queue", { keyPath: "opId" });
        queue.createIndex("byUser", ["userId", "seq"]);
        db.createObjectStore("cache", { keyPath: "userId" });
        db.createObjectStore("meta", { keyPath: "userId" });
      }
      if (oldVersion < 2) db.createObjectStore("vault", { keyPath: "userId" });
    },
    blocking() {
      void dbPromise?.then((db) => db.close());
      dbPromise = null;
    },
  }).catch((error: unknown) => {
    dbPromise = null;
    throw error;
  });
  return dbPromise;
}

/** Tests: drop the connection so the next test can delete or reopen the database. */
export async function closeSyncDb(): Promise<void> {
  const p = dbPromise;
  dbPromise = null;
  if (p) (await p.catch(() => null))?.close();
}

/** The queue of one user, in order. Items of other users are never returned. */
export async function userQueue(userId: string): Promise<QueuedOperation[]> {
  const db = await openSyncDb();
  const items = await db.getAllFromIndex("queue", "byUser", IDBKeyRange.bound([userId, -Infinity], [userId, Infinity]));
  return items.filter((i) => i.userId === userId);
}

export async function putQueued(items: QueuedOperation[]): Promise<void> {
  if (items.length === 0) return;
  const db = await openSyncDb();
  const tx = db.transaction("queue", "readwrite");
  for (const item of items) await tx.store.put(item);
  await tx.done;
}

export async function deleteQueued(opIds: string[]): Promise<void> {
  if (opIds.length === 0) return;
  const db = await openSyncDb();
  const tx = db.transaction("queue", "readwrite");
  for (const id of opIds) await tx.store.delete(id);
  await tx.done;
}

export async function readMeta(userId: string): Promise<MetaEntry> {
  const db = await openSyncDb();
  return (await db.get("meta", userId)) ?? { userId, cursor: null, lastSyncAt: null };
}

export async function writeMeta(entry: MetaEntry): Promise<void> {
  const db = await openSyncDb();
  await db.put("meta", entry);
}

export async function readCache(userId: string): Promise<CacheEntry | undefined> {
  const db = await openSyncDb();
  const entry = await db.get("cache", userId);
  return entry?.userId === userId ? entry : undefined;
}

export async function writeCache(entry: CacheEntry): Promise<void> {
  const db = await openSyncDb();
  await db.put("cache", entry);
}

/** Logout: the cached snapshot goes; the queue (pending changes, encrypted) stays for the next login. */
export async function deleteCache(userId: string): Promise<void> {
  const db = await openSyncDb();
  await db.delete("cache", userId);
  await db.delete("meta", userId);
}

export async function readVault(userId: string): Promise<VaultEntry | undefined> {
  const db = await openSyncDb();
  const v = await db.get("vault", userId);
  return v?.userId === userId ? v : undefined;
}

export async function writeVault(entry: VaultEntry): Promise<void> {
  const db = await openSyncDb();
  await db.put("vault", entry);
}

/** "Olvidar este dispositivo": the next unlock needs the passphrase again. */
export async function deleteVault(userId: string): Promise<void> {
  const db = await openSyncDb();
  await db.delete("vault", userId);
}

