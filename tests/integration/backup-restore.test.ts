import { describe, expect, it } from "vitest";
import { mutate, resetLocalDb, getLocalDb } from "@/hooks/use-local-data";
import { ENTITY_NAMES, type EntityName } from "@/domain/schemas";
import {
  applyRestore,
  BACKUP_FORMAT,
  BackupError,
  backupFileName,
  createBackup,
  inspectBackup,
  planRestore,
  readRestoreStatus,
  type BackupFile,
} from "@/services/backup/backup";
import { canonicalJson, sha256Hex } from "@/services/crypto/bundle";
import { isSealed, SENSITIVE_FIELDS } from "@/services/crypto/field-envelope";
import { Keyring, lockKeyring, setKeyring } from "@/services/crypto/keyring";
import { generateDataKey, generateRootKey, importRootKey, wrapDataKey } from "@/services/crypto/keys";
import { configureDataTransport, getSyncEngine, openDataSession, refreshDataSession, type CloudChange, type DataTransport } from "@/services/cloud/data-session";
import { ENTITY_WRITE_ORDER } from "@/services/cloud/row-mapping";
import { FakeCloud } from "../helpers/fake-cloud";
import { samplePublication } from "../helpers/sample-data";
import { provisionTestKeys, unlockTestKeys } from "../helpers/test-keys";

/**
 * Step 19 — JSON backup and restore through the real data layer (working copy → sync engine →
 * FakeCloud, which mirrors SQL 10–12) with REAL Step 18 keys. All data FICTITIOUS.
 */
const ANA = "0193b000-0000-4000-8000-0000000019a1";
const BRUNO = "0193b000-0000-4000-8000-0000000019b2";

async function seededCloud(userId: string, cloud = new FakeCloud()): Promise<FakeCloud> {
  const { dataSet } = await samplePublication();
  const records: Record<string, Record<string, unknown>[]> = {
    accounts: dataSet.accounts,
    categories: dataSet.categories,
    cards: dataSet.cards,
    bills: dataSet.bills,
    recurrences: dataSet.recurrences,
    budgets: Object.values(dataSet.budgets).flat(),
    transactions: Object.values(dataSet.transactions).flat(),
    goals: dataSet.goals,
    goalContributions: dataSet.goalContributions,
  } as never;
  const changes: CloudChange[] = ENTITY_WRITE_ORDER.flatMap((entity) => (records[entity] ?? []).map((record) => ({ entity, kind: "insert" as const, record, baseRev: null })));
  await cloud.seedLegacy(userId, changes);
  return cloud;
}
async function signInAs(userId: string, cloud: FakeCloud, transport?: DataTransport) {
  await resetLocalDb();
  configureDataTransport(transport ?? cloud.transport(userId));
  await provisionTestKeys(cloud, userId);
  const db = await openDataSession(userId);
  await getSyncEngine()!.idle();
  return db;
}
const total = (b: BackupFile) => ENTITY_NAMES.reduce((n, e) => n + b.data.records[e].length, 0);
const serverCount = (cloud: FakeCloud, userId: string) => ENTITY_NAMES.reduce((n, e) => n + cloud.rawRecords(userId, e).length, 0);
/** Simulates losing every row on the server (not a sync delete: no tombstones), then reloads. */
async function wipeServer(cloud: FakeCloud, userId: string) {
  const u = cloud.user(userId);
  const owners = (cloud as unknown as { owners: Map<string, string> }).owners;
  for (const e of ENTITY_NAMES) {
    for (const id of u.tables[e].keys()) owners.delete(id);
    u.tables[e].clear();
    u.plain[e].clear();
  }
  await refreshDataSession();
}
/** Re-signs a modified backup body as an attacker WITH the hash (but without the keys) would. */
async function rehash(file: BackupFile): Promise<BackupFile> {
  const { integrity, ...body } = file;
  return { ...file, integrity: { ...integrity, sha256: await sha256Hex(new TextEncoder().encode(canonicalJson(body))) } };
}
async function expectProblem(work: Promise<unknown>, problem: string) {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(BackupError);
    expect((error as BackupError).problem).toBe(problem);
    return;
  }
  throw new Error(`expected ${problem}`);
}

