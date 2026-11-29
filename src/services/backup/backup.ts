import { z } from "zod";
import { uuidv7 } from "@/domain/ids";
import { ENTITY_NAMES, ENTITY_SCHEMAS, SCHEMA_VERSION, financialSettingsSchema, isoDateTime, semver, uuid, type EntityName, type FinancialSettings } from "@/domain/schemas";
import { APP_CONFIG, DATA_COMPATIBILITY } from "@/lib/config/app";
import { isAppError } from "@/lib/errors/app-error";
import { toIsoWithOffset } from "@/lib/formatting/date";
import { canonicalJson, sha256Hex } from "@/services/crypto/bundle";
import { isSealed, plaintextFields, SENSITIVE_FIELDS } from "@/services/crypto/field-envelope";
import { getKeyring } from "@/services/crypto/keyring";
import { call, currentSessionInfo, getDataTransport, getSessionDb, getSyncEngine, refreshDataSession } from "@/services/cloud/data-session";
import { ENTITY_WRITE_ORDER } from "@/services/cloud/row-mapping";
import { REFERRERS } from "@/services/repositories/repositories";
import packageJson from "../../../package.json";

/**
 * Step 19 — application-level JSON backup and restore.
 *
 * A backup is the signed-in user's whole data set (every entity, soft-deleted rows included,
 * the financial settings and the profile preferences) taken from the working copy, with every
 * sensitive field sealed by the user's OWN Step 18 keys (the same envelopes Supabase holds).
 * No key, passphrase, recovery code, token or password is ever written into it: only the key
 * versions needed to open it.
 *
 * Integrity, two layers: SHA-256 of the canonical JSON (detects corruption and truncation even
 * without keys) and that hash sealed with the user's data key (AES-256-GCM, AAD bound to the
 * user and the backup id): an edited file whose hash was recomputed still fails, because
 * forging the seal needs the keys.
 *
 * Restore never overwrites silently: records are matched by their stable id — absent → imported,
 * identical → skipped, different → conflict (kept as it is unless the user explicitly chooses
 * the backup's version). Writes go through the normal path (MemoryDb transaction → onCommit →
 * SyncEngine → Supabase or the encrypted queue), in batches; every batch is atomic on the
 * server, and a repeated run skips what is already there (idempotent). Nothing is deleted.
 */
export const BACKUP_FORMAT = "aureon.backup";
export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_MAX_BYTES = 50 * 1024 * 1024;
export const RESTORE_BATCH = 100;
export const APP_VERSION: string = packageJson.version;

export type BackupProblem =
  | "too-large"
  | "invalid-json"
  | "not-a-backup"
  | "unsupported-version"
  | "incomplete"
  | "corrupted"
  | "wrong-owner"
  | "keys-locked"
  | "cannot-decrypt"
  | "tampered"
  | "invalid-records";

export class BackupError extends Error {
  constructor(
    readonly problem: BackupProblem | RestoreProblem,
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "BackupError";
  }
}

/* ---------------------------------------------------------------------------------------- */
/* Format                                                                                    */
/* ---------------------------------------------------------------------------------------- */

const envelopeVersions = z.array(z.number().int().min(1)).min(1);
const sealedProfileSchema = z.strictObject({
  fullName: z.string().max(8100),
  phone: z.string().max(8100),
  country: z.string().max(8),
  region: z.string().max(8100),
  secondaryCurrency: z.string().nullable(),
  language: z.string().max(8),
  dateFormat: z.string().max(16),
});
const recordsSchema = z.strictObject(Object.fromEntries(ENTITY_NAMES.map((e) => [e, z.array(z.record(z.string(), z.unknown()))])) as Record<EntityName, z.ZodArray<z.ZodRecord<z.ZodString, z.ZodUnknown>>>);

