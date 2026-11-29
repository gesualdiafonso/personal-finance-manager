import { describe, expect, it } from "vitest";
import { asLocalDate } from "@/lib/formatting/date";
import { getLocalDb, mutate, resetLocalDb } from "@/hooks/use-local-data";
import { ENTITY_WRITE_ORDER } from "@/services/cloud/row-mapping";
import { closeDataSession, configureDataTransport, currentSessionInfo, getSyncEngine, openDataSession, suspendDataSession, type CloudChange } from "@/services/cloud/data-session";
import { isSealed, plaintextFields, SENSITIVE_FIELDS } from "@/services/crypto/field-envelope";
import { migrateToEncryption, needsEncryptionMigration, readEncryptionMigration } from "@/services/crypto/encryption-migration";
import { peekKeyring } from "@/services/crypto/keyring";
import { forgetKeys } from "@/services/sync/sync-crypto";
import { closeSyncDb, userQueue } from "@/services/sync/sync-store";
import type { Input } from "@/services/repositories/repositories";
import type { EntityName } from "@/domain/schemas";
import { FakeCloud } from "../helpers/fake-cloud";
import { provisionTestKeys, unlockTestKeys } from "../helpers/test-keys";
import { sampleId as ID, samplePublication } from "../helpers/sample-data";
import { rawIndexedDbText } from "../helpers/sync-inspect";

/**
 * Step 18 — encrypted persistence end to end and the migration of data saved in clear before
 * Step 18: encrypt → update → verify (envelope present and decrypts to the app's value) →
 * status; interruption and re-runs without duplicates. Server = FakeCloud (mirrors SQL 10–12).
 * All data FICTITIOUS.
 */
const ANA = "0193b000-0000-4000-8000-0000000018c1";
const BRUNO = "0193b000-0000-4000-8000-0000000018d2";

async function legacyCloud(userId: string, cloud = new FakeCloud()): Promise<{ cloud: FakeCloud; total: number }> {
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
  cloud.seedLegacyProfile(userId, { fullName: "EJEMPLO-FICTICIO Ana Legado", phone: "+54 11 0000-0000" });
  return { cloud, total: changes.length };
}
async function signInAs(userId: string, cloud: FakeCloud) {
  await resetLocalDb();
  configureDataTransport(cloud.transport(userId));
  await provisionTestKeys(cloud, userId);
  const db = await openDataSession(userId);
  await getSyncEngine()!.idle();
  return db;
}
function plaintextLeft(cloud: FakeCloud, userId: string): number {
  return ENTITY_WRITE_ORDER.reduce((n, e) => n + cloud.rawRecords(userId, e).filter((r) => plaintextFields(e, r).length > 0).length, 0);
}
const count = (cloud: FakeCloud, userId: string) => ENTITY_WRITE_ORDER.reduce((n, e) => n + cloud.rawRecords(userId, e).length, 0);

const expense = (over: Partial<Input<"transactions">> = {}): Input<"transactions"> => ({
  type: "expense",
  description: "EJEMPLO-FICTICIO Compra cifrada",
  amount: 4321,
  currency: "ARS",
  categoryId: ID(3),
  accountId: ID(1),
  destinationAccountId: null,
  cardId: null,
  date: asLocalDate("2026-11-24"),
  status: "completed",
  notes: "EJEMPLO nota privada",
  billId: null,
  recurrenceId: null,
  ...over,
});

