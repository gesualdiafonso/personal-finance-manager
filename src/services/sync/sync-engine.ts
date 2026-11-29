import type { UserProfile } from "@/domain/profile";
import type { EntityName, FinancialSettings } from "@/domain/schemas";
import { uuidv7 } from "@/domain/ids";
import { AppError } from "@/lib/errors/app-error";
import type { MemoryDb } from "@/services/storage/memory-db";
import { ENTITY_WRITE_ORDER } from "@/services/cloud/row-mapping";
import {
  call,
  classifyFailure,
  cloudFailure,
  DATA_RELOADED_EVENT,
  MAX_CHANGES_PER_CALL,
  SESSION_EXPIRED_EVENT,
  type CloudChange,
  type DataErrorCode,
  type DataTransport,
  type PreferencesPayload,
  type PullPayload,
  type SyncOperation,
} from "@/services/cloud/transport";
import { open, seal } from "./sync-crypto";
import { getKeyring } from "@/services/crypto/keyring";
import { plaintextFields } from "@/services/crypto/field-envelope";
import { deleteQueued, putQueued, readMeta, userQueue, writeCache, writeMeta, type QueuedOperation } from "./sync-store";

/**
 * The synchronization engine (Step 17) — one per signed-in session.
 *
 *   write ─▶ onCommit ─▶ submit ──online, queue empty──▶ push (idempotent) ─▶ applied in memory
 *                          │                              └─ network / server down / session
 *                          └─ offline or queue not empty ──▶ encrypted queue ─▶ applied in memory
 *   triggers: start · back online · foreground · after a change · manual · another tab · a slow
 *             timer only while visible ─▶ sync() = flush queue (FIFO, backoff) + incremental pull
 *
 * Supabase stays authoritative: pulled rows replace local ones (except records with pending
 * operations, which are re-applied on top), conflicts are never resolved silently, and nothing
 * here is a second database — the queue holds only what has not been confirmed yet.
 */

export type SyncState = "synced" | "syncing" | "offline" | "pending" | "error" | "conflict" | "paused";
export interface SyncStatus {
  state: SyncState;
  pending: number;
  failed: number;
  conflicts: number;
  lastSyncAt: string | null;
  lastError: DataErrorCode | null;
  online: boolean;
}
export interface ConflictView {
  groupId: string;
  createdAt: string;
  items: { entity: EntityName | "preferences"; entityId: string; kind: string; mine: Record<string, unknown> | null; server: Record<string, unknown> | null }[];
}

export const MAX_RETRIES = 8;
export const BASE_BACKOFF_MS = 2_000;
export const MAX_BACKOFF_MS = 5 * 60_000;
/** Pull overlap: rows written in a transaction that committed after our cursor are not missed. */
export const PULL_OVERLAP_MS = 5 * 60_000;
/** Light check for other devices' changes, only while the app is visible and online. */
export const VISIBLE_PULL_INTERVAL_MS = 2 * 60_000;
const FOREGROUND_MIN_GAP_MS = 10_000;
const CHANNEL = "aureon-sync";

export function backoffDelay(retryCount: number, random: () => number = Math.random): number {
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, retryCount - 1));
  return Math.round(exp * (0.8 + 0.4 * random())); // ±20% jitter: devices don't retry in lockstep
}

let seqCounter = 0;
function nextSeq(): number {
  seqCounter = (seqCounter + 1) % 1000;
  return Date.now() * 1000 + seqCounter;
}

interface OpPayload {
  record?: Record<string, unknown>;
  baseRev?: number | null;
  preferences?: PreferencesPayload;
}

const key = (entity: string, id: string) => `${entity}:${id}`;

export interface EngineHooks {
  /** The session's working copy (null once the session is closed). */
  db(): MemoryDb | null;
  /** The pull reported more changes than a page: reload everything (paged), then overlay. */
  fullReload(): Promise<void>;
  deviceId(): string;
}

