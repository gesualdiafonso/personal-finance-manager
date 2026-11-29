import { describe, expect, it, vi } from "vitest";
import { asLocalDate } from "@/lib/formatting/date";
import { getLocalDb, mutate, resetLocalDb } from "@/hooks/use-local-data";
import { ENTITY_WRITE_ORDER } from "@/services/cloud/row-mapping";
import { configureDataTransport, currentSessionInfo, getSyncEngine, openDataSession, suspendDataSession, type CloudChange } from "@/services/cloud/data-session";
import { forgetKeys } from "@/services/sync/sync-crypto";
import { closeSyncDb } from "@/services/sync/sync-store";
import type { Input } from "@/services/repositories/repositories";
import { backoffDelay, BASE_BACKOFF_MS, MAX_BACKOFF_MS, MAX_RETRIES, PULL_OVERLAP_MS } from "@/services/sync/sync-engine";
import { open } from "@/services/sync/sync-crypto";
import { putQueued, readCache, userQueue } from "@/services/sync/sync-store";
import { FakeCloud } from "../helpers/fake-cloud";
import { provisionTestKeys, unlockTestKeys } from "../helpers/test-keys";
import { sampleId as ID, samplePublication } from "../helpers/sample-data";
import { rawIndexedDbText } from "../helpers/sync-inspect";

/**
 * Step 17 — the synchronization engine: encrypted offline queue, idempotent push, incremental
 * pull, retries with backoff, expired sessions, conflicts, multiple devices and users.
 * The server side is FakeCloud (it mirrors SQL 10/11; the real functions are tested against
 * PostgreSQL in database/tests/behaviour-11.sql). The queue and cache live in fake-indexeddb.
 * All data FICTITIOUS.
 */
const ANA = "0193b000-0000-4000-8000-00000000000a";
const BRUNO = "0193b000-0000-4000-8000-00000000000b";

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
  await cloud.seedLegacy(userId, changes); // rows from before Step 18 (in clear)
  return cloud;
}

/** Signs in on this "browser" (the queue and cache in IndexedDB are kept between sessions). */
async function signInAs(userId: string, cloud: FakeCloud) {
  await resetLocalDb();
  configureDataTransport(cloud.transport(userId));
  await provisionTestKeys(cloud, userId);
  const db = await openDataSession(userId);
  await engine().idle();
  return db;
}
const engine = () => getSyncEngine()!;
/** A page reload: memory is gone, IndexedDB (encrypted queue and cache) stays. */
async function reload(cloud: FakeCloud, userId: string) {
  await suspendDataSession();
  await closeSyncDb();
  forgetKeys();
  configureDataTransport(cloud.transport(userId));
  await unlockTestKeys(userId); // the device would unlock from its vault
  return openDataSession(userId);
}
const settle = async () => {
  await engine().sync("manual");
  await engine().idle();
};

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
const serverTx = (cloud: FakeCloud, id: string, user = ANA) => cloud.records(user, "transactions").find((t) => t.id === id);

describe("initial synchronization", () => {
  it("loads everything after sign-in, sets the cursor and keeps an encrypted cache for offline use", async () => {
    const cloud = await seededCloud(ANA);
    const db = await signInAs(ANA, cloud);
    expect(await db.count("transactions")).toBe(cloud.records(ANA, "transactions").length);
    expect(engine().getStatus()).toMatchObject({ state: "synced", pending: 0 });
    await engine().scheduleCacheSave();
    await engine().idle();
    const cache = await readCache(ANA);
    expect(cache?.cursor).toBeTruthy();
    const opened = await open<Record<string, unknown[]>>("cache", ANA, ANA, cache!.snapshot);
    expect(opened.transactions).toHaveLength(cloud.records(ANA, "transactions").length);
  });
});

