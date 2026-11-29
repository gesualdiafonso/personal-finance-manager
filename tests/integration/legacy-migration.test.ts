import { describe, expect, it } from "vitest";
import { ENTITY_NAMES, type EntityName } from "@/domain/schemas";
import { checkPassword, createPasswordVerifier, verifyPassword } from "@/services/auth/password";
import { sameRecord } from "@/services/cloud/row-mapping";
import {
  detectLegacy,
  migrateLegacySource,
  MIGRATION_BATCH,
  readMigrationStatus,
  skipClaimableSource,
  verifyLegacyOwnership,
} from "@/services/legacy/legacy-migration";
import { importPublication, LOCAL_DB_NAME, localDbNameFor, openLocalStore, type LocalDb } from "@/services/storage/local-store";
import { FakeCloud } from "../helpers/fake-cloud";
import { provisionTestKeys } from "../helpers/test-keys";
import { samplePublication } from "../helpers/sample-data";

/**
 * Step 16 — migration of the legacy IndexedDB data (Steps 1–15) to Supabase.
 * The server side is FakeCloud (per-user isolation, atomic batches, insert_if_absent with a
 * global id space, as PostgreSQL + RLS + aureon_apply_changes). The legacy databases are real
 * IndexedDB databases (fake-indexeddb) created with the old store code. All data FICTITIOUS.
 */
const ANA = "0193b000-0000-4000-8000-00000000000a";
const BRUNO = "0193b000-0000-4000-8000-00000000000b";
const LOCAL_USER = "ana.ejemplo";
const LOCAL_PASSWORD = "EJEMPLO-ficticio-local-2026";
const open = (name: string) => openLocalStore(undefined, name);

async function dbNames(): Promise<string[]> {
  return (await indexedDB.databases()).map((d) => d.name ?? "");
}

/** A legacy database filled with the sample data; optional owner (Step 14) and local account. */
async function legacyDb(options: { name?: string; owner?: string; account?: boolean } = {}): Promise<Record<EntityName, Record<string, unknown>[]>> {
  const db = await open(options.name ?? LOCAL_DB_NAME);
  const { dataSet, files } = await samplePublication();
  await importPublication(db, dataSet, files);
  if (options.account) {
    const now = "2026-11-01T09:00:00-03:00";
    const id = "0193b000-0000-4000-8000-0000000000c1";
    await db.put("profiles", {
      id, username: LOCAL_USER, fullName: "Ana Ejemplo Ficticia", email: "", phone: "", country: "AR", region: "",
      secondaryCurrency: "USD", language: "es-AR", dateFormat: "dd/MM/yyyy", createdAt: now, updatedAt: now,
    } as never);
    await db.put("credentials", { userId: id, verifier: await createPasswordVerifier(LOCAL_PASSWORD), updatedAt: now, failedAttempts: 0, lockedUntil: null });
  }
  if (options.owner) await db.put("device", { key: "owner", userId: options.owner, profileId: "x", linkedAt: "2026-11-01T09:00:00-03:00", via: "migration" });
  const all = {} as Record<EntityName, Record<string, unknown>[]>;
  for (const e of ENTITY_NAMES) all[e] = (await db.getAll(e)) as Record<string, unknown>[];
  db.close();
  return all;
}

const total = (records: Record<EntityName, unknown[]>) => ENTITY_NAMES.reduce((n, e) => n + records[e].length, 0);
function serverCount(cloud: FakeCloud, userId: string): number {
  return ENTITY_NAMES.reduce((n, e) => n + cloud.records(userId, e).length, 0);
}