export const backupFileSchema = z.strictObject({
  format: z.literal(BACKUP_FORMAT),
  formatVersion: z.literal(BACKUP_FORMAT_VERSION),
  backupId: uuid,
  createdAt: isoDateTime,
  app: z.strictObject({ name: z.literal(APP_CONFIG.name), version: semver }),
  schemaVersion: semver,
  owner: z.strictObject({ userId: uuid }),
  encryption: z.strictObject({
    scheme: z.literal("aureon-field-envelope"),
    envelopeVersion: z.literal(1),
    algorithm: z.literal("A256GCM"),
    rootVersion: z.number().int().min(1),
    keyVersions: envelopeVersions,
    note: z.string().max(300),
  }),
  pendingChanges: z.number().int().min(0),
  counts: z.record(z.string(), z.number().int().min(0)),
  data: z.strictObject({
    records: recordsSchema,
    settings: financialSettingsSchema.nullable(),
    profile: sealedProfileSchema.nullable(),
  }),
  integrity: z.strictObject({
    algorithm: z.literal("SHA-256"),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    seal: z.string().max(8100),
  }),
});
export type BackupFile = z.infer<typeof backupFileSchema>;
type Rec = Record<string, unknown>;

const PROFILE_FIELDS = ["fullName", "phone", "country", "region", "secondaryCurrency", "language", "dateFormat"] as const;

async function hashBody(body: Omit<BackupFile, "integrity">): Promise<string> {
  return sha256Hex(new TextEncoder().encode(canonicalJson(body)));
}

function requireSession(userId: string) {
  const info = currentSessionInfo();
  if (!info || info.userId !== userId) throw new BackupError("wrong-owner", "No data session for this user");
}

/* ---------------------------------------------------------------------------------------- */
/* Create                                                                                    */
/* ---------------------------------------------------------------------------------------- */

/** Builds the backup of the signed-in user (nothing is written anywhere). */
export async function createBackup(userId: string, now: Date = new Date()): Promise<BackupFile> {
  requireSession(userId);
  const keyring = lockedOr(() => getKeyring(userId));
  const db = await getSessionDb();
  const records = {} as BackupFile["data"]["records"];
  const counts: Record<string, number> = {};
  for (const entity of ENTITY_NAMES) {
    const rows = ((await db.getAll(entity)) as Rec[]).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    records[entity] = await Promise.all(rows.map((r) => keyring.sealRecord(entity, r)));
    counts[entity] = rows.length;
  }
  const settingsRow = (await db.get("settings", "financial")) as { settings?: FinancialSettings } | undefined;
  const profileRow = (await db.get("profiles", userId)) as Rec | undefined;
  const profile = profileRow ? await keyring.sealProfileFields(userId, Object.fromEntries(PROFILE_FIELDS.map((f) => [f, profileRow[f] ?? null]))) : null;
  const body: Omit<BackupFile, "integrity"> = {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    backupId: uuidv7(),
    createdAt: toIsoWithOffset(now),
    app: { name: APP_CONFIG.name, version: APP_VERSION },
    schemaVersion: SCHEMA_VERSION,
    owner: { userId },
    encryption: {
      scheme: "aureon-field-envelope",
      envelopeVersion: 1,
      algorithm: "A256GCM",
      rootVersion: keyring.rootVersion,
      keyVersions: keyring.keyVersions,
      note: "Los textos sensibles están cifrados con las claves de la cuenta (AES-256-GCM). El archivo no contiene ninguna clave.",
    },
    pendingChanges: getSyncEngine()?.getStatus().pending ?? 0,
    counts,
    data: { records, settings: settingsRow?.settings ?? null, profile: profile as BackupFile["data"]["profile"] },
  };
  const sha256 = await hashBody(body);
  const seal = await keyring.sealField("backups", body.backupId, "sha256", sha256);
  return { ...body, integrity: { algorithm: "SHA-256", sha256, seal } };
}

export function backupFileName(backup: Pick<BackupFile, "createdAt">): string {
  return `aureon-respaldo-${backup.createdAt.slice(0, 10)}.json`;
}

function lockedOr<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (isAppError(error) && error.code === "KEYS_LOCKED") throw new BackupError("keys-locked", "Keys are locked");
    throw error;
  }
}