describe("CREATE, UPDATE and DELETE while online", () => {
  it("each write is pushed with a unique operation id and lands on the server", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const created = await mutate((r) => r.transactions.create(expense()));
    const updated = await mutate((r) => r.transactions.update(created.id, { amount: 99, status: "cancelled" }, created.rev));
    await mutate((r) => r.transactions.delete(created.id, updated.rev));
    expect(serverTx(cloud, created.id)).toMatchObject({ amount: 99, rev: 3 });
    expect(serverTx(cloud, created.id)?.deletedAt).toBeTruthy(); // soft delete (tombstone row)
    expect(cloud.calls.filter((c) => c.op === "push")).toHaveLength(3);
    expect(cloud.operations.size).toBe(3);
    expect(await userQueue(ANA)).toEqual([]);
  });
});

describe("offline queue", () => {
  it("offline writes are applied locally, queued with the required metadata, encrypted, and sent on reconnection", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.offline = true;
    const created = await mutate((r) => r.transactions.create(expense({ description: "EJEMPLO-FICTICIO Offline" })));
    expect(await (await getLocalDb()).get("transactions", created.id)).toMatchObject({ amount: 123456 }); // usable offline
    expect(serverTx(cloud, created.id)).toBeUndefined();
    const [item] = await userQueue(ANA);
    expect(item).toMatchObject({ userId: ANA, entity: "transactions", entityId: created.id, kind: "insert", retryCount: 0, status: "pending" });
    expect(item!.opId).toMatch(/^[0-9a-f-]{36}$/);
    expect(item!.createdAt).toBeTruthy();
    expect(item).not.toHaveProperty("record"); // the payload is sealed
    const raw = await rawIndexedDbText();
    expect(raw).not.toContain("EJEMPLO-FICTICIO");
    expect(raw).not.toMatch(/access_token|refresh_token|eyJhbGci|service_role|password/i); // never credentials
    expect(engine().getStatus()).toMatchObject({ state: "offline", pending: 1 });

    // A second offline change to the same record keeps the order.
    await mutate((r) => r.transactions.update(created.id, { amount: 777 }, created.rev));
    expect(await userQueue(ANA)).toHaveLength(2);

    cloud.offline = false;
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(serverTx(cloud, created.id)).toMatchObject({ amount: 777, rev: 2 });
    expect(await userQueue(ANA)).toEqual([]);
    expect(engine().getStatus()).toMatchObject({ state: "synced", pending: 0 });
  });

  it("the queue survives a page reload and the app reopens offline from the encrypted cache with the pending change", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.offline = true;
    const created = await mutate((r) => r.transactions.create(expense({ amount: 4242 })));
    await engine().idle();
    // Reload while still offline.
    const db = await reload(cloud, ANA);
    expect(currentSessionInfo()?.source).toBe("cache");
    expect(await db.get("transactions", created.id)).toMatchObject({ amount: 4242 });
    expect(await db.count("accounts")).toBe(cloud.records(ANA, "accounts").length);
    expect(await userQueue(ANA)).toHaveLength(1);
    // Back online: sent once, then the copy follows the server.
    cloud.offline = false;
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(cloud.records(ANA, "transactions").filter((t) => t.id === created.id)).toHaveLength(1);
    expect(await userQueue(ANA)).toEqual([]);
  });

  it("without a cache, an offline start is a clear error (nothing stale invented)", async () => {
    const cloud = await seededCloud(ANA);
    cloud.offline = true;
    await resetLocalDb();
    configureDataTransport(cloud.transport(ANA));
    await provisionTestKeys(cloud, ANA);
    await expect(openDataSession(ANA)).rejects.toMatchObject({ code: "NETWORK_UNAVAILABLE" });
  });
});