export class SyncEngine {
  readonly userId: string;
  private readonly transport: DataTransport;
  private readonly hooks: EngineHooks;
  private status: SyncStatus = { state: "synced", pending: 0, failed: 0, conflicts: 0, lastSyncAt: null, lastError: null, online: true };
  private readonly listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  private again = false;
  private wantPull = false;
  private paused = false;
  private reachable = true;
  private stopped = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private cacheSaving = false;
  private cacheDirty = false;
  private cacheWrite: Promise<void> = Promise.resolve();
  private lastForeground = 0;
  private channel: BroadcastChannel | null = null;
  private readonly cleanups: (() => void)[] = [];
  private queueCount = 0;

  constructor(userId: string, transport: DataTransport, hooks: EngineHooks) {
    this.userId = userId;
    this.transport = transport;
    this.hooks = hooks;
  }

  /* ------------------------------------------------------------------ lifecycle & status */

  async start(options: { offline?: boolean } = {}): Promise<void> {
    if (options.offline) this.reachable = false;
    const meta = await readMeta(this.userId).catch(() => null);
    this.status.lastSyncAt = meta?.lastSyncAt ?? null;
    await this.recount();
    if (typeof window === "undefined") return;
    const onOnline = () => void this.syncNow("online");
    const onOffline = () => this.update();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - this.lastForeground < FOREGROUND_MIN_GAP_MS) return;
      this.lastForeground = Date.now();
      void this.sync("foreground");
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("visibilitychange", onVisible);
    this.cleanups.push(() => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("visibilitychange", onVisible);
    });
    if (typeof BroadcastChannel !== "undefined") {
      this.channel = new BroadcastChannel(CHANNEL);
      this.channel.addEventListener("message", (e: MessageEvent<{ userId?: string }>) => {
        // Another tab of this browser synced or queued something for this same user.
        if (e.data?.userId === this.userId) void this.sync("tab");
      });
    }
    this.intervalTimer = setInterval(() => {
      if (document.visibilityState === "visible" && this.isOnline()) void this.sync("interval");
    }, VISIBLE_PULL_INTERVAL_MS);
  }

  stop(): void {
    this.stopped = true;
    for (const c of this.cleanups.splice(0)) c();
    this.channel?.close();
    this.channel = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.listeners.clear();
  }

  getStatus(): SyncStatus {
    return this.status;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private isOnline(): boolean {
    const nav = typeof navigator !== "undefined" ? navigator.onLine !== false : true;
    return nav && this.reachable;
  }

  private update(patch: Partial<SyncStatus> = {}): void {
    const s = { ...this.status, ...patch, online: this.isOnline() };
    s.state = this.paused
      ? "paused"
      : this.running
        ? "syncing"
        : !s.online
          ? "offline"
          : s.conflicts > 0
            ? "conflict"
            : s.failed > 0 || s.lastError
              ? "error"
              : s.pending > 0
                ? "pending"
                : "synced";
    this.status = s;
    for (const l of this.listeners) l();
  }

  private async recount(): Promise<QueuedOperation[]> {
    const items = await userQueue(this.userId).catch(() => [] as QueuedOperation[]);
    this.queueCount = items.length;
    const groups = (status: string) => new Set(items.filter((i) => i.status === status).map((i) => i.groupId)).size;
    this.update({ pending: items.filter((i) => i.status === "pending").length, failed: groups("failed"), conflicts: groups("conflict") });
    return items;
  }

  /**
   * Connectivity is back, or the user pressed "Sincronizar": pending operations waiting for a
   * backoff are attempted now (failed ones still need "Reintentar").
   */
  async syncNow(reason: string = "manual"): Promise<void> {
    this.reachable = true;
    const queue = await userQueue(this.userId).catch(() => [] as QueuedOperation[]);
    const waiting = queue.filter((q) => q.status === "pending" && q.nextAttemptAt > Date.now());
    if (waiting.length > 0) await putQueued(waiting.map((q) => ({ ...q, nextAttemptAt: 0 })));
    await this.sync(reason);
  }

  /** The user signed in again: a session pause (expired) ends. */
  resume(): void {
    this.paused = false;
    void this.sync("resume");
  }

  /* ------------------------------------------------------------------ writes */

  /**
   * Called by the working copy's onCommit (inside the write): sends the change now when
   * possible, otherwise keeps it in the encrypted queue. Resolving = the change is safe
   * (on the server or queued) and may be applied in memory. Rejecting = refused (validation,
   * conflict while online): nothing is applied.
   */
  async submit(changes: CloudChange[], preferences: PreferencesPayload | null): Promise<void> {
    const now = new Date().toISOString();
    const groupId = uuidv7();
    // Step 18: sensitive fields are encrypted ONCE, here, before the change goes anywhere (the
    // server, or the queue): every retry sends the same ciphertext under the same operation id.
    const keyring = getKeyring(this.userId);
    const ops: (SyncOperation & { prefs?: undefined })[] = [];
    for (const c of changes) {
      ops.push({
        operationId: uuidv7(),
        entity: c.entity,
        kind: c.kind === "insert_if_absent" ? "insert" : c.kind,
        record: c.kind === "delete" ? c.record : await keyring.sealRecord(c.entity, c.record),
        baseRev: c.kind === "update" ? c.baseRev : null,
        createdAt: now,
      });
    }
    if (preferences?.profile) preferences = { ...preferences, profile: await keyring.sealProfileFields(this.userId, preferences.profile) };
    if (ops.length === 0 && !preferences) return;

    if (this.paused || this.queueCount > 0 || !this.isOnline()) {
      await this.enqueue(groupId, ops, preferences, now);
      this.afterQueued();
      return;
    }
    if (ops.length > 0) {
      const failure = await this.pushOps(ops);
      if (failure) {
        const cls = classifyFailure(failure);
        if (cls === "conflict" || cls === "permanent") throw cloudFailure({ code: failure });
        // transient / auth / not-ready: the change is kept safe in the queue (never lost).
        await this.enqueue(groupId, ops, preferences, now);
        this.noteFailure(failure);
        this.afterQueued(cls === "transient");
        return;
      }
    }
    if (preferences) {
      const r = await call(() => this.transport.savePreferences(preferences));
      if (!r.ok) {
        const cls = classifyFailure(r.code);
        if (cls === "permanent" || cls === "conflict") throw cloudFailure(r);
        await this.enqueue(groupId, [], preferences, now);
        this.noteFailure(r.code);
        this.afterQueued(cls === "transient");
        return;
      }
    }
    this.reachable = true;
    this.update({ lastError: null, lastSyncAt: new Date().toISOString() });
    this.scheduleCacheSave();
    this.broadcast();
  }

  /** `retrySoon`: false when an immediate retry would fail the same way (database not ready). */
  private afterQueued(retrySoon = true): void {
    this.broadcast();
    this.scheduleCacheSave();
    if (retrySoon && this.isOnline() && !this.paused) void this.sync("queued");
  }

  private async enqueue(groupId: string, ops: SyncOperation[], preferences: PreferencesPayload | null, createdAt: string): Promise<void> {
    const items: QueuedOperation[] = [];
    for (const op of ops) {
      items.push({
        opId: op.operationId,
        userId: this.userId,
        groupId,
        seq: nextSeq(),
        entity: op.entity,
        entityId: String(op.record.id),
        kind: op.kind,
        createdAt,
        retryCount: 0,
        status: "pending",
        nextAttemptAt: 0,
        lastError: null,
        payload: await seal("op", this.userId, op.operationId, { record: op.record, baseRev: op.baseRev } satisfies OpPayload),
      });
    }
    if (preferences) {
      const opId = uuidv7();
      items.push({
        opId,
        userId: this.userId,
        groupId,
        seq: nextSeq(),
        entity: "preferences",
        entityId: this.userId,
        kind: "preferences",
        createdAt,
        retryCount: 0,
        status: "pending",
        nextAttemptAt: 0,
        lastError: null,
        payload: await seal("op", this.userId, opId, { preferences } satisfies OpPayload),
      });
    }
    await putQueued(items);
    await this.recount();
  }

  /** One push per ≤1000 operations; null = all applied (or already applied: idempotent). */
  private async pushOps(ops: SyncOperation[]): Promise<DataErrorCode | null> {
    for (let i = 0; i < ops.length; i += MAX_CHANGES_PER_CALL) {
      const r = await call(() => this.transport.push(this.hooks.deviceId(), ops.slice(i, i + MAX_CHANGES_PER_CALL)));
      if (!r.ok) return r.code;
    }
    return null;
  }

  private noteFailure(code: DataErrorCode): void {
    const cls = classifyFailure(code);
    if (code === "network") this.reachable = false;
    if (cls === "auth") this.pauseForAuth();
    this.update({ lastError: cls === "transient" ? null : code });
  }

  private pauseForAuth(): void {
    if (this.paused) return;
    this.paused = true;
    this.update();
    if (typeof window !== "undefined") window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
  }

  /* ------------------------------------------------------------------ sync = flush + pull */

  /** Runs one synchronization (never two at once; a request during a run schedules one more). */
  sync(reason: string = "manual"): Promise<void> {
    if (this.stopped) return Promise.resolve();
    // "queued" only needs the queue flushed; every other trigger also wants remote changes.
    if (reason !== "queued") this.wantPull = true;
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      await Promise.resolve(); // `running` is set: the status shows "syncing"
      this.update();
      try {
        do {
          this.again = false;
          await this.withLock(async () => {
            const applied = await this.flush();
            if (this.paused || this.stopped) return;
            if (applied || this.wantPull) {
              this.wantPull = false;
              await this.pull();
            }
          });
        } while (this.again && !this.stopped && !this.paused);
      } finally {
        this.running = null;
        await this.recount();
      }
    })();
    return this.running;
  }

  private async withLock(work: () => Promise<void>): Promise<void> {
    const locks = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
    if (!locks) return work();
    // One flush per user across the tabs of this browser (the server is idempotent anyway).
    await locks.request(`aureon-sync:${this.userId}`, () => work());
  }

  /** Sends the queue in order. Returns how many groups reached the server. */
  private async flush(): Promise<number> {
    if (this.paused) return 0;
    const items = (await userQueue(this.userId)).filter((i) => i.userId === this.userId); // ownership
    if (items.length === 0) return 0;
    const groups = new Map<string, QueuedOperation[]>();
    for (const item of items) groups.set(item.groupId, [...(groups.get(item.groupId) ?? []), item]);
    const blocked = new Set<string>();
    let applied = 0;
    for (const group of groups.values()) {
      if (this.stopped) break;
      const touches = group.filter((g) => g.kind !== "preferences").map((g) => key(g.entity, g.entityId));
      if (group.some((g) => g.status === "conflict")) {
        touches.forEach((k) => blocked.add(k));
        continue;
      }
      if (group.some((g) => g.status === "failed")) continue;
      if (touches.some((k) => blocked.has(k))) continue; // waits for the user's decision on that record
      const wait = Math.max(...group.map((g) => g.nextAttemptAt)) - Date.now();
      if (wait > 0) {
        this.scheduleRetry(wait);
        break; // order is preserved: later groups wait too
      }
      const outcome = await this.sendGroup(group);
      if (outcome === "applied") {
        applied++;
        continue;
      }
      if (outcome === "conflict") {
        touches.forEach((k) => blocked.add(k));
        continue;
      }
      if (outcome === "failed") continue;
      break; // retry later / offline / paused
    }
    if (applied > 0) {
      this.reachable = true;
      this.update({ lastError: null });
      this.broadcast();
    }
    return applied;
  }

  private async sendGroup(group: QueuedOperation[]): Promise<"applied" | "conflict" | "failed" | "stop"> {
    const decoded: { item: QueuedOperation; payload: OpPayload }[] = [];
    for (const item of group) {
      try {
        decoded.push({ item, payload: await open<OpPayload>("op", this.userId, item.opId, item.payload) });
      } catch {
        // Unreadable (altered or key lost): never sent, kept and shown as an error.
        await putQueued(group.map((g) => ({ ...g, status: "failed" as const, lastError: "unreadable" })));
        return "failed";
      }
    }
    // Step 18: items queued before encryption existed carry text in clear: encrypt them once
    // (persisted back, so retries keep the same ciphertext). Without unlocked keys: wait.
    for (const d of decoded) {
      const r = d.payload.record;
      const p = d.payload.preferences?.profile;
      const clearRecord = d.item.kind !== "preferences" && d.item.kind !== "delete" && r && plaintextFields(d.item.entity as EntityName, r).length > 0;
      const clearProfile = p && plaintextFields("profiles", p as Record<string, unknown>).length > 0;
      if (!clearRecord && !clearProfile) continue;
      let keyring;
      try {
        keyring = getKeyring(this.userId);
      } catch {
        return "stop";
      }
      if (clearRecord) d.payload = { ...d.payload, record: await keyring.sealRecord(d.item.entity as EntityName, r) };
      if (clearProfile) d.payload = { ...d.payload, preferences: { ...d.payload.preferences, profile: await keyring.sealProfileFields(this.userId, p) } };
      d.item = { ...d.item, payload: await seal("op", this.userId, d.item.opId, d.payload) };
      await putQueued([d.item]);
    }
    const ops: SyncOperation[] = decoded
      .filter((d) => d.item.kind !== "preferences")
      .map((d) => ({ operationId: d.item.opId, entity: d.item.entity as EntityName, kind: d.item.kind as SyncOperation["kind"], record: d.payload.record!, baseRev: d.payload.baseRev ?? null, createdAt: d.item.createdAt }));
    let failure: DataErrorCode | null = ops.length > 0 ? await this.pushOps(ops) : null;
    if (!failure) {
      for (const d of decoded.filter((x) => x.item.kind === "preferences")) {
        const r = await call(() => this.transport.savePreferences(d.payload.preferences!));
        if (!r.ok) {
          failure = r.code;
          // The financial part is on the server (and idempotent); only preferences stay queued.
          await deleteQueued(decoded.filter((x) => x.item.kind !== "preferences").map((x) => x.item.opId));
          group = group.filter((g) => g.kind === "preferences");
          break;
        }
      }
    }
    if (!failure) {
      await deleteQueued(group.map((g) => g.opId));
      return "applied";
    }
    const cls = classifyFailure(failure);
    if (cls === "conflict") {
      await this.markConflict(group, decoded);
      return "conflict";
    }
    if (cls === "permanent") {
      await putQueued(group.map((g) => ({ ...g, status: "failed" as const, lastError: failure })));
      this.update({ lastError: failure });
      return "failed";
    }
    if (cls === "auth") {
      this.pauseForAuth();
      return "stop";
    }
    if (cls === "not-ready") {
      this.update({ lastError: failure });
      return "stop";
    }
    // transient
    const offline = failure === "network" && typeof navigator !== "undefined" && navigator.onLine === false;
    if (failure === "network") this.reachable = false;
    if (offline) return "stop"; // no retry counted: resumes on "online"
    const retryCount = Math.max(...group.map((g) => g.retryCount)) + 1;
    const exhausted = retryCount >= MAX_RETRIES;
    const nextAttemptAt = Date.now() + backoffDelay(retryCount);
    await putQueued(group.map((g) => ({ ...g, retryCount, nextAttemptAt, status: exhausted ? ("failed" as const) : g.status, lastError: failure })));
    if (!exhausted) this.scheduleRetry(nextAttemptAt - Date.now());
    return exhausted ? "failed" : "stop";
  }

  private async markConflict(group: QueuedOperation[], decoded: { item: QueuedOperation; payload: OpPayload }[]): Promise<void> {
    // Keep the server's version next to the user's: both are preserved, the user decides.
    const server: Record<string, Record<string, unknown> | null> = {};
    const byEntity = new Map<EntityName, string[]>();
    for (const d of decoded) if (d.item.kind !== "preferences") byEntity.set(d.item.entity as EntityName, [...(byEntity.get(d.item.entity as EntityName) ?? []), d.item.entityId]);
    for (const [entity, ids] of byEntity) {
      const r = await call(() => this.transport.fetchRecords(entity, ids));
      for (const id of ids) server[key(entity, id)] = r.ok ? (r.records.find((x) => x.id === id) ?? null) : null;
    }
    const sealed = await seal("conflict", this.userId, group[0]!.groupId, server);
    await putQueued(group.map((g, i) => ({ ...g, status: "conflict" as const, lastError: "conflict", server: i === 0 ? sealed : null })));
  }

  private scheduleRetry(ms: number): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.sync("retry");
    }, Math.max(0, ms));
  }

  /** Incremental pull: only what changed since the cursor (with overlap); merged by revision. */
  private async pull(): Promise<void> {
    const meta = await readMeta(this.userId);
    if (!meta.cursor) return;
    const since = new Date(new Date(meta.cursor).getTime() - PULL_OVERLAP_MS).toISOString();
    const r = await call(() => this.transport.pull(since));
    if (!r.ok) {
      this.noteFailure(r.code);
      return;
    }
    this.reachable = true;
    if (r.hasMore) {
      await this.hooks.fullReload();
    } else {
      const changed = await this.merge(r);
      if (changed && typeof window !== "undefined") window.dispatchEvent(new Event(DATA_RELOADED_EVENT));
    }
    const lastSyncAt = new Date().toISOString();
    await writeMeta({ userId: this.userId, cursor: r.cursor, lastSyncAt });
    this.update({ lastSyncAt, lastError: null });
    this.scheduleCacheSave();
  }

  private async merge(pulled: PullPayload): Promise<boolean> {
    const db = this.hooks.db();
    if (!db) return false;
    // Step 18: decrypt what came from the server (a field that does not open fails the pull).
    const keyring = getKeyring(this.userId);
    const records = {} as PullPayload["records"];
    for (const entity of ENTITY_WRITE_ORDER) records[entity] = await Promise.all((pulled.records[entity] ?? []).map((x) => keyring.openRecord(entity, x)));
    const r: PullPayload = { ...pulled, records, profile: (await keyring.openProfileFields(pulled.profile.id, pulled.profile as unknown as Record<string, unknown>)) as unknown as UserProfile };
    const queue = await userQueue(this.userId);
    const pending = new Set(queue.filter((q) => q.kind !== "preferences").map((q) => key(q.entity, q.entityId)));
    const pendingPrefs = queue.some((q) => q.kind === "preferences");
    let changed = false;
    await db.applyExternal((store) => {
      for (const entity of ENTITY_WRITE_ORDER) {
        const s = store(entity);
        for (const row of r.records[entity] ?? []) {
          const id = String(row.id);
          if (pending.has(key(entity, id))) continue; // the user's pending change is re-applied on top
          const current = s.get(id);
          if (current && Number(current.rev) > Number(row.rev)) continue; // never go back
          if (current && Number(current.rev) === Number(row.rev) && current.updatedAt === row.updatedAt) continue;
          s.set(id, structuredClone(row));
          changed = true;
        }
      }
      for (const d of r.deleted) {
        if (pending.has(key(d.entity, d.id))) continue;
        if (store(d.entity).delete(d.id)) changed = true;
      }
      if (!pendingPrefs) {
        const settings = store("settings");
        const before = JSON.stringify(settings.get("financial"));
        const next = { key: "financial", settings: r.settings };
        if (before !== JSON.stringify(next)) {
          settings.set("financial", next);
          changed = true;
        }
        const profiles = store("profiles");
        const prev = profiles.get(r.profile.id);
        if (JSON.stringify(prev) !== JSON.stringify(r.profile)) {
          profiles.clear();
          profiles.set(r.profile.id, structuredClone(r.profile) as unknown as Record<string, unknown>);
          changed = true;
        }
      }
    });
    if (await this.overlay(db)) changed = true;
    return changed;
  }

  /**
   * Re-applies the pending operations of this user on top of the working copy (after a full
   * load, a pull, or opening from the cache) so the user keeps seeing their own changes.
   */
  async overlay(db: MemoryDb): Promise<boolean> {
    const queue = (await userQueue(this.userId)).filter((q) => q.userId === this.userId);
    if (queue.length === 0) return false;
    const decoded: { item: QueuedOperation; payload: OpPayload }[] = [];
    const keyring = getKeyring(this.userId);
    for (const item of queue) {
      try {
        const payload = await open<OpPayload>("op", this.userId, item.opId, item.payload);
        if (payload.record && item.kind !== "preferences") payload.record = await keyring.openRecord(item.entity as EntityName, payload.record);
        if (payload.preferences?.profile) payload.preferences = { ...payload.preferences, profile: await keyring.openProfileFields(this.userId, payload.preferences.profile) };
        decoded.push({ item, payload });
      } catch {
        // unreadable items are reported by flush; never applied
      }
    }
    let changed = false;
    await db.applyExternal((store) => {
      for (const { item, payload } of decoded) {
        if (item.kind === "preferences") {
          const p = payload.preferences!;
          if (p.settings) store("settings").set("financial", { key: "financial", settings: p.settings as FinancialSettings });
          const profiles = store("profiles");
          const current = [...profiles.values()][0] as unknown as UserProfile | undefined;
          if (current && (p.display || p.profile)) profiles.set(current.id, { ...current, ...p.display, ...p.profile } as unknown as Record<string, unknown>);
          changed = true;
          continue;
        }
        const s = store(item.entity);
        if (item.kind === "delete") {
          if (s.delete(item.entityId)) changed = true;
        } else if (payload.record) {
          s.set(item.entityId, structuredClone(payload.record));
          changed = true;
        }
      }
    });
    return changed;
  }

  /* ------------------------------------------------------------------ cache */

  /**
   * The encrypted snapshot for opening offline: written right away in the background (never
   * blocks a write); changes during a write are coalesced into one more write after it.
   */
  scheduleCacheSave(): void {
    if (this.stopped) return;
    if (this.cacheSaving) {
      this.cacheDirty = true;
      return;
    }
    this.cacheSaving = true;
    this.cacheWrite = (async () => {
      try {
        do {
          this.cacheDirty = false;
          await this.saveCache().catch(() => undefined);
        } while (this.cacheDirty && !this.stopped);
      } finally {
        this.cacheSaving = false;
      }
    })();
  }

  /** Logout: wait for a cache write in progress (so nothing is written after the cache is deleted). */
  async settled(): Promise<void> {
    await this.cacheWrite.catch(() => undefined);
  }

  /** Tests: finish background work now. */
  async idle(): Promise<void> {
    await this.cacheWrite.catch(() => undefined);
    if (this.running) await this.running;
    await this.cacheWrite.catch(() => undefined);
  }

  private async saveCache(): Promise<void> {
    const db = this.hooks.db();
    if (!db || db.isClosed || this.stopped) return;
    const meta = await readMeta(this.userId);
    if (!meta.cursor) return;
    const snapshot = db.dump([...ENTITY_WRITE_ORDER, "settings", "profiles"]);
    await writeCache({ userId: this.userId, savedAt: new Date().toISOString(), cursor: meta.cursor, snapshot: await seal("cache", this.userId, this.userId, snapshot) });
  }

  private broadcast(): void {
    this.channel?.postMessage({ userId: this.userId });
  }

  /* ------------------------------------------------------------------ conflicts & failures */

  async conflicts(): Promise<ConflictView[]> {
    const queue = await userQueue(this.userId);
    const groups = new Map<string, QueuedOperation[]>();
    for (const q of queue.filter((x) => x.status === "conflict")) groups.set(q.groupId, [...(groups.get(q.groupId) ?? []), q]);
    const out: ConflictView[] = [];
    for (const [groupId, items] of groups) {
      const sealed = items.find((i) => i.server)?.server;
      const server = sealed ? await open<Record<string, Record<string, unknown> | null>>("conflict", this.userId, groupId, sealed).catch(() => ({})) : {};
      const view: ConflictView = { groupId, createdAt: items[0]!.createdAt, items: [] };
      const keyring = getKeyring(this.userId);
      const opened = async (record: Record<string, unknown> | null | undefined, entity: string) =>
        record && entity !== "preferences" ? keyring.openRecord(entity as EntityName, record).catch(() => null) : (record ?? null);
      for (const item of items) {
        const payload = await open<OpPayload>("op", this.userId, item.opId, item.payload).catch(() => null);
        view.items.push({
          entity: item.entity,
          entityId: item.entityId,
          kind: item.kind,
          mine: item.kind === "delete" ? null : await opened(payload?.record, item.entity),
          server: await opened((server as Record<string, Record<string, unknown> | null>)[key(item.entity, item.entityId)], item.entity),
        });
      }
      out.push(view);
    }
    return out;
  }

  /**
   * The user's decision on a conflict:
   *  - "mine": re-send their version on top of the server's current revision (later queued
   *    changes to the same records are shifted to follow it);
   *  - "server": drop their change for this group (explicit; the server version stays).
   */
  async resolveConflict(groupId: string, choice: "mine" | "server"): Promise<void> {
    const queue = await userQueue(this.userId);
    const group = queue.filter((q) => q.groupId === groupId && q.status === "conflict");
    if (group.length === 0) return;
    if (choice === "server") {
      await deleteQueued(group.map((g) => g.opId));
    } else {
      const sealed = group.find((g) => g.server)?.server;
      const server = sealed ? await open<Record<string, Record<string, unknown> | null>>("conflict", this.userId, groupId, sealed) : {};
      const updated: QueuedOperation[] = [];
      const shifts = new Map<string, number>();
      for (const item of group) {
        const payload = await open<OpPayload>("op", this.userId, item.opId, item.payload);
        const remote = server[key(item.entity, item.entityId)];
        const opId = uuidv7(); // a new operation: the decision is a new intent
        let next: OpPayload = payload;
        let kind = item.kind;
        if (item.kind === "update" || item.kind === "insert") {
          if (remote) {
            const rev = Number(remote.rev) + 1;
            shifts.set(key(item.entity, item.entityId), rev - Number(payload.record!.rev));
            next = { record: { ...payload.record!, rev }, baseRev: Number(remote.rev) };
            kind = "update";
          } else {
            next = { record: { ...payload.record!, rev: 1 }, baseRev: null };
            shifts.set(key(item.entity, item.entityId), 1 - Number(payload.record!.rev));
            kind = "insert";
          }
        }
        updated.push({ ...item, opId, kind, status: "pending", retryCount: 0, nextAttemptAt: 0, lastError: null, server: null, payload: await seal("op", this.userId, opId, next) });
      }
      // Later queued changes to the same records follow the new revision.
      for (const later of queue.filter((q) => q.groupId !== groupId && q.seq > group[0]!.seq && shifts.has(key(q.entity, q.entityId)))) {
        const shift = shifts.get(key(later.entity, later.entityId))!;
        const p = await open<OpPayload>("op", this.userId, later.opId, later.payload);
        if (!p.record) continue;
        const opId = uuidv7();
        const next: OpPayload = { record: { ...p.record, rev: Number(p.record.rev) + shift }, baseRev: p.baseRev == null ? null : p.baseRev + shift };
        updated.push({ ...later, opId, status: later.status === "conflict" ? "conflict" : "pending", payload: await seal("op", this.userId, opId, next) });
        await deleteQueued([later.opId]);
      }
      await deleteQueued(group.map((g) => g.opId));
      await putQueued(updated);
    }
    await this.recount();
    await this.sync("resolve");
    if (choice === "server") {
      // Show the server's version (and nothing of the dropped change) right away.
      await this.hooks.fullReload();
    }
  }

  /** "Reintentar": failed operations get a fresh set of attempts (never retried forever alone). */
  async retryFailed(): Promise<void> {
    const queue = await userQueue(this.userId);
    await putQueued(queue.filter((q) => q.status === "failed" && q.lastError !== "unreadable").map((q) => ({ ...q, status: "pending" as const, retryCount: 0, nextAttemptAt: 0, lastError: null })));
    this.update({ lastError: null });
    this.reachable = true;
    await this.recount();
    await this.sync("manual");
  }

  /** Discard failed operations the server refused for good (explicit user action). */
  async discardFailed(): Promise<void> {
    const queue = await userQueue(this.userId);
    await deleteQueued(queue.filter((q) => q.status === "failed").map((q) => q.opId));
    this.update({ lastError: null });
    await this.recount();
    await this.hooks.fullReload();
  }
}

export function assertEngine(engine: SyncEngine | null): SyncEngine {
  if (!engine) throw new AppError("UNAUTHENTICATED", "No signed-in user");
  return engine;
}
