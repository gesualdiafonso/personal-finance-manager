import type { EntityName } from "@/domain/schemas";
import { AppError } from "@/lib/errors/app-error";
import { ENTITY_WRITE_ORDER } from "@/services/cloud/row-mapping";
import { call, cloudFailure, type DataTransport } from "@/services/cloud/transport";
import { currentSessionInfo, getSessionDb, getSyncEngine } from "@/services/cloud/data-session";
import { isSealed, plaintextFields, SENSITIVE_FIELDS } from "./field-envelope";
import { getKeyring } from "./keyring";

/**
 * Step 18 — encryption of the data that Supabase still holds in clear (written in Steps 16–17).
 *
 *  1. identify: the session's load lists the rows (and the profile) with sensitive text in clear;
 *  2. owner: only the signed-in user's own rows (RLS) — nothing else is visible to begin with;
 *  3. retrieve: from the authorised session (already in the working copy);
 *  4–5. encrypt locally and update: each row is rewritten with rev + 1 through the normal write
 *     path (sync engine: optimistic concurrency, idempotent operation ids, offline queue);
 *  6–7. verify: every row is read back from the server — each sensitive field must be an
 *     envelope AND decrypt to exactly the value the app has;
 *  8. record the status (localStorage, counts only); 9–10. interrupted or repeated runs are
 *     safe: rows already encrypted are skipped, a concurrent change is a conflict (never
 *     overwritten) and is picked up by the next run. Nothing is deleted at any point.
 */
export const ENCRYPTION_BATCH = 250;

export interface EncryptionMigrationStatus {
  userId: string;
  state: "done" | "partial";
  total: number;
  encrypted: number;
  updatedAt: string;
}
export interface EncryptionProgress {
  stage: "encrypting" | "verifying" | "done";
  done: number;
  total: number;
}

const statusKey = (userId: string) => `aureon.encryption-migration.${userId}`;

export function readEncryptionMigration(userId: string): EncryptionMigrationStatus | null {
  try {
    const v = JSON.parse(window.localStorage.getItem(statusKey(userId)) ?? "null") as EncryptionMigrationStatus | null;
    return v?.userId === userId ? v : null;
  } catch {
    return null;
  }
}

function writeStatus(status: EncryptionMigrationStatus): void {
  try {
    window.localStorage.setItem(statusKey(status.userId), JSON.stringify(status));
  } catch {
    // storage blocked: the next load recomputes what is left anyway
  }
}

/** Whether the server still holds anything of this user in clear (from the current load). */
export function needsEncryptionMigration(): boolean {
  const p = currentSessionInfo()?.plaintext;
  return Boolean(p && (p.profile || Object.values(p.records).some((ids) => ids && ids.length > 0)));
}

export async function migrateToEncryption(userId: string, transport: DataTransport, onProgress?: (p: EncryptionProgress) => void): Promise<EncryptionMigrationStatus> {
  const info = currentSessionInfo();
  if (!info || info.userId !== userId) throw new AppError("UNAUTHENTICATED", "No data session for this user");
  const keyring = getKeyring(userId);
  const inventory = info.plaintext;
  const db = await getSessionDb();
  const work: [EntityName, string[]][] = ENTITY_WRITE_ORDER.map((e) => [e, inventory.records[e] ?? []] as [EntityName, string[]]).filter(([, ids]) => ids.length > 0);
  const total = work.reduce((n, [, ids]) => n + ids.length, 0) + (inventory.profile ? 1 : 0);
  let done = 0;

  // 4–5. Encrypt and update (through the sync engine: encrypted before it leaves the browser).
  for (const [entity, ids] of work) {
    for (let i = 0; i < ids.length; i += ENCRYPTION_BATCH) {
      onProgress?.({ stage: "encrypting", done, total });
      const chunk = ids.slice(i, i + ENCRYPTION_BATCH);
      const tx = db.transaction(entity, "readwrite");
      const store = tx.objectStore(entity);
      for (const id of chunk) {
        const record = (await store.get(id)) as Record<string, unknown> | undefined;
        if (record) await store.put({ ...record, rev: Number(record.rev) + 1 } as never);
      }
      // A row changed on another device meanwhile → CONFLICT: nothing is overwritten, the copy
      // reloads, and the next run picks up what is left (the error reaches the caller: retry).
      await tx.done;
      done += chunk.length;
    }
  }
  if (inventory.profile) {
    const tx = db.transaction("profiles", "readwrite");
    const profile = (await tx.objectStore("profiles").get(userId)) as Record<string, unknown> | undefined;
    if (profile) await tx.objectStore("profiles").put({ ...profile } as never);
    await tx.done;
    done++;
  }
  await getSyncEngine()?.sync("queued");

  // 6–7. Verify on the server: envelope present AND decrypts to the app's value.
  onProgress?.({ stage: "verifying", done: 0, total });
  let verified = 0;
  const remaining: Partial<Record<EntityName, string[]>> = {};
  for (const [entity, ids] of work) {
    for (let i = 0; i < ids.length; i += ENCRYPTION_BATCH) {
      const chunk = ids.slice(i, i + ENCRYPTION_BATCH);
      const r = await call(() => transport.fetchRecords(entity, chunk));
      if (!r.ok) throw cloudFailure(r);
      const byId = new Map(r.records.map((x) => [String(x.id), x]));
      for (const id of chunk) {
        const remote = byId.get(id);
        const local = (await db.get(entity, id)) as Record<string, unknown> | undefined;
        const sealedOk = remote && plaintextFields(entity, remote).length === 0;
        let matches = false;
        if (sealedOk && local) {
          const opened = await keyring.openRecord(entity, remote);
          matches = SENSITIVE_FIELDS[entity].every((f) => (opened[f] ?? null) === (local[f] ?? null));
        }
        if (matches) verified++;
        else remaining[entity] = [...(remaining[entity] ?? []), id];
      }
      onProgress?.({ stage: "verifying", done: verified, total });
    }
  }
  let profileLeft = false;
  if (inventory.profile) {
    const p = await call(() => transport.pull(new Date().toISOString()));
    if (!p.ok) throw cloudFailure(p);
    const raw = p.profile as unknown as Record<string, unknown>;
    profileLeft = SENSITIVE_FIELDS.profiles.some((f) => typeof raw[f] === "string" && raw[f] !== "" && !isSealed(raw[f]));
    if (!profileLeft) {
      verified++;
      // The name typed at registration also leaves Supabase Auth's metadata now.
      await call(() => transport.scrubSignupName());
    }
  }

  // 8. Status (counts only). What is left stays listed for the next run.
  inventory.records = remaining;
  inventory.profile = profileLeft;
  const status: EncryptionMigrationStatus = { userId, state: needsEncryptionMigration() ? "partial" : "done", total, encrypted: verified, updatedAt: new Date().toISOString() };
  writeStatus(status);
  onProgress?.({ stage: "done", done: verified, total });
  return status;
}