describe("idempotency and interrupted synchronization", () => {
  it("a lost response is retried without creating a duplicate (the server recognises the operation id)", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const before = cloud.records(ANA, "transactions").length;
    cloud.loseNextResponse = true; // applied on the server, but the answer never arrives
    const created = await mutate((r) => r.transactions.create(expense()));
    expect(await userQueue(ANA)).toHaveLength(1); // the client cannot know → kept
    await settle();
    expect(cloud.records(ANA, "transactions")).toHaveLength(before + 1);
    expect(cloud.records(ANA, "transactions").filter((t) => t.id === created.id)).toHaveLength(1);
    expect(await userQueue(ANA)).toEqual([]);
  });

  it("repeated sync requests run one at a time and do not resend or corrupt anything", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.offline = true;
    for (let i = 0; i < 3; i++) await mutate((r) => r.transactions.create(expense({ amount: 1000 + i })));
    cloud.offline = false;
    const before = cloud.calls.filter((c) => c.op === "push").length;
    await Promise.all([engine().sync("a"), engine().sync("b"), engine().sync("c"), engine().sync("d")]);
    await engine().idle();
    const amounts = cloud.records(ANA, "transactions").map((t) => t.amount).filter((a) => Number(a) >= 1000 && Number(a) < 1003);
    expect(amounts.sort()).toEqual([1000, 1001, 1002]);
    expect(cloud.calls.filter((c) => c.op === "push").length - before).toBe(3); // one per queued group
  });

  it("an interrupted synchronization (tab closed mid-way) resumes at the next start without duplicates", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.offline = true;
    await mutate((r) => r.transactions.create(expense({ amount: 1 })));
    await mutate((r) => r.transactions.create(expense({ amount: 2 })));
    const queued = await userQueue(ANA);
    // The first group reached the server but the tab closed before the queue was updated.
    cloud.offline = false;
    const first = await open<{ record: Record<string, unknown> }>("op", ANA, queued[0]!.opId, queued[0]!.payload);
    await cloud.transport(ANA).push("otro-dispositivo", [{ operationId: queued[0]!.opId, entity: "transactions", kind: "insert", record: first.record, baseRev: null, createdAt: queued[0]!.createdAt }]);
    await reload(cloud, ANA); // next start
    await settle();
    expect(cloud.records(ANA, "transactions").filter((t) => t.amount === 1 || t.amount === 2)).toHaveLength(2);
    expect(await userQueue(ANA)).toEqual([]);
  });
});

describe("retries, backoff and permanent errors", () => {
  it("exponential backoff with jitter and a ceiling", () => {
    expect(backoffDelay(1, () => 0.5)).toBe(BASE_BACKOFF_MS);
    expect(backoffDelay(2, () => 0.5)).toBe(BASE_BACKOFF_MS * 2);
    expect(backoffDelay(4, () => 0.5)).toBe(BASE_BACKOFF_MS * 8);
    expect(backoffDelay(30, () => 0.5)).toBe(MAX_BACKOFF_MS);
    expect(backoffDelay(3, () => 0)).toBe(BASE_BACKOFF_MS * 4 * 0.8);
    expect(backoffDelay(3, () => 1)).toBe(BASE_BACKOFF_MS * 4 * 1.2);
  });

  it("a temporary server failure is retried later (not immediately), up to a limit; then it waits for the user", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.offline = true;
    const created = await mutate((r) => r.transactions.create(expense()));
    cloud.offline = false;
    cloud.failNext = { code: "unknown", on: "push" };
    await settle();
    let queue = await userQueue(ANA);
    expect(queue[0]).toMatchObject({ retryCount: 1, status: "pending", lastError: "unknown" });
    expect(queue[0]!.nextAttemptAt).toBeGreaterThan(Date.now());
    // Before the backoff elapses, a sync does not hammer the server.
    const pushes = cloud.calls.filter((c) => c.op === "push").length;
    await settle();
    expect(cloud.calls.filter((c) => c.op === "push").length).toBe(pushes);
    // The backoff elapsed: sent.
    await putQueued(queue.map((q) => ({ ...q, nextAttemptAt: 0 })));
    await settle();
    expect(serverTx(cloud, created.id)).toBeTruthy();

    // A server that keeps failing: after the limit the item waits for the user.
    cloud.offline = true;
    await mutate((r) => r.transactions.create(expense({ amount: 31 })));
    cloud.offline = false;
    queue = await userQueue(ANA);
    await putQueued(queue.map((q) => ({ ...q, retryCount: MAX_RETRIES - 1, nextAttemptAt: 0 })));
    cloud.failNext = { code: "unknown", on: "push" };
    await settle();
    expect((await userQueue(ANA))[0]).toMatchObject({ status: "failed", retryCount: MAX_RETRIES });
    expect(engine().getStatus().state).toBe("error");
    const after = cloud.calls.filter((c) => c.op === "push").length;
    await settle();
    expect(cloud.calls.filter((c) => c.op === "push").length).toBe(after); // not retried on its own
    await engine().retryFailed(); // …until the user asks
    await engine().idle();
    expect(await userQueue(ANA)).toEqual([]);
    expect(engine().getStatus().state).toBe("synced");
  });

  it("a permanent validation error is not retried and is kept for the user (never silently dropped)", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.offline = true;
    await mutate((r) => r.transactions.create(expense()));
    cloud.offline = false;
    cloud.failNext = { code: "rejected", on: "push" };
    await settle();
    expect((await userQueue(ANA))[0]).toMatchObject({ status: "failed", lastError: "rejected" });
    const pushes = cloud.calls.filter((c) => c.op === "push").length;
    await settle();
    expect(cloud.calls.filter((c) => c.op === "push").length).toBe(pushes);
    await engine().discardFailed();
    expect(await userQueue(ANA)).toEqual([]);
  });

});