describe("legacy detection", () => {
  it("an empty browser has nothing to migrate", async () => {
    expect(await detectLegacy(ANA, open)).toEqual([]);
  });

  it("finds an unowned database (claimable, with counts) and the identity's own database (owned)", async () => {
    const local = await legacyDb({ account: true });
    const [claimable] = await detectLegacy(ANA, open);
    expect(claimable).toMatchObject({ dbName: LOCAL_DB_NAME, access: "claimable", localUsername: LOCAL_USER, recordCount: total(local), interrupted: false });
    expect(claimable!.counts.transactions).toBe(local.transactions.length);

    await legacyDb({ name: localDbNameFor(BRUNO), owner: BRUNO });
    const forBruno = await detectLegacy(BRUNO, open);
    expect(forBruno.map((s) => [s.dbName, s.access])).toEqual([
      [localDbNameFor(BRUNO), "owned"],
      [LOCAL_DB_NAME, "claimable"],
    ]);
  });

  it("never offers another identity's database, and respects 'these data are not mine'", async () => {
    await legacyDb({ owner: BRUNO });
    await legacyDb({ name: localDbNameFor(BRUNO), owner: BRUNO });
    expect(await detectLegacy(ANA, open)).toEqual([]); // Bruno's databases are invisible to Ana

    await indexedDB.deleteDatabase(LOCAL_DB_NAME);
    await legacyDb();
    expect(await detectLegacy(ANA, open)).toHaveLength(1);
    skipClaimableSource(ANA);
    expect(await detectLegacy(ANA, open)).toEqual([]);
    expect(await detectLegacy(BRUNO, open)).toHaveLength(2); // the choice is per identity
  });

  it("ownership of an unowned database is proven only with the local password, on the device", async () => {
    await legacyDb({ account: true });
    const db = await open(LOCAL_DB_NAME);
    await expect(verifyLegacyOwnership(db, { username: LOCAL_USER, password: LOCAL_PASSWORD })).resolves.toBeUndefined();
    await expect(verifyLegacyOwnership(db, { username: LOCAL_USER, password: "otra-frase-ficticia" })).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await expect(verifyLegacyOwnership(db, { username: "nadie", password: LOCAL_PASSWORD })).rejects.toMatchObject({ code: "AUTH_FAILED" });
    db.close();
  });
});

describe("successful migration", () => {
  it("transfers every record to the user's account — encrypted — verifies it, records the status, then deletes the local copy", async () => {
    const cloud = new FakeCloud();
    await provisionTestKeys(cloud, ANA);
    const local = await legacyDb({ account: true });
    const stages: string[] = [];
    const status = await migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open, { onProgress: (p) => stages.push(p.stage) });

    for (const e of ENTITY_NAMES) {
      const remote = new Map(cloud.records(ANA, e).map((r) => [String(r.id), r]));
      expect(remote.size).toBe(local[e].length);
      for (const r of local[e]) expect(sameRecord(e, r, remote.get(String(r.id)))).toBe(true);
    }
    expect([...new Set(stages)]).toEqual(["validating", "uploading", "verifying", "settings", "cleaning", "done"]);
    expect(status.counts.transactions).toBe(local.transactions.length);
    expect(readMigrationStatus(ANA)).toMatchObject({ userId: ANA, sources: [LOCAL_DB_NAME] });
    expect(await dbNames()).not.toContain(LOCAL_DB_NAME); // deleted only after verification
    expect(serverCount(cloud, BRUNO)).toBe(0); // nothing reached anyone else
    // Step 18: the server holds envelopes, never the text.
    for (const t of cloud.rawRecords(ANA, "transactions")) expect(String(t.description)).toMatch(/^enc:v1:A256GCM:k1:/);
    expect(JSON.stringify(cloud.rawRecords(ANA, "accounts"))).not.toContain("EJEMPLO");
    expect(cloud.user(ANA).profile).toMatchObject({ fullName: "Ana Ejemplo Ficticia", country: "AR", secondaryCurrency: "USD" });
  });

  it("financial integrity: amounts, currencies, conversion snapshots, dates and relationships are identical", async () => {
    const cloud = new FakeCloud();
    await provisionTestKeys(cloud, ANA);
    const local = await legacyDb();
    await migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open);
    const sum = (rows: Record<string, unknown>[], cur: string) =>
      rows.filter((t) => t.currency === cur && t.deletedAt == null).reduce((n, t) => n + Number(t.amount), 0);
    const remoteTx = cloud.records(ANA, "transactions");
    for (const cur of ["ARS", "USD"]) expect(sum(remoteTx, cur)).toBe(sum(local.transactions, cur));
    for (const t of local.transactions) {
      const r = remoteTx.find((x) => x.id === t.id)!;
      expect([r.amount, r.currency, r.date, r.accountId, r.categoryId, r.conversion]).toEqual([t.amount, t.currency, t.date, t.accountId, t.categoryId, t.conversion]);
    }
    expect(Number.isInteger(remoteTx[0]!.amount)).toBe(true); // minor units, no float drift
  });

  it("uploads in bounded batches", async () => {
    const cloud = new FakeCloud();
    await provisionTestKeys(cloud, ANA);
    await legacyDb();
    await migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open);
    for (const c of cloud.calls.filter((c) => c.op === "apply")) expect(c.count).toBeLessThanOrEqual(MIGRATION_BATCH);
  });
});