describe("JSON backup (export)", () => {
  it("versioned format with metadata, ownership, every record, sensitive text sealed, no secrets", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA, new Date("2026-11-29T15:00:00-03:00"));
    expect(backup).toMatchObject({ format: BACKUP_FORMAT, formatVersion: 1, schemaVersion: "2.4.0", owner: { userId: ANA }, app: { name: "AUREON", version: "0.1.0" } });
    expect(backup.createdAt).toBe("2026-11-29T15:00:00-03:00");
    expect(backupFileName(backup)).toBe("aureon-respaldo-2026-11-29.json");
    expect(backup.encryption).toMatchObject({ algorithm: "A256GCM", rootVersion: 1, keyVersions: [1] });
    expect(total(backup)).toBe(serverCount(cloud, ANA));
    for (const e of ENTITY_NAMES) {
      expect(backup.counts[e]).toBe(backup.data.records[e].length);
      for (const r of backup.data.records[e]) for (const f of SENSITIVE_FIELDS[e]) if (r[f] != null) expect(isSealed(r[f])).toBe(true);
    }
    const text = JSON.stringify(backup);
    const plain = (cloud.records(ANA, "accounts")[0]!.name as string) ?? "";
    expect(text).not.toContain(plain);
    expect(text).not.toMatch(/wrappedKey|passphrase|recovery|access_token|refresh_token|password/i);
    expect(backup.integrity.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(isSealed(backup.integrity.seal)).toBe(true);
  });

  it("round trip: the backup opens to exactly the data of the working copy", async () => {
    const cloud = await seededCloud(ANA);
    const db = await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    const opened = await inspectBackup(JSON.stringify(backup), ANA);
    for (const e of ENTITY_NAMES) {
      const current = ((await db.getAll(e)) as Record<string, unknown>[]).sort((a, b) => String(a.id).localeCompare(String(b.id)));
      expect(opened.records[e]).toEqual(current);
    }
    expect(opened.total).toBe(total(backup));
  });

  it("refuses to build without unlocked keys", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    lockKeyring();
    await expectProblem(createBackup(ANA), "keys-locked");
    await unlockTestKeys(ANA);
  });
});