describe("database not prepared (SQL 11 missing)", () => {
  it("changes stay queued with an error state, and are sent once the database is ready", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.failNext = { code: "not-installed", on: "push" };
    const created = await mutate((r) => r.transactions.create(expense()));
    expect(await userQueue(ANA)).toHaveLength(1);
    expect(engine().getStatus()).toMatchObject({ state: "error", lastError: "not-installed" });
    await engine().syncNow("manual");
    await engine().idle();
    expect(serverTx(cloud, created.id)).toBeTruthy();
    expect(engine().getStatus().state).toBe("synced");
  });
});

describe("expired sessions", () => {
  it("pauses, keeps the change safely queued, asks to sign in again, and resumes after", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const announced = vi.fn();
    window.addEventListener("aureon:session-expired", announced, { once: true });
    cloud.failNext = { code: "session-missing", on: "push" };
    const created = await mutate((r) => r.transactions.create(expense()));
    expect(announced).toHaveBeenCalled();
    expect(engine().getStatus().state).toBe("paused");
    expect(await userQueue(ANA)).toHaveLength(1);
    expect(await (await getLocalDb()).get("transactions", created.id)).toBeTruthy();
    // A new valid session (same user): the queue is sent.
    await signInAs(ANA, cloud);
    await settle();
    expect(serverTx(cloud, created.id)).toBeTruthy();
    expect(await userQueue(ANA)).toEqual([]);
  });
});

