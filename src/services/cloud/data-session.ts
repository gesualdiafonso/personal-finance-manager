import type { UserProfile } from "@/domain/profile";
import type { EntityName, FinancialSettings } from "@/domain/schemas";
import { uuidv7 } from "@/domain/ids";
import { AppError } from "@/lib/errors/app-error";
import { toIsoWithOffset } from "@/lib/formatting/date";
import { ENTITY_TABLES, ENTITY_WRITE_ORDER, isEntityName } from "./row-mapping";
import { MemoryDb, type CommitChanges } from "@/services/storage/memory-db";

/**
 * The signed-in user's data session (Step 16, D-16-01/02; Step 17 sync engine).
 *
 *   Supabase (source of truth) ──load──▶ MemoryDb (working copy of this tab, in memory)
 *   UI ─▶ repositories ─▶ MemoryDb transaction ─▶ onCommit ─▶ SyncEngine.submit
 *        ─▶ Supabase now, or the encrypted queue (offline) ─▶ applied in memory
 *
 * The browser keeps only the synchronization layer (src/services/sync): the encrypted queue
 * of operations not yet confirmed and an encrypted snapshot of the last sync for opening
 * offline (deleted on logout). Never tokens, passwords or financial values in clear.
 */

export * from "./transport";
import { call, cloudFailure, DATA_RELOADED_EVENT, SYNC_SESSION_EVENT, type CloudChange, type DataTransport, type PreferencesPayload, type SnapshotPayload } from "./transport";
import { SyncEngine } from "@/services/sync/sync-engine";
import { getKeyring, lockKeyring, peekKeyring, type Keyring } from "@/services/crypto/keyring";
import { plaintextFields } from "@/services/crypto/field-envelope";
import { open } from "@/services/sync/sync-crypto";
import { deleteCache, readCache, readMeta, writeMeta } from "@/services/sync/sync-store";

/* ---------------------------------------------------------------------------------------- */
/* Commit planning: in-memory transaction → cloud changes (pure)                            */
/* ---------------------------------------------------------------------------------------- */

export interface CommitPlan {
  changes: CloudChange[];
  preferences: PreferencesPayload | null;
  /** Stores applied in memory only (never sent): technical, per-tab state. */
  localOnly: string[];
  /** Stores not kept in memory after a successful commit (delivered to the server). */
  skipStores: string[];
}

const LOCAL_ONLY_STORES = new Set(["device", "publications", "snapshot", "rollback", "legacy_v1", "migration_log", "credentials", "sessions"]);

function orderCategories(values: Record<string, unknown>[]): Record<string, unknown>[] {
  // Parents before children (two levels at most).
  return [...values].sort((a, b) => Number(a.parentId != null) - Number(b.parentId != null));
}

export function planCommit(c: CommitChanges): CommitPlan {
  const deletions: CloudChange[] = [];
  const writes: CloudChange[] = [];
  for (const entity of [...ENTITY_WRITE_ORDER].reverse()) {
    const ids = new Set<string>();
    for (const key of c.deletes.get(entity) ?? []) ids.add(String(key));
    if (c.clears.has(entity)) for (const v of c.baseValues(entity)) ids.add(String(v.id));
    for (const id of ids) {
      if (!c.before(entity, id)) continue; // never on the server
      deletions.push({ entity, kind: "delete", record: { id }, baseRev: null });
    }
  }
  for (const entity of ENTITY_WRITE_ORDER) {
    let values = c.puts.get(entity) ?? [];
    if (entity === "categories") values = orderCategories(values);
    for (const record of values) {
      const before = c.clears.has(entity) ? undefined : c.before(entity, String(record.id));
      writes.push(
        before
          ? { entity, kind: "update", record, baseRev: Number(before.rev) }
          : { entity, kind: "insert", record, baseRev: null },
      );
    }
  }
  let preferences: PreferencesPayload | null = null;
  const settings = (c.puts.get("settings") ?? []).find((s) => s.key === "financial") as { settings: FinancialSettings } | undefined;
  const profiles = (c.puts.get("profiles") ?? []) as unknown as UserProfile[];
  if (settings || profiles.length > 0) {
    preferences = {};
    if (settings) preferences.settings = settings.settings;
    const p = profiles[0];
    if (p) {
      preferences.display = { secondaryCurrency: p.secondaryCurrency, language: p.language, dateFormat: p.dateFormat };
      preferences.profile = { fullName: p.fullName, phone: p.phone, country: p.country, region: p.region };
    }
  }
  const touched = new Set([...c.puts.keys(), ...c.deletes.keys(), ...c.clears]);
  return {
    changes: [...deletions, ...writes],
    preferences,
    localOnly: [...touched].filter((s) => LOCAL_ONLY_STORES.has(s)),
    skipStores: ["outbox"],
  };
}

/* ---------------------------------------------------------------------------------------- */
/* Session                                                                                    */
/* ---------------------------------------------------------------------------------------- */

const DEVICE_KEY = "aureon.device-id";