/* ---------------------------------------------------------------------------------------- */
/* Inspect (validate + verify + decrypt; no writes)                                           */
/* ---------------------------------------------------------------------------------------- */

export interface OpenedBackup {
  meta: Omit<BackupFile, "data" | "integrity">;
  records: Record<EntityName, Rec[]>;
  settings: FinancialSettings | null;
  profile: Rec | null;
  total: number;
}

/**
 * Steps 2–5 of the restore: structure, version, integrity (hash and keyed seal), ownership,
 * decryption and record validation. Throws a BackupError naming the first problem; never
 * returns partially decrypted data.
 */
export async function inspectBackup(text: string, userId: string): Promise<OpenedBackup> {
  if (new TextEncoder().encode(text).length > BACKUP_MAX_BYTES) throw new BackupError("too-large", "Backup too large");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new BackupError("invalid-json", "Not valid JSON");
  }
  const head = z.object({ format: z.string(), formatVersion: z.number(), schemaVersion: z.string().optional() }).safeParse(raw);
  if (!head.success || head.data.format !== BACKUP_FORMAT) throw new BackupError("not-a-backup", "Not an AUREON backup");
  if (head.data.formatVersion !== BACKUP_FORMAT_VERSION) throw new BackupError("unsupported-version", `Backup format ${head.data.formatVersion} is not supported`);
  if (head.data.schemaVersion && !versionReadable(head.data.schemaVersion)) throw new BackupError("unsupported-version", `Schema ${head.data.schemaVersion} is not supported`);

  const parsed = backupFileSchema.safeParse(raw);
  if (!parsed.success) throw new BackupError("incomplete", "Backup structure is incomplete", parsed.error.issues.slice(0, 5).map((i) => i.path.join(".")));
  const file = parsed.data;
  for (const entity of ENTITY_NAMES) {
    if ((file.counts[entity] ?? -1) !== file.data.records[entity].length) throw new BackupError("incomplete", `Record count of ${entity} does not match (truncated?)`, [entity]);
  }
  const { integrity, ...body } = file;
  if ((await hashBody(body)) !== integrity.sha256) throw new BackupError("corrupted", "SHA-256 does not match the content");
  if (file.owner.userId !== userId) throw new BackupError("wrong-owner", "Backup belongs to another account");

  const keyring = lockedOr(() => getKeyring(userId));
  const missing = file.encryption.keyVersions.filter((v) => !keyring.keyVersions.includes(v));
  if (missing.length > 0) throw new BackupError("cannot-decrypt", "Key versions not available in this account", missing.map((v) => `k${v}`));
  // The seal opens only with this account's keys. Opened but different: the content was
  // edited and its hash recomputed (tampering). Not opening: other keys, or a forged seal —
  // cryptographically the same thing, so it is reported as "cannot decrypt / verify".
  let sealed: string;
  try {
    sealed = await keyring.openField("backups", file.backupId, "sha256", integrity.seal);
  } catch {
    throw new BackupError("cannot-decrypt", "Integrity seal does not open with this account's keys");
  }
  if (sealed !== integrity.sha256) throw new BackupError("tampered", "Integrity seal does not match the content");

  const records = {} as Record<EntityName, Rec[]>;
  const invalid: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const entity of ENTITY_NAMES) {
    records[entity] = [];
    for (const row of file.data.records[entity]) {
      const key = `${entity}:${String(row.id)}`;
      if (seen.has(key)) throw new BackupError("corrupted", "Duplicated id inside the backup", [key]);
      seen.add(key);
      if (plaintextFields(entity, row).length > 0) throw new BackupError("corrupted", "Sensitive text in clear inside the backup", [key]);
      const opened = await openOr(() => keyring.openRecord(entity, row));
      if (!ENTITY_SCHEMAS[entity].safeParse(opened).success) invalid.push(key);
      records[entity].push(opened);
      total++;
    }
  }
  if (invalid.length > 0) throw new BackupError("invalid-records", `${invalid.length} record(s) are not valid`, invalid.slice(0, 10));
  const profile = file.data.profile ? await openOr(() => keyring.openProfileFields(userId, file.data.profile as Rec)) : null;
  const { data: _data, ...meta } = body;
  void _data;
  return { meta, records, settings: file.data.settings, profile, total };
}

