import { describe, expect, it } from "vitest";
import { asLocalDate } from "@/lib/formatting/date";
import { ENTITY_NAMES, type EntityName } from "@/domain/schemas";
import { getLocalDb, mutate, resetLocalDb } from "@/hooks/use-local-data";
import { ENTITY_WRITE_ORDER, recordToRow, rowToRecord, sameRecord } from "@/services/cloud/row-mapping";
import {
  closeDataSession,
  configureDataTransport,
  currentSessionInfo,
  getSessionDb,
  MAX_CHANGES_PER_CALL,
  openDataSession,
  type CloudChange,
} from "@/services/cloud/data-session";
import type { Input } from "@/services/repositories/repositories";
import { FakeCloud, TEST_USER_ID } from "../helpers/fake-cloud";
import { sampleId as ID, samplePublication } from "../helpers/sample-data";

/**
 * Step 16 — the data layer: Supabase (here FakeCloud) is the single source of truth; the
 * browser keeps only an in-memory working copy of the signed-in user, never persisted.
 * All data FICTITIOUS.
 */
const ANA = "0193b000-0000-4000-8000-00000000000a";
const BRUNO = "0193b000-0000-4000-8000-00000000000b";

async function sampleRecords(): Promise<Record<EntityName, Record<string, unknown>[]>> {
  const { dataSet } = await samplePublication();
  return {
    accounts: dataSet.accounts,
    categories: dataSet.categories,
    cards: dataSet.cards,
    bills: dataSet.bills,
    recurrences: dataSet.recurrences,
    budgets: Object.values(dataSet.budgets).flat(),
    transactions: Object.values(dataSet.transactions).flat(),
    goals: dataSet.goals,
    goalContributions: dataSet.goalContributions,
  } as unknown as Record<EntityName, Record<string, unknown>[]>;
}

/** A server account holding the sample data for `userId`. */
async function seededCloud(userId: string, cloud = new FakeCloud()): Promise<FakeCloud> {
  const records = await sampleRecords();
  const changes: CloudChange[] = ENTITY_WRITE_ORDER.flatMap((entity) => records[entity].map((record) => ({ entity, kind: "insert" as const, record, baseRev: null })));
  const result = await cloud.transport(userId).apply(changes);
  if (!result.ok) throw new Error(`seed failed: ${result.code}`);
  return cloud;
}

async function signInAs(userId: string, cloud: FakeCloud) {
  await resetLocalDb();
  configureDataTransport(cloud.transport(userId));
  return openDataSession(userId);
}

const expense = (over: Partial<Input<"transactions">> = {}): Input<"transactions"> => ({
  type: "expense",
  description: "EJEMPLO-FICTICIO Compra",
  amount: 123456,
  currency: "ARS",
  categoryId: ID(3),
  accountId: ID(1),
  destinationAccountId: null,
  cardId: null,
  date: asLocalDate("2026-11-24"),
  status: "completed",
  notes: null,
  billId: null,
  recurrenceId: null,
  ...over,
});

describe("CRUD through the data layer", () => {
  it("create, update and delete reach the server; the working copy matches it", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const created = await mutate((repos) => repos.transactions.create(expense()));
    expect(cloud.records(ANA, "transactions").find((t) => t.id === created.id)).toMatchObject({ amount: 123456, rev: 1 });

    const updated = await mutate((repos) => repos.transactions.update(created.id, { amount: 99, status: "cancelled" }, created.rev));
    expect(cloud.records(ANA, "transactions").find((t) => t.id === created.id)).toMatchObject({ amount: 99, status: "cancelled", rev: 2 });
    expect(updated.rev).toBe(2);

    await mutate((repos) => repos.transactions.delete(created.id, updated.rev));
    const remote = cloud.records(ANA, "transactions").find((t) => t.id === created.id);
    expect(remote?.deletedAt ?? null).not.toBeNull(); // soft delete, as before
    const local = await (await getLocalDb()).get("transactions", created.id);
    expect(sameRecord("transactions", local, remote)).toBe(true);
  });

  it("an invalid record is refused before it is sent; nothing changes anywhere", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const before = cloud.records(ANA, "transactions").length;
    const calls = cloud.calls.length;
    await expect(mutate((repos) => repos.transactions.create(expense({ notes: "tarjeta 4111 1111 1111 1111" })))).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(cloud.records(ANA, "transactions")).toHaveLength(before);
    expect(cloud.calls.length).toBe(calls);
  });

  it("large commits are split into bounded calls", async () => {
    const cloud = new FakeCloud();
    await signInAs(ANA, cloud);
    const records = await sampleRecords();
    await mutate(async (_repos, db) => {
      const tx = db.transaction([...ENTITY_WRITE_ORDER], "readwrite");
      for (const e of ENTITY_WRITE_ORDER) for (const r of records[e]) await tx.objectStore(e).put(r as never);
      await tx.done;
    });
    for (const c of cloud.calls.filter((c) => c.op === "apply")) expect(c.count).toBeLessThanOrEqual(MAX_CHANGES_PER_CALL);
    expect(cloud.records(ANA, "transactions")).toHaveLength(records.transactions.length);
  });
});