describe("encrypted persistence", () => {
  it("what reaches the cloud is envelopes for every sensitive field; the app reads plaintext", async () => {
    const { cloud } = await legacyCloud(ANA);
    await signInAs(ANA, cloud);
    const created = await mutate((r) => r.transactions.create(expense()));
    await getSyncEngine()!.idle();
    const raw = cloud.rawRecords(ANA, "transactions").find((r) => r.id === created.id)!;
    expect(isSealed(raw.description) && isSealed(raw.notes)).toBe(true);
    expect(raw.amount).toBe(4321); // amounts stay in clear (residual risk, documented)
    expect(JSON.stringify(cloud.rawRecords(ANA, "transactions"))).not.toContain("Compra cifrada");
    expect(await (await getLocalDb()).get("transactions", created.id)).toMatchObject({ description: "EJEMPLO-FICTICIO Compra cifrada" });
  });

  it("the offline queue holds only ciphertext, and the retried push sends the same ciphertext (idempotent)", async () => {
    const { cloud } = await legacyCloud(ANA);
    const pushed: string[] = [];
    const t = cloud.transport(ANA);
    const spy = { ...t, push: async (d: string, ops: Parameters<typeof t.push>[1]) => (pushed.push(JSON.stringify(ops)), t.push(d, ops)) };
    await resetLocalDb();
    configureDataTransport(spy);
    await provisionTestKeys(cloud, ANA);
    await openDataSession(ANA);
    await getSyncEngine()!.idle();
    cloud.offline = true;
    const created = await mutate((r) => r.transactions.create(expense({ description: "EJEMPLO-FICTICIO En cola" })));
    await getSyncEngine()!.idle();
    expect(await userQueue(ANA)).toHaveLength(1);
    expect(await rawIndexedDbText()).not.toContain("En cola"); // queue store encrypted at rest
    cloud.offline = false;
    cloud.loseNextResponse = true; // applied on the server, response lost → retried
    pushed.length = 0;
    await getSyncEngine()!.syncNow();
    await getSyncEngine()!.idle();
    await getSyncEngine()!.syncNow(); // the user taps "sync" again: backoff reset, retried
    await getSyncEngine()!.idle();
    expect(pushed.length).toBeGreaterThanOrEqual(2);
    expect(pushed[1]).toBe(pushed[0]); // same operation id, same envelopes
    expect(pushed[0]).toMatch(/enc:v1:A256GCM:k1:/);
    expect(pushed[0]).not.toContain("En cola");
    expect(cloud.rawRecords(ANA, "transactions").filter((r) => r.id === created.id)).toHaveLength(1);
  });

  it("another device of the same user decrypts it; another user never sees it", async () => {
    const { cloud } = await legacyCloud(ANA);
    await signInAs(ANA, cloud);
    const created = await mutate((r) => r.transactions.create(expense({ description: "EJEMPLO-FICTICIO Multi" })));
    await getSyncEngine()!.idle();
    await closeDataSession();
    await closeSyncDb();
    forgetKeys();
    indexedDB.deleteDatabase("aureon-sync"); // a different browser
    await resetLocalDb();
    configureDataTransport(cloud.transport(ANA));
    await unlockTestKeys(ANA);
    await openDataSession(ANA);
    expect(await (await getLocalDb()).get("transactions", created.id)).toMatchObject({ description: "EJEMPLO-FICTICIO Multi" });
    await closeDataSession();
    await signInAs(BRUNO, cloud);
    expect(await (await getLocalDb()).get("transactions", created.id)).toBeUndefined();
  });

  it("the server refuses sensitive text in clear on writes (no insecure fallback)", async () => {
    const { cloud } = await legacyCloud(ANA);
    await signInAs(ANA, cloud);
    const t = cloud.transport(ANA);
    const r = await t.apply([{ entity: "accounts", kind: "insert", record: { ...cloud.records(ANA, "accounts")[0], id: ID(900), name: "EJEMPLO en claro", institution: null, rev: 1 } as never, baseRev: null }]);
    expect(r).toMatchObject({ ok: false });
  });

  it("logout locks the keys in memory; nothing decrypts afterwards", async () => {
    const { cloud } = await legacyCloud(ANA);
    await signInAs(ANA, cloud);
    expect(peekKeyring()?.userId).toBe(ANA);
    await closeDataSession();
    expect(peekKeyring()).toBeNull();
  });
});