describe("backup validation (structure, version, integrity, ownership, keys)", () => {
  it("invalid JSON, not a backup, unsupported versions, incomplete and truncated files", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    await expectProblem(inspectBackup("{ esto no es json", ANA), "invalid-json");
    await expectProblem(inspectBackup(JSON.stringify({ hola: 1 }), ANA), "not-a-backup");
    await expectProblem(inspectBackup(JSON.stringify({ ...backup, format: "pfm.export" }), ANA), "not-a-backup");
    await expectProblem(inspectBackup(JSON.stringify({ ...backup, formatVersion: 2 }), ANA), "unsupported-version");
    await expectProblem(inspectBackup(JSON.stringify({ ...backup, schemaVersion: "3.0.0" }), ANA), "unsupported-version");
    await expectProblem(inspectBackup(JSON.stringify({ ...backup, schemaVersion: "2.9.0" }), ANA), "unsupported-version");
    const { integrity: _i, ...noIntegrity } = backup;
    void _i;
    await expectProblem(inspectBackup(JSON.stringify(noIntegrity), ANA), "incomplete");
    const truncated = structuredClone(backup);
    truncated.data.records.transactions.pop(); // counts no longer match
    await expectProblem(inspectBackup(JSON.stringify(truncated), ANA), "incomplete");
    await expectProblem(inspectBackup(JSON.stringify(backup).slice(0, 5000), ANA), "invalid-json");
  });

  it("corruption (hash mismatch) and tampering (hash recomputed without the keys) are detected", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    const edited = structuredClone(backup);
    edited.data.records.transactions[0]!.amount = 1; // value changed, hash left as it was
    await expectProblem(inspectBackup(JSON.stringify(edited), ANA), "corrupted");
    await expectProblem(inspectBackup(JSON.stringify(await rehash(edited)), ANA), "tampered"); // the keyed seal catches it
    const swapped = structuredClone(backup);
    const [a, b] = swapped.data.records.accounts;
    [a!.name, b!.name] = [b!.name, a!.name]; // envelopes swapped between records
    await expectProblem(inspectBackup(JSON.stringify(await rehash(swapped)), ANA), "tampered");
  });

  it("ownership: another account's backup is refused before any decryption", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    await signInAs(BRUNO, cloud);
    await expectProblem(inspectBackup(JSON.stringify(backup), BRUNO), "wrong-owner");
    // Even with the owner field edited (and the hash recomputed), Bruno's keys open nothing.
    await expectProblem(inspectBackup(JSON.stringify(await rehash({ ...backup, owner: { userId: BRUNO } })), BRUNO), "cannot-decrypt");
  });

  it("missing or different keys: explained, never decrypted partially", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    lockKeyring();
    await expectProblem(inspectBackup(JSON.stringify(backup), ANA), "keys-locked");
    // Same account id, other keys (e.g. a new account after losing passphrase and code)
    const root = await importRootKey(generateRootKey());
    setKeyring(await Keyring.open(ANA, root, { rootVersion: 1, activeKeyVersion: 1, envelopes: [], dataKeys: [await wrapDataKey(ANA, root, 1, generateDataKey(), 1)] }));
    await expectProblem(inspectBackup(JSON.stringify(backup), ANA), "cannot-decrypt");
    await expectProblem(inspectBackup(JSON.stringify(await rehash({ ...backup, encryption: { ...backup.encryption, keyVersions: [1, 7] } })), ANA), "cannot-decrypt");
    await unlockTestKeys(ANA);
  });

  it("records that decrypt but break the schema are refused", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    // Re-signed with the account's own keys (the owner editing the file): still validated.
    const kr = await unlockTestKeys(ANA);
    const bad = structuredClone(backup);
    bad.data.records.transactions[0]!.amount = -5;
    const { integrity, ...body } = bad;
    const sha256 = await sha256Hex(new TextEncoder().encode(canonicalJson(body)));
    const forged = { ...bad, integrity: { ...integrity, sha256, seal: await kr.sealField("backups", bad.backupId, "sha256", sha256) } };
    await expectProblem(inspectBackup(JSON.stringify(forged), ANA), "invalid-records");
  });
});

