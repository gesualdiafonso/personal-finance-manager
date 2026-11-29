import { ENTITY_SCHEMAS, type EntityName, type FinancialSettings } from "@/domain/schemas";
import type { UserProfile } from "@/domain/profile";
import { getKeyring } from "@/services/crypto/keyring";
import { AppError } from "@/lib/errors/app-error";
import { toIsoWithOffset } from "@/lib/formatting/date";
import { cloudFailure, MAX_CHANGES_PER_CALL, type CloudChange, type DataTransport } from "@/services/cloud/data-session";
import { ENTITY_WRITE_ORDER, sameRecord } from "@/services/cloud/row-mapping";
import { DUMMY_VERIFIER, verifyPassword } from "@/services/auth/password";
import { checkLocalIntegrity, ENTITY_STORES, LOCAL_DB_NAME, localDbNameFor, type CredentialRecord, type LocalDb } from "@/services/storage/local-store";

/**
 * Migration of the data that the previous architecture kept in IndexedDB (Step 16, D-16-04).
 *
 * Which local databases belong to the signed-in identity (never anyone else's):
 *   - `pfm-local~<userId>` and `pfm-local` with an owner record = this user (Step 14 link);
 *   - `pfm-local` WITHOUT owner but with data or a local account: only after proof — the local
 *     account's password (checked on the device, PBKDF2) or, for data without account, the
 *     user's explicit confirmation. `pfm-local` owned by another identity is never touched.
 *
 * Steps (each one only after the previous succeeded):
 *   1. read every record and check it (schemas + the same integrity rules as before);
 *   2. record the status ("uploading") in the legacy database;
 *   3. send in batches with `insert_if_absent` — repeating never duplicates;
 *   4. read every record back from Supabase and compare (instant-level equality; a newer
 *      revision on the server counts as present: the server is the source of truth);
 *   5. send settings and profile preferences;
 *   6. record the status ("verified", with counts) — in localStorage, which survives step 7;
 *   7. ONLY THEN delete the legacy database (records, outbox, credential, sessions).
 * Any failure stops before step 7: the local data stay intact and the migration can be retried.
 */

export type OpenLegacyDb = (name: string) => Promise<LocalDb>;
export const MIGRATION_BATCH = 250;
export const MIGRATION_STATUS_PREFIX = "aureon.migration.";
export const MIGRATION_SKIP_PREFIX = "aureon.legacy-skip.";

export interface LegacySource {
  dbName: string;
  /** "owned": linked to this identity (Step 14); "claimable": unowned, needs proof. */
  access: "owned" | "claimable";
  localUsername: string | null;
  recordCount: number;
  counts: Partial<Record<EntityName, number>>;
  /** A previous upload started and did not finish (nothing was deleted). */
  interrupted: boolean;
  /** Technical stores that are NOT migrated (pending-export queue, publications, v1 copies). */
  notMigrated: number;
}

export interface MigrationStatus {
  userId: string;
  completedAt: string;
  counts: Partial<Record<EntityName, number>>;
  sources: string[];
}

interface UploadRecord {
  key: "cloud-upload";
  userId: string;
  stage: "uploading" | "verified";
  startedAt: string;
  counts: Partial<Record<EntityName, number>>;
}

async function listDatabaseNames(): Promise<Set<string> | null> {
  const factory = globalThis.indexedDB as IDBFactory & { databases?: () => Promise<{ name?: string }[]> };
  if (!factory?.databases) return null;
  try {
    return new Set((await factory.databases()).map((d) => d.name ?? ""));
  } catch {
    return null;
  }
}