async function openOr<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isAppError(error) && (error.code === "DECRYPTION_FAILED" || error.code === "KEYS_LOCKED")) {
      throw new BackupError(error.code === "KEYS_LOCKED" ? "keys-locked" : "cannot-decrypt", "A field does not decrypt with this account's keys");
    }
    throw new BackupError("corrupted", "Malformed encrypted field");
  }
}

/** Same major, and not newer than this build (newer minors may carry unknown fields). */
function versionReadable(version: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [major, minor, patch] = version.split(".").map(Number) as [number, number, number];
  const [, cMinor, cPatch] = DATA_COMPATIBILITY.current.split(".").map(Number) as [number, number, number];
  if (major !== DATA_COMPATIBILITY.supportedMajor) return false;
  return minor < cMinor || (minor === cMinor && patch <= cPatch);
}

/* ---------------------------------------------------------------------------------------- */
/* Plan (preview, duplicates, conflicts, relationships)                                      */
/* ---------------------------------------------------------------------------------------- */

export interface ConflictItem {
  entity: EntityName;
  id: string;
  label: string;
  currentRev: number;
  backupRev: number;
  currentUpdatedAt: string;
  backupUpdatedAt: string;
  /** Which copy was modified last (informative; never decides on its own). */
  newer: "current" | "backup";
}
export interface BlockedItem {
  entity: EntityName;
  id: string;
  label: string;
  reason: "missing-reference" | "unique-contribution";
}
export interface EntityPlan {
  insert: Rec[];
  identical: number;
  conflicts: ConflictItem[];
  blocked: BlockedItem[];
}
export interface RestorePlan {
  backupId: string;
  createdAt: string;
  userId: string;
  entities: Record<EntityName, EntityPlan>;
  totals: { inBackup: number; insert: number; identical: number; conflicts: number; blocked: number };
  /** Settings and profile preferences are never changed by a restore (reported only). */
  preferencesDiffer: boolean;
  /** The backup's records, by entity and id (to write the chosen conflicts). */
  source: Record<EntityName, Map<string, Rec>>;
}

const sameRecord = (a: Rec, b: Rec) => canonicalJson(a) === canonicalJson(b);
const labelOf = (r: Rec) => String(r.name ?? r.description ?? r.id).slice(0, 80);

/** Foreign keys of each entity, derived from the single reference map (D2-06). */
function foreignKeys(): Record<EntityName, { field: string; target: EntityName }[]> {
  const out = Object.fromEntries(ENTITY_NAMES.map((e) => [e, [] as { field: string; target: EntityName }[]])) as Record<EntityName, { field: string; target: EntityName }[]>;
  for (const [target, referrers] of Object.entries(REFERRERS) as [EntityName, { entity: EntityName; fields: string[] }[]][]) {
    for (const { entity, fields } of referrers) for (const field of fields) out[entity].push({ field, target });
  }
  return out;
}