describe("legacy plaintext migration (steps 1–10)", () => {
  it("inventories, encrypts, updates, verifies and reports; every row ends sealed and readable, no duplicates", async () => {
    const { cloud, total } = await legacyCloud(ANA);
    await signInAs(ANA, cloud);
    expect(needsEncryptionMigration()).toBe(true);
    const inventory = currentSessionInfo()!.plaintext;
    const listed = Object.values(inventory.records).reduce((n, ids) => n + (ids?.length ?? 0), 0);
    expect(listed).toBeGreaterThan(0);
    expect(inventory.profile).toBe(true);
    const db = await getLocalDb();
    const snap = async (): Promise<Record<string, Record<string, unknown>[]>> => Object.fromEntries(await Promise.all((["accounts", "transactions", "goals"] as EntityName[]).map(async (e) => [e, (await db.getAll(e)) as Record<string, unknown>[]])));
    const before = await snap();
    const stages = new Set<string>();
    const status = await migrateToEncryption(ANA, cloud.transport(ANA), (p) => stages.add(p.stage));
    expect(status).toMatchObject({ state: "done", total: listed + 1, encrypted: listed + 1 });
    expect([...stages]).toEqual(["encrypting", "verifying", "done"]);
    expect(readEncryptionMigration(ANA)).toMatchObject({ state: "done" });
    expect(JSON.stringify(readEncryptionMigration(ANA))).not.toMatch(/EJEMPLO/); // counts only
    expect(plaintextLeft(cloud, ANA)).toBe(0);
    expect(count(cloud, ANA)).toBe(total); // no duplicates
    expect(isSealed(cloud.user(ANA).rawProfile.fullName)).toBe(true);
    expect(cloud.calls.some((c) => c.op === "scrub-name")).toBe(true);
    const after = await snap();
    for (const e of ["accounts", "transactions", "goals"] as EntityName[]) {
      for (const r of after[e]!) {
        const b = before[e]!.find((x) => x.id === r.id)!;
        for (const f of SENSITIVE_FIELDS[e]) expect(r[f]).toEqual(b[f]); // same plaintext values in the app
      }
    }
    expect(needsEncryptionMigration()).toBe(false);
  });

  it("interrupted (network lost mid-way): nothing is lost or duplicated, it reports partial and the re-run finishes", async () => {
    const { cloud, total } = await legacyCloud(ANA);
    await signInAs(ANA, cloud);
    const t = cloud.transport(ANA);
    let fetches = 0;
    const fetchRecords = t.fetchRecords.bind(t);
    const broken = { ...t, fetchRecords: async (e: EntityName, ids: string[]) => (++fetches === 2 ? { ok: false as const, code: "network" as const } : fetchRecords(e, ids)) };
    await expect(migrateToEncryption(ANA, broken)).rejects.toThrow();
    expect(count(cloud, ANA)).toBe(total);
    // A reload: the inventory is recomputed from what the server holds
    await suspendDataSession();
    await closeSyncDb();
    forgetKeys();
    configureDataTransport(t);
    await unlockTestKeys(ANA);
    await openDataSession(ANA);
    await getSyncEngine()!.idle();
    const status = await migrateToEncryption(ANA, t);
    expect(status.state).toBe("done");
    expect(plaintextLeft(cloud, ANA)).toBe(0);
    expect(count(cloud, ANA)).toBe(total);
    // and a third run has nothing to do
    await suspendDataSession();
    await closeSyncDb();
    forgetKeys();
    configureDataTransport(t);
    await unlockTestKeys(ANA);
    await openDataSession(ANA);
    expect(needsEncryptionMigration()).toBe(false);
  });

  it("a row changed on another device meanwhile is not overwritten (conflict), and is retried later", async () => {
    const { cloud } = await legacyCloud(ANA);
    await signInAs(ANA, cloud);
    const id = cloud.rawRecords(ANA, "accounts")[0]!.id as string;
    await cloud.remoteUpdate(ANA, "accounts", id, { name: "EJEMPLO-FICTICIO Cambiada en otro equipo" });
    await migrateToEncryption(ANA, cloud.transport(ANA)).catch(() => undefined);
    const remote = cloud.records(ANA, "accounts").find((r) => r.id === id)!;
    expect(remote.name).toBe("EJEMPLO-FICTICIO Cambiada en otro equipo"); // the newer value survives
    await getSyncEngine()!.idle();
  });
});