describe("conflicts", () => {
  it("the same record changed on two devices: detected, both versions kept, the server NOT overwritten; 'keep mine' re-applies on top", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const target = cloud.records(ANA, "transactions")[0]!;
    cloud.offline = true;
    await mutate((r) => r.transactions.update(String(target.id), { description: "EJEMPLO-FICTICIO Mía" }, Number(target.rev)));
    cloud.offline = false;
    await cloud.remoteUpdate(ANA, "transactions", String(target.id), { description: "EJEMPLO-FICTICIO Del otro dispositivo" });
    await settle();
    expect(serverTx(cloud, String(target.id))).toMatchObject({ description: "EJEMPLO-FICTICIO Del otro dispositivo" });
    expect(engine().getStatus()).toMatchObject({ state: "conflict", conflicts: 1 });
    const [conflict] = await engine().conflicts();
    expect(conflict!.items[0]).toMatchObject({ entity: "transactions", entityId: target.id });
    expect(conflict!.items[0]!.mine).toMatchObject({ description: "EJEMPLO-FICTICIO Mía" });
    expect(conflict!.items[0]!.server).toMatchObject({ description: "EJEMPLO-FICTICIO Del otro dispositivo" });

    await engine().resolveConflict(conflict!.groupId, "mine");
    await engine().idle();
    const remoteRev = Number(target.rev) + 1;
    expect(serverTx(cloud, String(target.id))).toMatchObject({ description: "EJEMPLO-FICTICIO Mía", rev: remoteRev + 1 });
    expect(await userQueue(ANA)).toEqual([]);
  });

  it("'keep the server version' drops only that change, explicitly, and shows the server's data", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const target = cloud.records(ANA, "transactions")[0]!;
    cloud.offline = true;
    await mutate((r) => r.transactions.update(String(target.id), { description: "EJEMPLO-FICTICIO Mía" }, Number(target.rev)));
    const other = await mutate((r) => r.transactions.create(expense({ amount: 555 }))); // unrelated: not blocked
    cloud.offline = false;
    await cloud.remoteUpdate(ANA, "transactions", String(target.id), { description: "EJEMPLO-FICTICIO Remota" });
    await settle();
    expect(serverTx(cloud, other.id)).toBeTruthy();
    const [conflict] = await engine().conflicts();
    await engine().resolveConflict(conflict!.groupId, "server");
    await engine().idle();
    expect(await (await getLocalDb()).get("transactions", String(target.id))).toMatchObject({ description: "EJEMPLO-FICTICIO Remota" });
    expect(await userQueue(ANA)).toEqual([]);
  });

  it("several queued changes to the same record follow the resolved revision", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const target = cloud.records(ANA, "transactions")[0]!;
    cloud.offline = true;
    const a = await mutate((r) => r.transactions.update(String(target.id), { description: "EJEMPLO-FICTICIO A" }, Number(target.rev)));
    await mutate((r) => r.transactions.update(String(target.id), { description: "EJEMPLO-FICTICIO B" }, a.rev));
    cloud.offline = false;
    await cloud.remoteUpdate(ANA, "transactions", String(target.id), { notes: "remota" });
    await settle();
    const [conflict] = await engine().conflicts();
    await engine().resolveConflict(conflict!.groupId, "mine");
    await engine().idle();
    expect(serverTx(cloud, String(target.id))).toMatchObject({ description: "EJEMPLO-FICTICIO B", rev: Number(target.rev) + 3 });
    expect(await userQueue(ANA)).toEqual([]);
  });

  it("an offline edit of a record deleted on another device is a conflict, not a silent resurrection", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const target = cloud.records(ANA, "transactions")[0]!;
    cloud.offline = true;
    await mutate((r) => r.transactions.update(String(target.id), { description: "EJEMPLO-FICTICIO Editada" }, Number(target.rev)));
    cloud.offline = false;
    await cloud.remoteUpdate(ANA, "transactions", String(target.id), { deletedAt: "2026-11-29T10:00:00-03:00" });
    await settle();
    expect(engine().getStatus().state).toBe("conflict");
    expect(serverTx(cloud, String(target.id))?.deletedAt).toBeTruthy();
    const [conflict] = await engine().conflicts();
    expect(conflict!.items[0]!.server).toMatchObject({ deletedAt: "2026-11-29T10:00:00-03:00" });
  });

  it("a record deleted (hard) on the server is not re-created by a stale queued creation", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const id = "0193c000-0000-7000-8000-00000000dead";
    const record = { ...cloud.records(ANA, "transactions")[0]!, id, rev: 1 };
    await cloud.transport(ANA).push("dev-1", [{ operationId: "0193c000-0000-7000-8000-0000000000e1", entity: "transactions", kind: "insert", record, baseRev: null, createdAt: "2026-11-29T10:00:00-03:00" }]);
    await cloud.transport(ANA).push("dev-1", [{ operationId: "0193c000-0000-7000-8000-0000000000e2", entity: "transactions", kind: "delete", record: { id }, baseRev: null, createdAt: "2026-11-29T10:00:00-03:00" }]);
    const r = await cloud.transport(ANA).push("dev-2", [{ operationId: "0193c000-0000-7000-8000-0000000000e3", entity: "transactions", kind: "insert", record, baseRev: null, createdAt: "2026-11-29T09:00:00-03:00" }]);
    expect(r).toMatchObject({ ok: true, applied: 0, tombstoned: 1 });
    expect(serverTx(cloud, id)).toBeUndefined();
  });
});