async function withDb<T>(open: OpenLegacyDb, name: string, fn: (db: LocalDb) => Promise<T>): Promise<T> {
  const db = await open(name);
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

async function readOwnerId(db: LocalDb): Promise<string | null> {
  const r = await db.get("device", "owner");
  return r && r.key === "owner" ? r.userId : null;
}

async function migratableAccount(db: LocalDb): Promise<UserProfile | null> {
  for (const profile of await db.getAll("profiles")) {
    const credential = await db.get("credentials", profile.id);
    if (credential) return profile; // a migrated (disabled, Step 14) credential still identifies the owner
  }
  return null;
}

async function summarize(db: LocalDb, dbName: string, access: LegacySource["access"], userId: string): Promise<LegacySource | null> {
  const counts: Partial<Record<EntityName, number>> = {};
  let recordCount = 0;
  for (const s of ENTITY_STORES) {
    const n = await db.count(s);
    if (n) counts[s] = n;
    recordCount += n;
  }
  const account = await migratableAccount(db);
  const settings = await db.count("settings");
  if (recordCount === 0 && !account && settings === 0) return null;
  const upload = await db.get("device", "cloud-upload");
  const notMigrated = (await db.count("outbox")) + (await db.count("publications")) + (await db.count("legacy_v1"));
  return {
    dbName,
    access,
    localUsername: account?.username ?? null,
    recordCount,
    counts,
    interrupted: Boolean(upload && (upload as unknown as UploadRecord).userId === userId),
    notMigrated,
  };
}

/** Legacy local databases of this identity (and an unowned one it may claim). */
export async function detectLegacy(userId: string, open: OpenLegacyDb): Promise<LegacySource[]> {
  const names = await listDatabaseNames();
  const exists = (n: string) => names === null || names.has(n);
  const sources: LegacySource[] = [];
  const own = localDbNameFor(userId);
  if (exists(own)) {
    const s = await withDb(open, own, async (db) => ((await readOwnerId(db)) === userId ? summarize(db, own, "owned", userId) : null));
    if (s) sources.push(s);
    else if (names === null) await deleteIfEmpty(own, open);
  }
  if (exists(LOCAL_DB_NAME)) {
    const s = await withDb(open, LOCAL_DB_NAME, async (db) => {
      const owner = await readOwnerId(db);
      if (owner === userId) return summarize(db, LOCAL_DB_NAME, "owned", userId);
      if (owner) return null; // another identity's data: never read further, never migrated
      try {
        if (window.localStorage.getItem(MIGRATION_SKIP_PREFIX + userId) === LOCAL_DB_NAME) return null;
      } catch {
        // storage blocked: ask again
      }
      return summarize(db, LOCAL_DB_NAME, "claimable", userId);
    });
    if (s) sources.push(s);
  }
  return sources;
}

async function deleteIfEmpty(name: string, open: OpenLegacyDb): Promise<void> {
  const empty = await withDb(open, name, async (db) => {
    for (const s of [...ENTITY_STORES, "settings", "profiles", "outbox"] as const) if ((await db.count(s)) > 0) return false;
    return true;
  });
  if (empty) await deleteDatabase(name);
}

/** "These data are not mine": remember it for this identity; nothing is read or changed. */
export function skipClaimableSource(userId: string): void {
  try {
    window.localStorage.setItem(MIGRATION_SKIP_PREFIX + userId, LOCAL_DB_NAME);
  } catch {
    // ignore
  }
}

/**
 * Proof of ownership of an unowned database: the local account's password, checked against its
 * PBKDF2 verifier ON THE DEVICE. The verifier is never sent anywhere and never reused.
 */
export async function verifyLegacyOwnership(db: LocalDb, input: { username: string; password: string }): Promise<void> {
  const username = input.username.trim().toLowerCase();
  const profile = (await db.getAll("profiles")).find((p) => p.username === username) ?? null;
  const credential: CredentialRecord | undefined = profile ? await db.get("credentials", profile.id) : undefined;
  const valid = await verifyPassword(input.password, credential?.verifier ?? DUMMY_VERIFIER);
  if (!profile || !credential || !valid) throw new AppError("AUTH_FAILED", "Invalid local credentials");
}

export function readMigrationStatus(userId: string): MigrationStatus | null {
  try {
    const raw = window.localStorage.getItem(MIGRATION_STATUS_PREFIX + userId);
    return raw ? (JSON.parse(raw) as MigrationStatus) : null;
  } catch {
    return null;
  }
}

function writeMigrationStatus(status: MigrationStatus): void {
  try {
    window.localStorage.setItem(MIGRATION_STATUS_PREFIX + status.userId, JSON.stringify(status));
  } catch {
    // the deletion below still requires the verification, not this note
  }
}

async function deleteDatabase(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("deleteDatabase failed"));
    request.onblocked = () => resolve(); // completes when the last connection closes
  });
}

export interface MigrationProgress {
  stage: "validating" | "uploading" | "verifying" | "settings" | "cleaning" | "done";
  done: number;
  total: number;
}

export interface MigrationHooks {
  onProgress?: (p: MigrationProgress) => void;
  /** Tests: simulate an interruption after the upload and before the verification. */
  afterUpload?: () => Promise<void>;
}

