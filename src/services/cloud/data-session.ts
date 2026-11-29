import type { UserProfile } from "@/domain/profile";
import type { EntityName, FinancialSettings } from "@/domain/schemas";
import { uuidv7 } from "@/domain/ids";
import { AppError } from "@/lib/errors/app-error";
import { toIsoWithOffset } from "@/lib/formatting/date";
import { ENTITY_TABLES, ENTITY_WRITE_ORDER, isEntityName } from "./row-mapping";
import { MemoryDb, type CommitChanges } from "@/services/storage/memory-db";

/**
 * The signed-in user's data session (Step 16, D-16-01/02).
 *
 *   Supabase (source of truth) ──load──▶ MemoryDb (working copy, this tab only, memory only)
 *   UI ─▶ repositories ─▶ MemoryDb transaction ─▶ onCommit ─▶ Supabase ─▶ applied in memory
 *
 * A write is visible in the app only after Supabase accepted it. Nothing financial is written
 * to IndexedDB, localStorage or any other persistent browser storage.
 */

/* ---------------------------------------------------------------------------------------- */
/* Transport (Server Actions in the app; an in-memory fake in tests)                         */
/* ---------------------------------------------------------------------------------------- */

export type DataErrorCode = "invalid-input" | "conflict" | "rejected" | "reference" | "forbidden" | "session-missing" | "network" | "not-installed" | "invalid-data" | "unknown";
export type TransportResult<T = object> = ({ ok: true } & T) | { ok: false; code: DataErrorCode; details?: string[] };

export interface CloudChange {
  entity: EntityName;
  kind: "insert" | "insert_if_absent" | "update" | "delete";
  record: Record<string, unknown>;
  baseRev: number | null;
}
export interface SnapshotPayload {
  records: Record<EntityName, Record<string, unknown>[]>;
  settings: FinancialSettings;
  profile: UserProfile;
  loadedAt: string;
}
export interface PreferencesPayload {
  settings?: FinancialSettings;
  display?: Pick<UserProfile, "secondaryCurrency" | "language" | "dateFormat">;
  profile?: Pick<UserProfile, "fullName" | "phone" | "country" | "region">;
}
export interface DataTransport {
  load(): Promise<TransportResult<{ snapshot: SnapshotPayload }>>;
  apply(changes: CloudChange[]): Promise<TransportResult<{ applied: number; skipped: number }>>;
  savePreferences(input: PreferencesPayload): Promise<TransportResult>;
  fetchRecords(entity: EntityName, ids: string[]): Promise<TransportResult<{ records: Record<string, unknown>[] }>>;
}

export const SESSION_EXPIRED_EVENT = "aureon:session-expired";
export const DATA_RELOADED_EVENT = "aureon:data-reloaded";
export const MAX_CHANGES_PER_CALL = 1000;

/** Safe, user-facing error for a failed cloud call. */
export function cloudFailure(result: { code: DataErrorCode; details?: string[] }): AppError {
  switch (result.code) {
    case "network":
      return new AppError("NETWORK_UNAVAILABLE", "The server could not be reached");
    case "session-missing":
      if (typeof window !== "undefined") window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
      return new AppError("UNAUTHENTICATED", "The session ended");
    case "conflict":
      return new AppError("CONFLICT", "The record changed on the server meanwhile");
    case "reference":
      return new AppError("REFERENCE_CONSTRAINT", "A referenced record does not exist on the server", { details: result.details });
    case "rejected":
    case "invalid-input":
    case "invalid-data":
      return new AppError("VALIDATION_FAILED", "The server rejected the data", { details: result.details });
    case "forbidden":
      return new AppError("PROTECTED_OPERATION", "Not allowed for this account");
    case "not-installed":
      return new AppError("CLOUD_NOT_READY", "The database is not ready (SQL scripts missing)");
    default:
      return new AppError("UNKNOWN", "Unexpected server error");
  }
}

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