/** Steps 6–8: what would be imported, skipped (identical), conflicting or blocked. Read-only. */
export async function planRestore(opened: OpenedBackup, userId: string): Promise<RestorePlan> {
  requireSession(userId);
  const db = await getSessionDb();
  const current = {} as Record<EntityName, Map<string, Rec>>;
  for (const entity of ENTITY_NAMES) current[entity] = new Map(((await db.getAll(entity)) as Rec[]).map((r) => [String(r.id), r]));
  const source = {} as Record<EntityName, Map<string, Rec>>;
  for (const entity of ENTITY_NAMES) source[entity] = new Map(opened.records[entity].map((r) => [String(r.id), r]));

  const entities = {} as Record<EntityName, EntityPlan>;
  for (const entity of ENTITY_NAMES) {
    const plan: EntityPlan = { insert: [], identical: 0, conflicts: [], blocked: [] };
    for (const record of opened.records[entity]) {
      const existing = current[entity].get(String(record.id));
      if (!existing) plan.insert.push(record);
      else if (sameRecord(existing, record)) plan.identical++;
      else {
        plan.conflicts.push({
          entity,
          id: String(record.id),
          label: labelOf(existing),
          currentRev: Number(existing.rev),
          backupRev: Number(record.rev),
          currentUpdatedAt: String(existing.updatedAt),
          backupUpdatedAt: String(record.updatedAt),
          newer: Date.parse(String(record.updatedAt)) > Date.parse(String(existing.updatedAt)) ? "backup" : "current",
        });
      }
    }
    entities[entity] = plan;
  }

  // Relationship integrity: an imported record must point at something that exists now or is
  // imported too. Blocking one can block its dependants: repeat until nothing changes.
  const fks = foreignKeys();
  const available = (target: EntityName, id: string, insertable: Record<EntityName, Set<string>>) => current[target].has(id) || insertable[target].has(id);
  let changed = true;
  while (changed) {
    changed = false;
    const insertable = Object.fromEntries(ENTITY_NAMES.map((e) => [e, new Set(entities[e].insert.map((r) => String(r.id)))])) as Record<EntityName, Set<string>>;
    for (const entity of ENTITY_NAMES) {
      const keep: Rec[] = [];
      for (const r of entities[entity].insert) {
        const broken = fks[entity].some(({ field, target }) => r[field] !== null && r[field] !== undefined && !available(target, String(r[field]), insertable));
        if (broken) {
          entities[entity].blocked.push({ entity, id: String(r.id), label: labelOf(r), reason: "missing-reference" });
          changed = true;
        } else keep.push(r);
      }
      entities[entity].insert = keep;
    }
  }
  // One live contribution per transaction (unique index in the database).
  const liveFor = new Map<string, string>();
  for (const c of current.goalContributions.values()) if (c.transactionId && c.deletedAt === null && c.cancelledAt === null) liveFor.set(String(c.transactionId), String(c.id));
  entities.goalContributions.insert = entities.goalContributions.insert.filter((c) => {
    if (!c.transactionId || c.deletedAt !== null || c.cancelledAt !== null) return true;
    const other = liveFor.get(String(c.transactionId));
    if (other && other !== c.id) {
      entities.goalContributions.blocked.push({ entity: "goalContributions", id: String(c.id), label: labelOf(c), reason: "unique-contribution" });
      return false;
    }
    liveFor.set(String(c.transactionId), String(c.id));
    return true;
  });

  const settingsRow = (await db.get("settings", "financial")) as { settings?: FinancialSettings } | undefined;
  const profileRow = (await db.get("profiles", userId)) as Rec | undefined;
  const preferencesDiffer =
    (opened.settings !== null && settingsRow?.settings !== undefined && !sameRecord(opened.settings as unknown as Rec, settingsRow.settings as unknown as Rec)) ||
    (opened.profile !== null && profileRow !== undefined && PROFILE_FIELDS.some((f) => (opened.profile![f] ?? null) !== (profileRow[f] ?? null)));

  const sum = (pick: (p: EntityPlan) => number) => ENTITY_NAMES.reduce((n, e) => n + pick(entities[e]), 0);
  return {
    backupId: opened.meta.backupId,
    createdAt: opened.meta.createdAt,
    userId,
    entities,
    totals: { inBackup: opened.total, insert: sum((p) => p.insert.length), identical: sum((p) => p.identical), conflicts: sum((p) => p.conflicts.length), blocked: sum((p) => p.blocked.length) },
    preferencesDiffer,
    source,
  };
}

/* ---------------------------------------------------------------------------------------- */
/* Restore (staged, through the sync engine) and verify                                      */
/* ---------------------------------------------------------------------------------------- */