/** Migrates one legacy database of `userId` to Supabase; deletes it only after verification. */
export async function migrateLegacySource(
  source: Pick<LegacySource, "dbName">,
  userId: string,
  transport: DataTransport,
  open: OpenLegacyDb,
  hooks: MigrationHooks = {},
): Promise<MigrationStatus> {
  const progress = (stage: MigrationProgress["stage"], done = 0, total = 0) => hooks.onProgress?.({ stage, done, total });

  const { records, settings, profile } = await withDb(open, source.dbName, async (db) => {
    const owner = await readOwnerId(db);
    if (owner && owner !== userId) throw new AppError("IDENTITY_MISMATCH", "This local database belongs to another identity");
    progress("validating");
    // 1. Read and check. Nothing invalid is ever sent.
    const read = {} as Record<EntityName, Record<string, unknown>[]>;
    for (const entity of ENTITY_WRITE_ORDER) {
      const all = (await db.getAll(entity)) as Record<string, unknown>[];
      for (const r of all) {
        const parsed = ENTITY_SCHEMAS[entity].safeParse(r);
        if (!parsed.success) throw new AppError("MIGRATION_BLOCKED", `A local ${entity} record is invalid`, { details: [`${entity}: ${String(r.id)}`] });
      }
      read[entity] = entity === "categories" ? [...all].sort((a, b) => Number(a.parentId != null) - Number(b.parentId != null)) : all;
    }
    const integrity = await checkLocalIntegrity(db);
    if (!integrity.ok) {
      const blocking = integrity.problems.filter((p) => !p.startsWith("outbox:"));
      if (blocking.length > 0) throw new AppError("MIGRATION_BLOCKED", "Local data failed the integrity check", { details: blocking.slice(0, 5) });
    }
    const counts: Partial<Record<EntityName, number>> = {};
    for (const e of ENTITY_WRITE_ORDER) if (read[e].length) counts[e] = read[e].length;
    // 2. Status: started (an interruption from here on is resumable and deletes nothing).
    await db.put("device", { key: "cloud-upload", userId, stage: "uploading", startedAt: toIsoWithOffset(new Date()), counts } as never);
    const s = (await db.get("settings", "financial"))?.settings ?? null;
    const account = await migratableAccount(db);
    return { records: read, settings: s as FinancialSettings | null, profile: account };
  });

  // 3. Upload, idempotent. Step 18: sensitive fields are encrypted in the browser first.
  const keyring = getKeyring(userId);
  const changes: CloudChange[] = [];
  for (const entity of ENTITY_WRITE_ORDER) {
    for (const record of records[entity]) changes.push({ entity, kind: "insert_if_absent", record: await keyring.sealRecord(entity, record), baseRev: null });
  }
  for (let i = 0; i < changes.length; i += MIGRATION_BATCH) {
    progress("uploading", i, changes.length);
    const result = await transport.apply(changes.slice(i, i + Math.min(MIGRATION_BATCH, MAX_CHANGES_PER_CALL))).catch(() => ({ ok: false as const, code: "network" as const }));
    if (!result.ok) throw cloudFailure(result);
  }
  await hooks.afterUpload?.();

  // 4. Verify every record on the server.
  let verified = 0;
  for (const entity of ENTITY_WRITE_ORDER) {
    const local = records[entity];
    for (let i = 0; i < local.length; i += MIGRATION_BATCH) {
      progress("verifying", verified, changes.length);
      const chunk = local.slice(i, i + MIGRATION_BATCH);
      const result = await transport.fetchRecords(entity, chunk.map((r) => String(r.id))).catch(() => ({ ok: false as const, code: "network" as const }));
      if (!result.ok) throw cloudFailure(result);
      // Step 18: what the server holds is encrypted; it must decrypt to the local record.
      const opened = await Promise.all(result.records.map((r) => keyring.openRecord(entity, r)));
      const byId = new Map(opened.map((r) => [String(r.id), r]));
      for (const record of chunk) {
        const remote = byId.get(String(record.id));
        if (!remote) {
          throw new AppError("MIGRATION_BLOCKED", "A record could not be stored in your account (its id is already used elsewhere)", { details: [`${entity}: ${String(record.id)}`] });
        }
        const newerOnServer = Number(remote.rev) > Number(record.rev);
        if (!newerOnServer && !sameRecord(entity, record, remote)) {
          throw new AppError("MIGRATION_BLOCKED", "A record on the server differs from the local one", { details: [`${entity}: ${String(record.id)}`] });
        }
        verified++;
      }
    }
  }

  // 5. Settings and profile preferences.
  progress("settings");
  if (settings || profile) {
    const result = await transport
      .savePreferences({
        ...(settings ? { settings } : {}),
        ...(profile
          ? {
              display: { secondaryCurrency: profile.secondaryCurrency, language: profile.language, dateFormat: profile.dateFormat },
              ...(profile.fullName || profile.phone || profile.country || profile.region
                ? { profile: await keyring.sealProfileFields(userId, { fullName: profile.fullName, phone: profile.phone, country: profile.country, region: profile.region }) }
                : {}),
            }
          : {}),
      })
      .catch(() => ({ ok: false as const, code: "network" as const }));
    if (!result.ok) throw cloudFailure(result);
  }

  // 6. Status, then 7. cleanup.
  const counts: Partial<Record<EntityName, number>> = {};
  for (const e of ENTITY_WRITE_ORDER) if (records[e].length) counts[e] = records[e].length;
  const status: MigrationStatus = { userId, completedAt: toIsoWithOffset(new Date()), counts, sources: [source.dbName] };
  const previous = readMigrationStatus(userId);
  writeMigrationStatus(previous ? { ...status, sources: [...new Set([...previous.sources, source.dbName])] } : status);
  progress("cleaning");
  await deleteDatabase(source.dbName);
  progress("done", changes.length, changes.length);
  return status;
}