describe("failures, retries and duplicates", () => {
  it("a network failure keeps the local data intact and shows a clear error; retrying migrates without duplicates", async () => {
    const cloud = new FakeCloud();
    await provisionTestKeys(cloud, ANA);
    const local = await legacyDb();
    cloud.failNext = { code: "network", on: "apply" };
    await expect(migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open)).rejects.toMatchObject({ code: "NETWORK_UNAVAILABLE" });
    expect(await dbNames()).toContain(LOCAL_DB_NAME);
    expect(readMigrationStatus(ANA)).toBeNull();
    const [source] = await detectLegacy(ANA, open);
    expect(source!.recordCount).toBe(total(local));

    await migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open);
    expect(serverCount(cloud, ANA)).toBe(total(local));
  });

  it("an interruption after the upload (before verification) deletes nothing and is resumable without duplicates", async () => {
    const cloud = new FakeCloud();
    await provisionTestKeys(cloud, ANA);
    const local = await legacyDb();
    await expect(
      migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open, { afterUpload: async () => { throw new Error("tab closed"); } }),
    ).rejects.toThrow("tab closed");
    expect(serverCount(cloud, ANA)).toBe(total(local)); // uploaded…
    const [source] = await detectLegacy(ANA, open);
    expect(source).toMatchObject({ interrupted: true, recordCount: total(local) }); // …but nothing deleted

    await migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open);
    expect(serverCount(cloud, ANA)).toBe(total(local));
    expect(await dbNames()).not.toContain(LOCAL_DB_NAME);
  });

  it("migrating the same data twice (e.g. a restored copy) creates no duplicates", async () => {
    const cloud = new FakeCloud();
    await provisionTestKeys(cloud, ANA);
    const local = await legacyDb();
    await migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open);
    await legacyDb();
    await migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open);
    expect(serverCount(cloud, ANA)).toBe(total(local));
  });

  it("verification fails (and keeps the local copy) when a record could not be stored in this account", async () => {
    const cloud = new FakeCloud();
    await provisionTestKeys(cloud, ANA);
    // The same ids already belong to another user on the server (global primary keys).
    await legacyDb();
    await provisionTestKeys(cloud, BRUNO);
    await migrateLegacySource({ dbName: LOCAL_DB_NAME }, BRUNO, cloud.transport(BRUNO), open);
    await legacyDb();
    await provisionTestKeys(cloud, ANA);
    await expect(migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open)).rejects.toMatchObject({ code: "MIGRATION_BLOCKED" });
    expect(await dbNames()).toContain(LOCAL_DB_NAME);
    expect(readMigrationStatus(ANA)).toBeNull();
    expect(serverCount(cloud, ANA)).toBe(0); // Bruno's records were not taken over…
    expect(serverCount(cloud, BRUNO)).toBeGreaterThan(0); // …nor touched
  });

  it("never migrates another identity's database", async () => {
    const cloud = new FakeCloud();
    await provisionTestKeys(cloud, ANA);
    await legacyDb({ owner: BRUNO });
    await expect(migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open)).rejects.toMatchObject({ code: "IDENTITY_MISMATCH" });
    expect(cloud.calls).toEqual([]);
    expect(await dbNames()).toContain(LOCAL_DB_NAME);
  });

  it("an invalid local record blocks the migration before anything is sent", async () => {
    const cloud = new FakeCloud();
    await provisionTestKeys(cloud, ANA);
    await legacyDb();
    const db: LocalDb = await open(LOCAL_DB_NAME);
    const [t] = await db.getAll("transactions");
    await db.put("transactions", { ...t!, amount: -5 });
    db.close();
    await expect(migrateLegacySource({ dbName: LOCAL_DB_NAME }, ANA, cloud.transport(ANA), open)).rejects.toMatchObject({ code: "MIGRATION_BLOCKED" });
    expect(cloud.calls.filter((c) => c.op === "apply")).toEqual([]);
    expect(await dbNames()).toContain(LOCAL_DB_NAME);
  });
});

describe("local password verifier (kept only to prove ownership of legacy data)", () => {
  it("never stores the password; salts each verifier; verifies only the right password", async () => {
    const a = await createPasswordVerifier(LOCAL_PASSWORD);
    const b = await createPasswordVerifier(LOCAL_PASSWORD);
    expect(JSON.stringify(a)).not.toContain(LOCAL_PASSWORD);
    expect(a.salt).not.toBe(b.salt);
    expect(await verifyPassword(LOCAL_PASSWORD, a)).toBe(true);
    expect(await verifyPassword("otra-frase-ficticia", a)).toBe(false);
    expect(checkPassword("corta")).not.toBeNull();
  });
});