export type RestoreProblem = "sync-pending" | "offline" | "write-failed" | "no-session";

export interface RestoreProgress {
  stage: "writing" | "syncing" | "verifying" | "done";
  done: number;
  total: number;
}
export interface RestoreReport {
  backupId: string;
  state: "done" | "partial";
  imported: number;
  replaced: number;
  identical: number;
  conflictsKept: number;
  blocked: number;
  /** Written but refused by the server (e.g. an id deleted before): removed from this copy again. */
  rejected: number;
  /** Written here, still in the encrypted queue (no connection): sent automatically later. */
  pending: number;
  verified: number;
  /** Became different between the preview and the write (another device): kept as it is. */
  changedMeanwhile: number;
}
export interface RestoreStatus {
  userId: string;
  backupId: string;
  state: "running" | "done" | "partial";
  startedAt: string;
  updatedAt: string;
  written: number;
  total: number;
}

const statusKey = (userId: string) => `aureon.restore.${userId}`;

export function readRestoreStatus(userId: string): RestoreStatus | null {
  try {
    const v = JSON.parse(window.localStorage.getItem(statusKey(userId)) ?? "null") as RestoreStatus | null;
    return v?.userId === userId ? v : null;
  } catch {
    return null;
  }
}
function writeRestoreStatus(status: RestoreStatus): void {
  try {
    window.localStorage.setItem(statusKey(status.userId), JSON.stringify(status)); // counts and ids only
  } catch {
    // storage blocked: a repeated restore skips what is already there anyway
  }
}

/** Parents before children (two levels): a child never travels before its parent. */
function writeOrder(entity: EntityName, rows: Rec[]): Rec[] {
  return entity === "categories" ? [...rows].sort((a, b) => Number(a.parentId != null) - Number(b.parentId != null)) : rows;
}

/**
 * Steps 10–11. Preconditions: nothing pending or in conflict in the sync queue, and online
 * (the result must be verified on the server). Writes in batches through the working copy;
 * each record is re-read inside its transaction, so a change made meanwhile is never
 * overwritten. Then syncs and reads every written record back from Supabase.
 */