/** Sends a plan; throws an AppError if the server refuses (nothing is applied in memory then). */
export async function sendPlan(transport: DataTransport, plan: CommitPlan): Promise<void> {
  for (let i = 0; i < plan.changes.length; i += MAX_CHANGES_PER_CALL) {
    const result = await transport.apply(plan.changes.slice(i, i + MAX_CHANGES_PER_CALL)).catch(() => ({ ok: false as const, code: "network" as const }));
    if (!result.ok) throw cloudFailure(result);
  }
  if (plan.preferences) {
    const result = await transport.savePreferences(plan.preferences).catch(() => ({ ok: false as const, code: "network" as const }));
    if (!result.ok) throw cloudFailure(result);
  }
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

export function buildSessionDb(userId: string, snapshot: SnapshotPayload, transport: DataTransport): MemoryDb {
  const db = new MemoryDb(`aureon-session:${userId}`);
  for (const entity of ENTITY_WRITE_ORDER) db.seed(entity, snapshot.records[entity] ?? []);
  db.seed("settings", [{ key: "financial", settings: snapshot.settings }]);
  db.seed("profiles", [snapshot.profile as unknown as Record<string, unknown>]);
  db.seed("device", [{ key: "device", deviceId: deviceId(), createdAt: toIsoWithOffset(new Date()) }]);
  db.onCommit = async (changes) => {
    const plan = planCommit(changes);
    try {
      await sendPlan(transport, plan);
    } catch (error) {
      // A conflict means this copy is stale: reload it from the server for the next attempt.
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
  loadedAt: string | null;
  failed: boolean;
}
let transport: DataTransport | null = null;
let session: SessionState | null = null;

export function configureDataTransport(t: DataTransport | null): void {
  transport = t;
}
export function getDataTransport(): DataTransport | null {
  return transport;
}

async function loadInto(userId: string, t: DataTransport): Promise<MemoryDb> {
  const result = await t.load().catch(() => ({ ok: false as const, code: "network" as const }));
  if (!result.ok) throw cloudFailure(result);
  const db = buildSessionDb(userId, result.snapshot, t);
  if (session?.userId === userId) session.loadedAt = result.snapshot.loadedAt;
  return db;
}

/**
 * Starts the data session of `userId`: loads everything from Supabase. A failed load stays the
 * session's state (queries show the error) until the next call, which retries.
 */
export function openDataSession(userId: string): Promise<MemoryDb> {
  if (!transport) return Promise.reject(new AppError("CLOUD_NOT_READY", "No data transport configured"));
  if (session && session.userId !== userId) closeDataSession();
  if (session?.userId === userId && !session.failed) return session.db;
  const t = transport;
  const state: SessionState = { userId, db: Promise.resolve(null as never), loadedAt: null, failed: false };
  session = state;
  state.db = loadInto(userId, t).catch((error: unknown) => {
    state.failed = true;
    throw error;
  });
  state.db.catch(() => undefined); // observed by getSessionDb callers
  return state.db;
}

/** Reloads the working copy from the server (another tab or device changed something). */
export async function refreshDataSession(): Promise<void> {
  const current = session;
  if (!current || !transport) return;
  const previous = await current.db.catch(() => null);
  const next = await loadInto(current.userId, transport);
  if (session !== current) return next.wipe();
  current.db = Promise.resolve(next);
  previous?.wipe();
  if (typeof window !== "undefined") window.dispatchEvent(new Event(DATA_RELOADED_EVENT));
}

/** The working copy of the signed-in user (waits for the initial load). */
export function getSessionDb(): Promise<MemoryDb> {
  if (!session) return Promise.reject(new AppError("UNAUTHENTICATED", "No signed-in user"));
  return session.db;
}

export function currentSessionInfo(): { userId: string; loadedAt: string | null } | null {
  return session ? { userId: session.userId, loadedAt: session.loadedAt } : null;
}

/** Signing out: drop the working copy (memory only — there is no persistent cache to clear). */
export function closeDataSession(): void {
  const current = session;
  session = null;
  void current?.db.then((db) => db.wipe()).catch(() => undefined);
}

export { ENTITY_TABLES, isEntityName };