describe("user isolation and the in-memory cache", () => {
  it("each user sees only their own records; switching user drops the previous copy", async () => {
    const cloud = await seededCloud(ANA);
    const anaDb = await signInAs(ANA, cloud);
    expect(await anaDb.count("transactions")).toBeGreaterThan(0);

    const brunoDb = await signInAs(BRUNO, cloud);
    expect(currentSessionInfo()?.userId).toBe(BRUNO);
    for (const e of ENTITY_NAMES) expect(await brunoDb.count(e)).toBe(0);
    await expect(anaDb.count("transactions")).rejects.toBeTruthy(); // Ana's copy was wiped

    await mutate((repos) => repos.accounts.create({ name: "EJEMPLO-FICTICIO Bruno", institution: null, accountType: "cash", currency: "ARS", initialBalance: 0, openingDate: null, status: "active" }));
    expect(cloud.records(BRUNO, "accounts")).toHaveLength(1);
    expect(cloud.records(ANA, "accounts").some((a) => a.name === "EJEMPLO-FICTICIO Bruno")).toBe(false);
  });

  it("logout clears the working copy: no data access without a session", async () => {
    const cloud = await seededCloud(ANA);
    const db = await signInAs(ANA, cloud);
    closeDataSession();
    await expect(getSessionDb()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(getLocalDb()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(db.count("transactions")).rejects.toBeTruthy();
  });

  it("nothing financial is persisted in the browser (no IndexedDB database, nothing in Web Storage)", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    await mutate((repos) => repos.transactions.create(expense({ description: "EJEMPLO-FICTICIO Marcador" })));
    expect(await indexedDB.databases()).toEqual([]);
    const stored = [...Object.entries(window.localStorage), ...Object.entries(window.sessionStorage)].map(([k, v]) => `${k}=${v}`).join("\n");
    expect(stored).not.toContain("EJEMPLO-FICTICIO");
    expect(Object.keys(window.localStorage)).toEqual(["aureon.device-id"]);
  });
});

describe("network failures, expired sessions and conflicts", () => {
  it("a failed write is not applied locally and reports NETWORK_UNAVAILABLE", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const before = await (await getLocalDb()).count("transactions");
    cloud.offline = true;
    await expect(mutate((repos) => repos.transactions.create(expense()))).rejects.toMatchObject({ code: "NETWORK_UNAVAILABLE" });
    expect(await (await getLocalDb()).count("transactions")).toBe(before);
    cloud.offline = false;
    await mutate((repos) => repos.transactions.create(expense()));
    expect(await (await getLocalDb()).count("transactions")).toBe(before + 1);
  });

  it("a failed initial load is an error state; the next attempt retries", async () => {
    const cloud = await seededCloud(ANA);
    cloud.offline = true;
    await expect(signInAs(ANA, cloud)).rejects.toMatchObject({ code: "NETWORK_UNAVAILABLE" });
    await expect(getLocalDb()).rejects.toMatchObject({ code: "NETWORK_UNAVAILABLE" });
    cloud.offline = false;
    expect(await (await openDataSession(ANA)).count("transactions")).toBeGreaterThan(0);
  });

  it("an expired session is reported and announced to the app", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    let announced = false;
    window.addEventListener("aureon:session-expired", () => (announced = true), { once: true });
    cloud.failNext = { code: "session-missing", on: "apply" };
    await expect(mutate((repos) => repos.transactions.create(expense()))).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(announced).toBe(true);
  });

  it("a stale revision is a conflict: never overwritten silently, and the copy reloads", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const created = await mutate((repos) => repos.transactions.create(expense()));
    // Another device changes the record on the server.
    const other = cloud.records(ANA, "transactions").find((t) => t.id === created.id)!;
    await cloud.transport(ANA).apply([{ entity: "transactions", kind: "update", record: { ...other, amount: 777, rev: 2 }, baseRev: 1 }]);

    await expect(mutate((repos) => repos.transactions.update(created.id, { amount: 5 }, created.rev))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(cloud.records(ANA, "transactions").find((t) => t.id === created.id)).toMatchObject({ amount: 777 });
    await new Promise((r) => setTimeout(r, 20));
    expect(await (await getLocalDb()).get("transactions", created.id)).toMatchObject({ amount: 777, rev: 2 });
  });
});

describe("financial data integrity (row mapping)", () => {
  it("every sample record survives record → row → record unchanged (amounts, currencies, conversions, dates)", async () => {
    const records = await sampleRecords();
    for (const e of ENTITY_WRITE_ORDER) {
      for (const r of records[e]) {
        const row = recordToRow(e, r as never);
        expect(row).not.toHaveProperty("user_id"); // the client never sets the owner (the server uses auth.uid())
        const back = rowToRecord(e, JSON.parse(JSON.stringify(row)));
        expect(sameRecord(e, r, back)).toBe(true);
      }
    }
  });

  it("balances computed from the cloud copy equal those from the original data", async () => {
    const cloud = await seededCloud(TEST_USER_ID);
    await signInAs(TEST_USER_ID, cloud);
    const records = await sampleRecords();
    const sum = (rows: Record<string, unknown>[]) => rows.filter((t) => t.deletedAt == null).reduce((n, t) => n + Number(t.amount) * (t.type === "income" ? 1 : -1), 0);
    const local = (await (await getLocalDb()).getAll("transactions")) as unknown as Record<string, unknown>[];
    expect(sum(local)).toBe(sum(records.transactions));
  });
});