export async function applyRestore(plan: RestorePlan, options: { replaceConflicts?: boolean; onProgress?: (p: RestoreProgress) => void } = {}): Promise<RestoreReport> {
  const { userId } = plan;
  requireSession(userId);
  const engine = getSyncEngine();
  const transport = getDataTransport();
  if (!engine || !transport) throw new BackupError("no-session", "No data session");
  const status = engine.getStatus();
  if (status.pending > 0 || status.failed > 0 || status.conflicts > 0) throw new BackupError("sync-pending", "Pending or conflicting changes in the sync queue");
  if (!status.online) throw new BackupError("offline", "No connection");
  const keyring = lockedOr(() => getKeyring(userId));
  const db = await getSessionDb();

  const work: { entity: EntityName; record: Rec; replace: boolean }[] = [];
  for (const entity of ENTITY_WRITE_ORDER) {
    for (const record of writeOrder(entity, plan.entities[entity].insert)) work.push({ entity, record, replace: false });
    if (options.replaceConflicts) for (const c of plan.entities[entity].conflicts) work.push({ entity, record: plan.source[entity].get(c.id)!, replace: true });
  }
  const total = work.length;
  const startedAt = new Date().toISOString();
  const report: RestoreReport = {
    backupId: plan.backupId,
    state: "done",
    imported: 0,
    replaced: 0,
    identical: plan.totals.identical,
    conflictsKept: options.replaceConflicts ? 0 : plan.totals.conflicts,
    blocked: plan.totals.blocked,
    rejected: 0,
    pending: 0,
    verified: 0,
    changedMeanwhile: 0,
  };
  const written: { entity: EntityName; record: Rec }[] = [];
  writeRestoreStatus({ userId, backupId: plan.backupId, state: "running", startedAt, updatedAt: startedAt, written: 0, total });

  // 10. Write, staged: one transaction (one atomic server push) per batch of one entity.
  let i = 0;
  while (i < work.length) {
    const entity = work[i]!.entity;
    const batch: typeof work = [];
    while (i < work.length && work[i]!.entity === entity && batch.length < RESTORE_BATCH) batch.push(work[i++]!);
    options.onProgress?.({ stage: "writing", done: written.length, total });
    const tx = db.transaction(entity, "readwrite");
    const store = tx.objectStore(entity);
    const inBatch: { entity: EntityName; record: Rec }[] = [];
    let imported = 0;
    let replaced = 0;
    for (const item of batch) {
      const id = String(item.record.id);
      const existing = (await store.get(id)) as Rec | undefined;
      if (!existing) {
        await store.put(item.record as never);
        inBatch.push({ entity, record: item.record });
        imported++;
      } else if (sameRecord(existing, item.record)) {
        report.identical++;
      } else if (item.replace) {
        const next = { ...item.record, rev: Number(existing.rev) + 1 };
        await store.put(next as never);
        inBatch.push({ entity, record: next });
        replaced++;
      } else {
        report.changedMeanwhile++;
      }
    }
    try {
      await tx.done;
    } catch (error) {
      // The batch was not applied anywhere (atomic): what came before stays, nothing is half-written.
      report.state = "partial";
      writeRestoreStatus({ userId, backupId: plan.backupId, state: "partial", startedAt, updatedAt: new Date().toISOString(), written: written.length, total });
      throw new BackupError("write-failed", `Batch of ${entity} was not saved`, [entity, isAppError(error) ? error.code : "UNKNOWN"]);
    }
    report.imported += imported;
    report.replaced += replaced;
    written.push(...inBatch);
    writeRestoreStatus({ userId, backupId: plan.backupId, state: "running", startedAt, updatedAt: new Date().toISOString(), written: written.length, total });
  }

  // Sync what may have been queued, then 11. verify on the server.
  options.onProgress?.({ stage: "syncing", done: written.length, total });
  await engine.syncNow();
  await engine.idle();
  options.onProgress?.({ stage: "verifying", done: 0, total: written.length });
  const queued = engine.getStatus().pending > 0;
  for (const entity of ENTITY_WRITE_ORDER) {
    const mine = written.filter((w) => w.entity === entity);
    for (let k = 0; k < mine.length; k += 250) {
      const chunk = mine.slice(k, k + 250);
      const r = await call(() => transport.fetchRecords(entity, chunk.map((w) => String(w.record.id))));
      if (!r.ok) {
        report.pending += chunk.length; // cannot verify now: the queue keeps it safe
        continue;
      }
      const byId = new Map(r.records.map((x) => [String(x.id), x]));
      for (const w of chunk) {
        const remote = byId.get(String(w.record.id));
        if (!remote) {
          if (queued) report.pending++;
          else report.rejected++;
          continue;
        }
        let matches = SENSITIVE_FIELDS[entity].every((f) => remote[f] === null || remote[f] === undefined || isSealed(remote[f]));
        if (matches) {
          const opened = await keyring.openRecord(entity, remote);
          matches = SENSITIVE_FIELDS[entity].every((f) => (opened[f] ?? null) === (w.record[f] ?? null)) && (w.record.amount === undefined || opened.amount === w.record.amount);
        }
        if (matches) report.verified++;
        else report.rejected++;
      }
      options.onProgress?.({ stage: "verifying", done: report.verified, total: written.length });
    }
  }
  // A record the server refused must not linger in this copy: realign it with Supabase.
  if (report.rejected > 0) await refreshDataSession().catch(() => undefined);
  report.state = report.rejected > 0 || report.pending > 0 || report.changedMeanwhile > 0 ? "partial" : "done";
  writeRestoreStatus({ userId, backupId: plan.backupId, state: report.state, startedAt, updatedAt: new Date().toISOString(), written: written.length, total });
  options.onProgress?.({ stage: "done", done: report.verified, total: written.length });
  return report;
}