describe("multiple devices", () => {
  it("changes from another device arrive with an incremental pull (only what changed), and the views refresh", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const target = cloud.records(ANA, "transactions")[0]!;
    await new Promise((r) => setTimeout(r, 5));
    await cloud.remoteUpdate(ANA, "transactions", String(target.id), { description: "EJEMPLO-FICTICIO Desde el teléfono" });
    const reloaded = vi.fn();
    window.addEventListener("aureon:data-reloaded", reloaded, { once: true });
    const loads = cloud.calls.filter((c) => c.op === "load").length;
    document.dispatchEvent(new Event("visibilitychange")); // back to the foreground
    await engine().idle();
    await settle();
    expect(await (await getLocalDb()).get("transactions", String(target.id))).toMatchObject({ description: "EJEMPLO-FICTICIO Desde el teléfono" });
    expect(reloaded).toHaveBeenCalled();
    expect(cloud.calls.filter((c) => c.op === "load").length).toBe(loads); // no full download
    expect(cloud.calls.some((c) => c.op === "pull")).toBe(true);
  });

  it("a remote hard delete disappears locally; a remote soft delete shows as deleted", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const [t1, t2] = cloud.records(ANA, "transactions");
    await cloud.transport(ANA).push("telefono", [{ operationId: "0193c000-0000-7000-8000-0000000000f1", entity: "transactions", kind: "delete", record: { id: t1!.id }, baseRev: null, createdAt: "2026-11-29T10:00:00-03:00" }]);
    await cloud.remoteUpdate(ANA, "transactions", String(t2!.id), { deletedAt: "2026-11-29T10:00:00-03:00" });
    await settle();
    const db = await getLocalDb();
    expect(await db.get("transactions", String(t1!.id))).toBeUndefined();
    expect(await db.get("transactions", String(t2!.id))).toMatchObject({ deletedAt: "2026-11-29T10:00:00-03:00" });
  });

  it("many remote changes (more than a page) fall back to a full, paged reload", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.pullLimit = 1;
    for (const t of cloud.records(ANA, "transactions").slice(0, 3)) await cloud.remoteUpdate(ANA, "transactions", String(t.id), { notes: "masivo" });
    const loads = cloud.calls.filter((c) => c.op === "load").length;
    await settle();
    expect(cloud.calls.filter((c) => c.op === "load").length).toBe(loads + 1);
    const local = (await (await getLocalDb()).getAll("transactions")).filter((t) => t.notes === "masivo");
    expect(local).toHaveLength(3);
  });

  it("the pull asks with an overlap before the cursor (late commits are not missed)", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    const transport = cloud.transport(ANA);
    const seen: string[] = [];
    configureDataTransport({ ...transport, pull: (since) => (seen.push(since), transport.pull(since)) });
    await resetLocalDb();
    await unlockTestKeys(ANA);
    await openDataSession(ANA);
    const cursor = currentSessionInfo()!.loadedAt!;
    await settle();
    expect(new Date(cursor).getTime() - new Date(seen[0]!).getTime()).toBe(PULL_OVERLAP_MS);
  });
});

