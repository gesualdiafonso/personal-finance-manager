import type { UserProfile } from "@/domain/profile";
import type { EntityName, FinancialSettings } from "@/domain/schemas";
import { AppError } from "@/lib/errors/app-error";
import type { KeyMaterial, RootEnvelope, WrappedDataKey } from "@/services/crypto/keys";

/**
 * The data transport (Steps 16–17): Server Actions in the app, an in-memory fake in tests.
 * Every call runs on the server with the user's session (HttpOnly cookies); no user id is
 * ever sent from the browser.
 */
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

/** Step 17: one operation of the synchronization queue (idempotency key = operationId). */
export interface SyncOperation {
  operationId: string;
  entity: EntityName;
  kind: "insert" | "update" | "delete";
  record: Record<string, unknown>;
  baseRev: number | null;
  createdAt: string;
}
export interface PushPayload {
  applied: number;
  skipped: number;
  /** Operations the server had already applied (a retry after a lost response). */
  duplicates: number;
  /** Creations of records this user deleted (not resurrected). */
  tombstoned: number;
  serverTime: string;
}
export interface PullPayload {
  records: Record<EntityName, Record<string, unknown>[]>;
  deleted: { entity: EntityName; id: string }[];
  settings: FinancialSettings;
  profile: UserProfile;
  cursor: string;
  hasMore: boolean;
}

export interface DataTransport {
  load(): Promise<TransportResult<{ snapshot: SnapshotPayload }>>;
  /** Step 16 write path, kept for the legacy migration (insert_if_absent). */
  apply(changes: CloudChange[]): Promise<TransportResult<{ applied: number; skipped: number }>>;
  savePreferences(input: PreferencesPayload): Promise<TransportResult>;
  fetchRecords(entity: EntityName, ids: string[]): Promise<TransportResult<{ records: Record<string, unknown>[] }>>;
  /** Step 17: an atomic group of queued operations (aureon_sync_push). */
  push(deviceId: string, operations: SyncOperation[]): Promise<TransportResult<PushPayload>>;
  /** Step 17: what changed since `since` (aureon_sync_pull). */
  pull(since: string): Promise<TransportResult<PullPayload>>;
  /** Step 18: wrapped key material only (SQL 12). */
  getKeyMaterial(): Promise<TransportResult<{ material: KeyMaterial | null; purgePending: boolean }>>;
  keysSetup(input: { envelopes: RootEnvelope[]; dataKey: WrappedDataKey }): Promise<TransportResult>;
  keysReplaceEnvelope(envelope: RootEnvelope): Promise<TransportResult>;
  keysAddDataKey(expectedActive: number, dataKey: WrappedDataKey): Promise<TransportResult>;
  keysRotateRoot(expectedRoot: number, envelopes: RootEnvelope[], dataKeys: WrappedDataKey[]): Promise<TransportResult>;
  keysPurge(rootVersion: number): Promise<TransportResult>;
  scrubSignupName(): Promise<TransportResult>;
}

export const SESSION_EXPIRED_EVENT = "aureon:session-expired";
export const DATA_RELOADED_EVENT = "aureon:data-reloaded";
/** Step 17: a data session (and its sync engine) started or ended. */
export const SYNC_SESSION_EVENT = "aureon:sync-session";
export const MAX_CHANGES_PER_CALL = 1000;

/** Calls the transport; a thrown error (fetch failed, server down) is a network failure. */
export async function call<T extends object>(work: () => Promise<TransportResult<T>>): Promise<TransportResult<T>> {
  try {
    return await work();
  } catch {
    return { ok: false, code: "network" };
  }
}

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

/** How the sync engine treats a failure. */
export type FailureClass = "transient" | "auth" | "conflict" | "not-ready" | "permanent";
export function classifyFailure(code: DataErrorCode): FailureClass {
  switch (code) {
    case "network":
    case "unknown":
      return "transient";
    case "session-missing":
      return "auth";
    case "conflict":
      return "conflict";
    case "not-installed":
      return "not-ready";
    default:
      return "permanent";
  }
}