/** A per-browser device id (not a secret; tags rows with device_id like before). */
export function deviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_KEY);
    if (existing && /^[A-Za-z0-9._:-]{1,64}$/.test(existing)) return existing;
    const created = uuidv7();
    window.localStorage.setItem(DEVICE_KEY, created);
    return created;
  } catch {
    return uuidv7();
  }
}

export function buildSessionDb(userId: string, snapshot: SnapshotPayload, engine: SyncEngine): MemoryDb {
  const db = new MemoryDb(`aureon-session:${userId}`);
  for (const entity of ENTITY_WRITE_ORDER) db.seed(entity, snapshot.records[entity] ?? []);
  db.seed("settings", [{ key: "financial", settings: snapshot.settings }]);
  db.seed("profiles", [snapshot.profile as unknown as Record<string, unknown>]);
  db.seed("device", [{ key: "device", deviceId: deviceId(), createdAt: toIsoWithOffset(new Date()) }]);
  db.onCommit = async (changes) => {
    const plan = planCommit(changes);
    try {
      // Step 17: sent now when possible, otherwise kept in the encrypted queue — never lost.
      await engine.submit(plan.changes, plan.preferences);
    } catch (error) {
      // A conflict while online means this copy is stale: reload it for the next attempt.
      if (error instanceof AppError && error.code === "CONFLICT") void refreshDataSession();
      throw error;
    }
    return { skipStores: plan.skipStores };
  };
  return db;
}

interface SessionState {
  userId: string;
  db: Promise<MemoryDb>;
  current: MemoryDb | null;
  loadedAt: string | null;
  /** "cache": opened offline from the encrypted snapshot of the last sync. */
  source: "cloud" | "cache" | null;
  failed: boolean;
  engine: SyncEngine;
  /** Step 18: rows that the server still holds with sensitive fields in clear (pre-Step-18). */
  plaintext: PlaintextInventory;
}

export interface PlaintextInventory {
  records: Partial<Record<EntityName, string[]>>;
  profile: boolean;
}

/**
 * Step 18: opens (decrypts) a snapshot as it comes from the server, and lists what is still in
 * clear there (for the encryption migration). A field that does not decrypt fails the load.
 */
export async function openSnapshot(keyring: Keyring, snapshot: SnapshotPayload): Promise<{ snapshot: SnapshotPayload; plaintext: PlaintextInventory }> {
  const records = {} as SnapshotPayload["records"];
  const plaintext: PlaintextInventory = { records: {}, profile: plaintextFields("profiles", snapshot.profile as unknown as Record<string, unknown>).length > 0 };
  for (const entity of ENTITY_WRITE_ORDER) {
    const rows = snapshot.records[entity] ?? [];
    const clear = rows.filter((r) => plaintextFields(entity, r).length > 0).map((r) => String(r.id));
    if (clear.length > 0) plaintext.records[entity] = clear;
    records[entity] = await Promise.all(rows.map((r) => keyring.openRecord(entity, r)));
  }
  const profile = (await keyring.openProfileFields(snapshot.profile.id, snapshot.profile as unknown as Record<string, unknown>)) as unknown as UserProfile;
  return { snapshot: { ...snapshot, records, profile }, plaintext };
}
let transport: DataTransport | null = null;
let session: SessionState | null = null;

export function configureDataTransport(t: DataTransport | null): void {
  transport = t;
}
export function getDataTransport(): DataTransport | null {
  return transport;
}

function snapshotFromDump(dump: Record<string, Record<string, unknown>[]>): SnapshotPayload {
  const records = Object.fromEntries(ENTITY_WRITE_ORDER.map((e) => [e, dump[e] ?? []])) as SnapshotPayload["records"];
  const settings = (dump.settings?.find((s) => s.key === "financial") as { settings: FinancialSettings } | undefined)?.settings;
  const profile = dump.profiles?.[0] as unknown as UserProfile | undefined;
  if (!settings || !profile) throw new AppError("NETWORK_UNAVAILABLE", "Incomplete offline cache");
  return { records, settings, profile, loadedAt: "" };
}

/**
 * Loads the working copy: from Supabase (authoritative); if the server cannot be reached and
 * `allowCache`, from the encrypted snapshot of the last successful sync. Pending queued
 * operations are applied on top in both cases.
 */
async function loadInto(state: SessionState, t: DataTransport, allowCache: boolean): Promise<MemoryDb> {
  const { userId, engine } = state;
  const keyring = getKeyring(userId); // Step 18: no data without unlocked keys
  const result = await call(() => t.load());
  if (result.ok) {
    const opened = await openSnapshot(keyring, result.snapshot);
    state.plaintext = opened.plaintext;
    const db = buildSessionDb(userId, opened.snapshot, engine);
    await engine.overlay(db);
    await writeMeta({ userId, cursor: result.snapshot.loadedAt, lastSyncAt: new Date().toISOString() }).catch(() => undefined);
    if (session === state) {
      state.loadedAt = result.snapshot.loadedAt;
      state.source = "cloud";
    }
    return db;
  }
  if (allowCache && result.code === "network") {
    const cached = await readCache(userId).catch(() => undefined);
    if (cached) {
      const dump = await open<Record<string, Record<string, unknown>[]>>("cache", userId, userId, cached.snapshot);
      const db = buildSessionDb(userId, snapshotFromDump(dump), engine);
      await engine.overlay(db);
      const meta = await readMeta(userId);
      if (!meta.cursor) await writeMeta({ ...meta, cursor: cached.cursor });
      if (session === state) {
        state.loadedAt = cached.savedAt;
        state.source = "cache";
      }
      return db;
    }
  }
  throw cloudFailure(result);
}