describe("user isolation, logout and the cache", () => {
  it("another user on the same browser never processes, decrypts or sees the previous user's queue or cache", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.offline = true;
    await mutate((r) => r.transactions.create(expense({ description: "EJEMPLO-FICTICIO De Ana" })));
    await engine().idle();
    const anaItem = (await userQueue(ANA))[0]!;
    cloud.offline = false;

    await signInAs(BRUNO, cloud);
    await settle();
    expect(await userQueue(BRUNO)).toEqual([]);
    expect(await userQueue(ANA)).toHaveLength(1); // untouched
    expect(cloud.records(BRUNO, "transactions")).toEqual([]);
    expect(cloud.records(ANA, "transactions").some((t) => t.description === "EJEMPLO-FICTICIO De Ana")).toBe(false); // not sent by Bruno
    await expect(open("op", BRUNO, anaItem.opId, anaItem.payload)).rejects.toBeTruthy(); // bound to Ana
    expect(await readCache(ANA)).toBeUndefined(); // Ana's cache went at her logout
    for (const e of ENTITY_WRITE_ORDER) expect(await (await getLocalDb()).count(e)).toBe(0);

    // Ana comes back: her change is sent.
    await signInAs(ANA, cloud);
    await settle();
    expect(cloud.records(ANA, "transactions").some((t) => t.description === "EJEMPLO-FICTICIO De Ana")).toBe(true);
  });

  it("a queued item with an owner that is not the session user is never processed", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.offline = true;
    await mutate((r) => r.transactions.create(expense()));
    const [item] = await userQueue(ANA);
    // Tampering: relabel Ana's item as Bruno's.
    await putQueued([{ ...item!, userId: BRUNO }]);
    cloud.offline = false;
    await signInAs(BRUNO, cloud);
    await settle();
    expect(cloud.records(BRUNO, "transactions")).toEqual([]); // the payload does not open for Bruno
    expect((await userQueue(BRUNO))[0]).toMatchObject({ status: "failed", lastError: "unreadable" });
  });

  it("the cache is refreshed after each successful sync and invalidated at logout", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    engine().scheduleCacheSave();
    await engine().idle();
    const first = await readCache(ANA);
    const target = cloud.records(ANA, "transactions")[0]!;
    await new Promise((r) => setTimeout(r, 5));
    await cloud.remoteUpdate(ANA, "transactions", String(target.id), { description: "EJEMPLO-FICTICIO Nueva" });
    await settle();
    const second = await readCache(ANA);
    expect(second!.savedAt >= first!.savedAt).toBe(true);
    const opened = await open<{ transactions: Record<string, unknown>[] }>("cache", ANA, ANA, second!.snapshot);
    expect(opened.transactions.find((t) => t.id === target.id)).toMatchObject({ description: "EJEMPLO-FICTICIO Nueva" });
    await resetLocalDb(); // logout
    configureDataTransport(cloud.transport(ANA));
    expect(await readCache(ANA)).toBeUndefined();
  });

  it("an altered queued payload is detected and never sent", async () => {
    const cloud = await seededCloud(ANA);
    await signInAs(ANA, cloud);
    cloud.offline = true;
    await mutate((r) => r.transactions.create(expense()));
    const [item] = await userQueue(ANA);
    const bytes = new Uint8Array(item!.payload.data.slice(0));
    bytes[0] = bytes[0]! ^ 0xff;
    await putQueued([{ ...item!, payload: { iv: item!.payload.iv, data: bytes.buffer } }]);
    cloud.offline = false;
    const pushes = cloud.calls.filter((c) => c.op === "push").length;
    await settle();
    expect(cloud.calls.filter((c) => c.op === "push").length).toBe(pushes);
    expect((await userQueue(ANA))[0]).toMatchObject({ status: "failed", lastError: "unreadable" });
  });
});