describe("restore preview, duplicates and conflicts", () => {
  it("restoring onto the same data: everything identical, nothing to write", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    const plan = await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA);
    expect(plan.totals).toMatchObject({ inBackup: total(backup), insert: 0, identical: total(backup), conflicts: 0, blocked: 0 });
  });

  it("a record changed after the backup is a conflict; data created after it is untouched", async () => {
    const cloud = await seededCloud(ANA);
    const db = await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    const account = (await db.getAll("accounts"))[0] as { id: string; rev: number };
    await mutate((r) => r.accounts.update(account.id, { name: "EJEMPLO-FICTICIO Renombrada" }, account.rev));
    const created = await mutate((r) => r.accounts.create({ name: "EJEMPLO-FICTICIO Nueva", institution: null, accountType: "cash", currency: "ARS", initialBalance: 0, openingDate: null, status: "active" }));
    await getSyncEngine()!.idle();
    const plan = await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA);
    expect(plan.totals.conflicts).toBe(1);
    expect(plan.entities.accounts.conflicts[0]).toMatchObject({ id: account.id, label: "EJEMPLO-FICTICIO Renombrada", newer: "current" });
    const report = await applyRestore(plan);
    expect(report).toMatchObject({ state: "done", imported: 0, conflictsKept: 1 });
    expect((await db.get("accounts", account.id)) as { name: string }).toMatchObject({ name: "EJEMPLO-FICTICIO Renombrada" }); // never overwritten silently
    expect(await db.get("accounts", created.id)).toBeTruthy();
  });

  it("explicit choice: the backup's version replaces the conflicting record (rev + 1, through sync)", async () => {
    const cloud = await seededCloud(ANA);
    const db = await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    const account = (await db.getAll("accounts"))[0] as { id: string; rev: number; name: string };
    await mutate((r) => r.accounts.update(account.id, { name: "EJEMPLO-FICTICIO Renombrada" }, account.rev));
    const plan = await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA);
    const report = await applyRestore(plan, { replaceConflicts: true });
    expect(report).toMatchObject({ state: "done", replaced: 1, verified: 1 });
    expect((await db.get("accounts", account.id)) as { name: string; rev: number }).toMatchObject({ name: account.name, rev: account.rev + 2 });
    expect(cloud.records(ANA, "accounts").find((a) => a.id === account.id)).toMatchObject({ name: account.name });
  });

  it("relationship integrity: a record pointing at something that exists nowhere is blocked, with its dependants", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    await wipeServer(cloud, ANA);
    const opened = await inspectBackup(JSON.stringify(backup), ANA);
    const victim = opened.records.accounts[0]!;
    opened.records.accounts = opened.records.accounts.filter((a) => a.id !== victim.id); // as if the account were not in the file
    const plan = await planRestore(opened, ANA);
    const dependants = opened.records.transactions.filter((t) => t.accountId === victim.id || t.destinationAccountId === victim.id).length;
    expect(dependants).toBeGreaterThan(0);
    expect(plan.entities.transactions.blocked.length).toBeGreaterThanOrEqual(dependants);
    expect(plan.entities.transactions.blocked.every((b) => b.reason === "missing-reference")).toBe(true);
  });
});