function engineHooks(getState: () => SessionState | null) {
  return {
    db: () => getState()?.current ?? null,
    fullReload: () => refreshDataSession(),
    deviceId,
  };
}

/**
 * Starts the data session of `userId`: loads everything from Supabase (or, offline, from the
 * encrypted cache), applies the pending queue, and starts the sync engine. A failed load stays
 * the session's state (queries show the error) until the next call, which retries.
 */
export function openDataSession(userId: string): Promise<MemoryDb> {
  if (!transport) return Promise.reject(new AppError("CLOUD_NOT_READY", "No data transport configured"));
  if (session && session.userId !== userId) void closeDataSession();
  if (session?.userId === userId && !session.failed) return session.db;
  const t = transport;
  const previous = session?.userId === userId ? session : null;
  previous?.engine.stop();
  const ref: { state: SessionState | null } = { state: null };
  const engine = new SyncEngine(userId, t, engineHooks(() => (session === ref.state ? ref.state : null)));
  const state: SessionState = { userId, db: Promise.resolve(null as never), current: null, loadedAt: null, source: null, failed: false, engine, plaintext: { records: {}, profile: false } };
  ref.state = state;
  session = state;
  state.db = loadInto(state, t, true).then(
    async (db) => {
      state.current = db;
      await engine.start({ offline: state.source === "cache" });
      announceSession();
      if (state.source === "cloud") engine.scheduleCacheSave(); // the copy for opening offline
      if (session === state) void engine.sync(state.source === "cache" ? "start-offline" : "queued");
      return db;
    },
    (error: unknown) => {
      state.failed = true;
      throw error;
    },
  );
  state.db.catch(() => undefined); // observed by getSessionDb callers
  return state.db;
}

/** Reloads the whole working copy from the server (conflict, too many remote changes, user). */
export async function refreshDataSession(): Promise<void> {
  const current = session;
  if (!current || !transport) return;
  const previous = await current.db.catch(() => null);
  const next = await loadInto(current, transport, false);
  if (session !== current) return next.wipe();
  current.db = Promise.resolve(next);
  current.current = next;
  current.failed = false;
  previous?.wipe();
  current.engine.scheduleCacheSave();
  if (typeof window !== "undefined") window.dispatchEvent(new Event(DATA_RELOADED_EVENT));
}

/** The working copy of the signed-in user (waits for the initial load). */
export function getSessionDb(): Promise<MemoryDb> {
  if (!session) return Promise.reject(new AppError("UNAUTHENTICATED", "No signed-in user"));
  return session.db;
}

/** The sync engine of the signed-in user (null without a session). */
export function getSyncEngine(): SyncEngine | null {
  return session && !session.failed ? session.engine : null;
}

export function currentSessionInfo(): { userId: string; loadedAt: string | null; source: "cloud" | "cache" | null; plaintext: PlaintextInventory } | null {
  return session ? { userId: session.userId, loadedAt: session.loadedAt, source: session.source, plaintext: session.plaintext } : null;
}

/**
 * A page unload (reload, tab closed): the in-memory copy and the engine go; everything stored
 * (encrypted queue and cache) stays. Used by tests to simulate a reload; the browser does it
 * by itself.
 */
function announceSession(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SYNC_SESSION_EVENT));
}

export async function suspendDataSession(): Promise<void> {
  const current = session;
  session = null;
  if (!current) return;
  announceSession();
  if (peekKeyring()?.userId === current.userId) lockKeyring(); // memory is gone on a reload
  current.engine.stop();
  await current.engine.settled();
  void current.db.then((db) => db.wipe()).catch(() => undefined);
}

/**
 * Signing out (or another user signing in): the working copy is dropped and the encrypted
 * offline cache of this user deleted. Pending queued operations STAY (encrypted, bound to this
 * user): they are sent at this user's next login, never processed for anyone else.
 */
export async function closeDataSession(): Promise<void> {
  const current = session;
  session = null;
  if (!current) return;
  announceSession();
  current.current?.wipe(); // the in-memory copy goes at once
  if (peekKeyring()?.userId === current.userId) lockKeyring(); // and that user's unlocked keys (Step 18)
  current.engine.stop();
  void current.db.then((db) => db.wipe()).catch(() => undefined);
  await current.engine.settled();
  await deleteCache(current.userId).catch(() => undefined);
}

export { ENTITY_TABLES, isEntityName };