describe("restoration through the sync engine", () => {
  it("restores a lost account completely, verified on the server, encrypted, and idempotent", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    await wipeServer(cloud, ANA);
    expect(serverCount(cloud, ANA)).toBe(0);
    const stages: string[] = [];
    const plan = await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA);
    expect(plan.totals.insert).toBe(total(backup));
    const report = await applyRestore(plan, { onProgress: (p) => stages.push(p.stage) });
    expect(report).toMatchObject({ state: "done", imported: total(backup), verified: total(backup), rejected: 0, pending: 0 });
    expect(stages).toContain("writing");
    expect(stages.at(-1)).toBe("done");
    expect(serverCount(cloud, ANA)).toBe(total(backup));
    for (const e of ENTITY_NAMES) for (const r of cloud.rawRecords(ANA, e)) for (const f of SENSITIVE_FIELDS[e]) if (r[f] != null) expect(isSealed(r[f])).toBe(true);
    expect(readRestoreStatus(ANA)).toMatchObject({ state: "done", backupId: backup.backupId });
    // Again: nothing to do, no duplicates
    const again = await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA);
    expect(again.totals).toMatchObject({ insert: 0, identical: total(backup) });
    expect((await applyRestore(again)).imported).toBe(0);
    expect(serverCount(cloud, ANA)).toBe(total(backup));
  });

  it("interrupted restore: the failed batch is not applied anywhere, earlier ones stay, the re-run finishes", async () => {
    const cloud = await seededCloud(ANA);
    const t = cloud.transport(ANA);
    let pushes = 0;
    let failAt = 0;
    const flaky: DataTransport = { ...t, push: async (d, ops) => (++pushes === failAt ? { ok: false as const, code: "rejected" as const } : t.push(d, ops)) };
    await signInAs(ANA, cloud, flaky);
    const backup = await createBackup(ANA);
    await wipeServer(cloud, ANA);
    failAt = pushes + 3; // the third batch is refused by the server
    const plan = await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA);
    await expectProblem(applyRestore(plan), "write-failed");
    const status = readRestoreStatus(ANA)!;
    expect(status.state).toBe("partial");
    const afterFailure = serverCount(cloud, ANA);
    expect(afterFailure).toBe(status.written);
    expect(afterFailure).toBeGreaterThan(0);
    const db = await getLocalDb();
    const local = await Promise.all(ENTITY_NAMES.map((e) => db.count(e)));
    expect(local.reduce((a, b) => a + b, 0)).toBe(afterFailure); // working copy = server (no divergence)
    // Re-run from the start: what is there is skipped, the rest is written
    const plan2 = await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA);
    expect(plan2.totals.identical).toBe(afterFailure);
    const report = await applyRestore(plan2);
    expect(report.state).toBe("done");
    expect(serverCount(cloud, ANA)).toBe(total(backup));
  });

  it("network lost while restoring: changes wait in the encrypted queue (pending), then arrive", async () => {
    const cloud = await seededCloud(ANA);
    const t = cloud.transport(ANA);
    let down = false;
    const net: DataTransport = {
      ...t,
      push: async (d, ops) => (down ? { ok: false as const, code: "network" as const } : t.push(d, ops)),
      fetchRecords: async (e: EntityName, ids: string[]) => (down ? { ok: false as const, code: "network" as const } : t.fetchRecords(e, ids)),
    };
    await signInAs(ANA, cloud, net);
    const backup = await createBackup(ANA);
    await wipeServer(cloud, ANA);
    const plan = await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA);
    down = true;
    const report = await applyRestore(plan);
    expect(report.state).toBe("partial");
    expect(report.pending).toBe(total(backup));
    expect(serverCount(cloud, ANA)).toBe(0);
    expect(getSyncEngine()!.getStatus().pending).toBeGreaterThan(0);
    down = false;
    await getSyncEngine()!.syncNow();
    await getSyncEngine()!.idle();
    expect(serverCount(cloud, ANA)).toBe(total(backup));
  });

  it("preconditions: pending changes in the queue or no connection stop it before writing", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    const plan = await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA);
    cloud.offline = true;
    await mutate((r) => r.accounts.create({ name: "EJEMPLO-FICTICIO En cola", institution: null, accountType: "cash", currency: "ARS", initialBalance: 0, openingDate: null, status: "active" }));
    await expectProblem(applyRestore(plan), "sync-pending");
    cloud.offline = false;
    await getSyncEngine()!.syncNow();
    await getSyncEngine()!.idle();
  });

  it("a record the server refuses (deleted before: tombstone) is reported and leaves this copy again", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    // A budget: nothing references it, so the case stays isolated.
    const entity: EntityName = "budgets";
    const victim = backup.data.records[entity][0]!;
    expect(victim).toBeTruthy();
    await wipeServer(cloud, ANA);
    (cloud as unknown as { deletions: Map<string, { entity: EntityName; id: string; at: number }[]> }).deletions.set(ANA, [{ entity, id: String(victim.id), at: Date.now() }]);
    const plan = await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA);
    const report = await applyRestore(plan);
    expect(report.rejected).toBe(1);
    expect(report.verified).toBe(total(backup) - 1);
    expect(report.state).toBe("partial");
    expect(await (await getLocalDb()).get(entity, String(victim.id))).toBeUndefined();
  });

  it("existing data is preserved: nothing is deleted by a restore", async () => {
    const cloud = await seededCloud(ANA);
    const db = await signInAs(ANA, cloud);
    const backup = await createBackup(ANA);
    const extra = await mutate((r) => r.accounts.create({ name: "EJEMPLO-FICTICIO Posterior", institution: null, accountType: "cash", currency: "ARS", initialBalance: 0, openingDate: null, status: "active" }));
    await getSyncEngine()!.idle();
    const before = serverCount(cloud, ANA);
    await applyRestore(await planRestore(await inspectBackup(JSON.stringify(backup), ANA), ANA));
    expect(serverCount(cloud, ANA)).toBe(before);
    expect(await db.get("accounts", extra.id)).toBeTruthy();
  });
});
