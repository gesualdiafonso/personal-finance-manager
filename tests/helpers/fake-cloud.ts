import { DEFAULT_FINANCIAL_SETTINGS } from "@/domain/settings";
import { DEFAULT_PROFILE_PREFERENCES, type UserProfile } from "@/domain/profile";
import { ENTITY_NAMES, type EntityName, type FinancialSettings } from "@/domain/schemas";
import { isSealed, SENSITIVE_FIELDS, validateSealedRecord } from "@/services/crypto/field-envelope";
import type { Keyring } from "@/services/crypto/keyring";
import type { KeyMaterial, RootEnvelope, WrappedDataKey } from "@/services/crypto/keys";
import type { CloudChange, DataTransport, PreferencesPayload, PullPayload, PushPayload, SnapshotPayload, SyncOperation, TransportResult } from "@/services/cloud/data-session";

/**
 * In-memory stand-in for the SERVER side of the data layer (tests only). Reproduces what the
 * real stack guarantees and the client relies on: per-user isolation (as RLS), atomic batches
 * (as aureon_apply_changes), optimistic concurrency on rev (AU409), rev must grow (trigger),
 * insert_if_absent idempotency (an id taken by another user is skipped), validation of every
 * record (as the Server Action); Step 17: push idempotent by operation id (sync_operations),
 * tombstones of hard deletes, incremental pull by a server timestamp, revoked devices
 * (as SQL 11); Step 18: sensitive fields must arrive encrypted (as the Server Action and the
 * "_sealed" CHECKs of SQL 12), wrapped key material with the semantics of the aureon_keys_*
 * functions. For assertions, `records()` / `user().profile` show the DECRYPTED view (computed
 * with a test keyring registered by `useKeyring`); `rawRecords()` / `rawProfile` show what the
 * database actually holds. The REAL guarantees are tested against PostgreSQL in
 * database/tests (behaviour-10.sql, security/99) — this fake only lets UI/data-layer tests run.
 */
type Table = Map<string, Record<string, unknown>>;
interface UserData {
  /** What the database holds (sensitive fields encrypted, or in clear for legacy rows). */
  tables: Record<EntityName, Table>;
  /** Decrypted view for test assertions. */
  plain: Record<EntityName, Table>;
  settings: FinancialSettings;
  /** Decrypted view of the profile. */
  profile: UserProfile;
  rawProfile: UserProfile;
}
interface KeyStore {
  rootVersion: number;
  activeKeyVersion: number;
  rotationState: "idle" | "purge-pending";
  envelopes: RootEnvelope[];
  dataKeys: WrappedDataKey[];
}

export class FakeCloud {
  private readonly users = new Map<string, UserData>();
  /** Every id in use, across users (PRIMARY KEY (id) is global in PostgreSQL). */
  private readonly owners = new Map<string, string>();
  offline = false;
  failNext: { code: "network" | "conflict" | "rejected" | "session-missing" | "not-installed" | "unknown"; on: "apply" | "load" | "preferences" | "fetch" | "push" | "pull" | "keys" | "keys-root" | "keys-purge" } | null = null;
  /** Step 17: the next push is applied on the server but its response is lost (network). */
  loseNextResponse = false;
  /** Pull page size (has_more above it). */
  pullLimit = 1000;
  /** Step 17: operation_id → owner (PRIMARY KEY of sync_operations is global). */
  readonly operations = new Map<string, string>();
  /** Server timestamp of the last change of each row (server_updated_at). */
  private readonly stamps = new Map<string, number>();
  private readonly deletions = new Map<string, { entity: EntityName; id: string; at: number }[]>();
  readonly revokedDevices = new Set<string>();
  private tick = 0;
  private now(): number {
    this.tick = Math.max(this.tick + 1, Date.now());
    return this.tick;
  }
  readonly calls: { op: string; userId: string; count?: number }[] = [];
  /** Step 18: wrapped key material per user (SQL 12). */
  readonly keys = new Map<string, KeyStore>();
  private readonly keyrings = new Map<string, Keyring>();

  /** Tests: lets the fake show decrypted values in `records()` (never used to accept data). */
  useKeyring(userId: string, keyring: Keyring): void {
    this.keyrings.set(userId, keyring);
  }

  private async refreshPlain(userId: string, entity: EntityName, id: string): Promise<void> {
    const u = this.user(userId);
    const raw = u.tables[entity].get(id);
    if (!raw) {
      u.plain[entity].delete(id);
      return;
    }
    const k = this.keyrings.get(userId);
    u.plain[entity].set(id, k ? await k.openRecord(entity, structuredClone(raw)) : structuredClone(raw));
  }

  private async refreshPlainAll(userId: string): Promise<void> {
    for (const n of ENTITY_NAMES) {
      const u = this.user(userId);
      u.plain[n] = new Map();
      for (const id of u.tables[n].keys()) await this.refreshPlain(userId, n, id);
    }
    const u = this.user(userId);
    const k = this.keyrings.get(userId);
    u.profile = k ? ((await k.openProfileFields(userId, structuredClone(u.rawProfile) as unknown as Record<string, unknown>)) as unknown as UserProfile) : structuredClone(u.rawProfile);
  }

  /** Tests: rows written BEFORE Step 18 (sensitive text in clear), as an old database has them. */
  async seedLegacy(userId: string, changes: CloudChange[]): Promise<void> {
    const r = this.apply(userId, changes, { allowPlaintext: true });
    if (!r.ok) throw new Error(`seedLegacy: ${r.code} ${r.details?.join(" ") ?? ""}`);
    await this.refreshPlainAll(userId);
  }

  /** Tests: a profile written before Step 18 (in clear). */
  seedLegacyProfile(userId: string, patch: Partial<UserProfile>): void {
    const u = this.user(userId);
    Object.assign(u.rawProfile, patch);
    Object.assign(u.profile, patch);
  }

  /** Tests: store key material directly (a provisioned account). */
  storeKeyMaterial(userId: string, material: KeyMaterial): void {
    this.keys.set(userId, { rootVersion: material.rootVersion, activeKeyVersion: material.activeKeyVersion, rotationState: "idle", envelopes: structuredClone(material.envelopes), dataKeys: structuredClone(material.dataKeys) });
  }

  rawRecords(userId: string, entity: EntityName): Record<string, unknown>[] {
    return [...this.user(userId).tables[entity].values()].map((r) => structuredClone(r));
  }

  user(userId: string, email = `${userId.slice(0, 8)}@ejemplo-ficticio.test`): UserData {
    let u = this.users.get(userId);
    if (!u) {
      const now = "2026-11-28T10:00:00-03:00";
      const profile: UserProfile = { id: userId, username: email.split("@")[0]!.replace(/[^a-z0-9]/g, "") || "usuario", fullName: "", email: "", phone: "", country: "", region: "", ...DEFAULT_PROFILE_PREFERENCES, createdAt: now, updatedAt: now };
      u = {
        tables: Object.fromEntries(ENTITY_NAMES.map((n) => [n, new Map()])) as Record<EntityName, Table>,
        plain: Object.fromEntries(ENTITY_NAMES.map((n) => [n, new Map()])) as Record<EntityName, Table>,
        settings: structuredClone(DEFAULT_FINANCIAL_SETTINGS),
        profile,
        rawProfile: structuredClone(profile),
      };
      this.users.set(userId, u);
    }
    return u;
  }

  /** Decrypted view (for assertions). */
  records(userId: string, entity: EntityName): Record<string, unknown>[] {
    return [...this.user(userId).plain[entity].values()].map((r) => structuredClone(r));
  }

  private failure<T extends object>(on: NonNullable<FakeCloud["failNext"]>["on"]): TransportResult<T> | null {
    if (this.offline) return { ok: false, code: "network" };
    if (this.failNext?.on === on) {
      const code = this.failNext.code;
      this.failNext = null;
      return { ok: false, code };
    }
    return null;
  }

  transport(userId: string): DataTransport {
    return {
      load: async () => {
        this.calls.push({ op: "load", userId });
        const f = this.failure<{ snapshot: SnapshotPayload }>("load");
        if (f) return f;
        const u = this.user(userId);
        return {
          ok: true,
          snapshot: {
            records: Object.fromEntries(ENTITY_NAMES.map((n) => [n, this.rawRecords(userId, n)])) as SnapshotPayload["records"],
            settings: structuredClone(u.settings),
            profile: structuredClone(u.rawProfile),
            loadedAt: new Date(this.now()).toISOString(),
          },
        };
      },
      apply: async (changes) => {
        this.calls.push({ op: "apply", userId, count: changes.length });
        const f = this.failure<{ applied: number; skipped: number }>("apply");
        if (f) return f;
        const r = this.apply(userId, changes);
        if (r.ok) for (const c of changes) await this.refreshPlain(userId, c.entity, String(c.record.id));
        return r;
      },
      savePreferences: async (input: PreferencesPayload) => {
        this.calls.push({ op: "preferences", userId });
        const f = this.failure("preferences");
        if (f) return f;
        const u = this.user(userId);
        if (input.profile && SENSITIVE_FIELDS.profiles.some((f) => { const v = (input.profile as Record<string, unknown>)[f]; return typeof v === "string" && v !== "" && !isSealed(v); })) {
          return { ok: false, code: "invalid-input" }; // as the Server Action: never in clear
        }
        if (input.settings) u.settings = structuredClone(input.settings);
        if (input.display) Object.assign(u.rawProfile, input.display);
        if (input.profile) Object.assign(u.rawProfile, input.profile);
        await this.refreshPlainAll(userId);
        return { ok: true };
      },
      push: async (deviceId, operations) => {
        this.calls.push({ op: "push", userId, count: operations.length });
        const f = this.failure<PushPayload>("push");
        if (f) return f;
        const r = this.push(userId, deviceId, operations);
        if (r.ok) for (const op of operations) await this.refreshPlain(userId, op.entity, String(op.record.id));
        if (r.ok && this.loseNextResponse) {
          this.loseNextResponse = false;
          return { ok: false, code: "network" };
        }
        return r;
      },
      pull: async (since) => {
        this.calls.push({ op: "pull", userId });
        const f = this.failure<PullPayload>("pull");
        if (f) return f;
        return this.pull(userId, since);
      },
      getKeyMaterial: async () => {
        this.calls.push({ op: "keys", userId });
        const f = this.failure<{ material: KeyMaterial | null; purgePending: boolean }>("keys");
        if (f) return f;
        const k = this.keys.get(userId);
        if (!k) return { ok: true, material: null, purgePending: false };
        return {
          ok: true,
          material: {
            rootVersion: k.rootVersion,
            activeKeyVersion: k.activeKeyVersion,
            envelopes: structuredClone(k.envelopes.filter((e) => e.status === "active" && e.rootVersion === k.rootVersion)),
            dataKeys: structuredClone(k.dataKeys.filter((d) => d.rootVersion === k.rootVersion)),
          },
          purgePending: k.rotationState === "purge-pending",
        };
      },
      keysSetup: async ({ envelopes, dataKey }) => {
        this.calls.push({ op: "keys-setup", userId });
        if (this.offline) return { ok: false, code: "network" };
        if (this.keys.has(userId)) return { ok: false, code: "rejected" }; // never replaced silently
        if (envelopes.length !== 2 || new Set(envelopes.map((e) => e.kind)).size !== 2 || dataKey.keyVersion !== 1 || dataKey.rootVersion !== 1) return { ok: false, code: "rejected" };
        this.keys.set(userId, { rootVersion: 1, activeKeyVersion: 1, rotationState: "idle", envelopes: structuredClone(envelopes), dataKeys: [{ ...structuredClone(dataKey), status: "active" }] });
        return { ok: true };
      },
      keysReplaceEnvelope: async (e) => {
        this.calls.push({ op: "keys-envelope", userId });
        if (this.offline) return { ok: false, code: "network" };
        const k = this.keys.get(userId);
        if (!k) return { ok: false, code: "rejected" };
        if (e.rootVersion !== k.rootVersion) return { ok: false, code: "conflict" };
        for (const x of k.envelopes) if (x.kind === e.kind && x.status === "active") x.status = "retired";
        k.envelopes.push({ ...structuredClone(e), status: "active" });
        k.rotationState = "purge-pending";
        return { ok: true };
      },
      keysAddDataKey: async (expected, dataKey) => {
        this.calls.push({ op: "keys-dek", userId });
        if (this.offline) return { ok: false, code: "network" };
        const k = this.keys.get(userId);
        if (!k) return { ok: false, code: "rejected" };
        if (k.activeKeyVersion !== expected || dataKey.keyVersion !== expected + 1 || dataKey.rootVersion !== k.rootVersion) return { ok: false, code: "conflict" };
        for (const d of k.dataKeys) if (d.status === "active") d.status = "retired";
        k.dataKeys.push({ ...structuredClone(dataKey), status: "active" });
        k.activeKeyVersion = expected + 1;
        return { ok: true };
      },
      keysRotateRoot: async (expected, envelopes, dataKeys) => {
        this.calls.push({ op: "keys-root", userId });
        if (this.failNext?.on === "keys-root") {
          this.failNext = null;
          return { ok: false, code: "network" };
        }
        if (this.offline) return { ok: false, code: "network" };
        const k = this.keys.get(userId);
        if (!k) return { ok: false, code: "rejected" };
        if (k.rootVersion !== expected) return { ok: false, code: "conflict" };
        const versions = k.dataKeys.filter((d) => d.rootVersion === expected).map((d) => d.keyVersion).sort();
        if (JSON.stringify(dataKeys.map((d) => d.keyVersion).sort()) !== JSON.stringify(versions)) return { ok: false, code: "rejected" };
        for (const x of k.envelopes) if (x.status === "active") x.status = "retired";
        for (const d of k.dataKeys) if (d.rootVersion === expected) d.status = "superseded" as never;
        k.envelopes.push(...structuredClone(envelopes).map((e) => ({ ...e, status: "active" as const })));
        k.dataKeys.push(...structuredClone(dataKeys).map((d) => ({ ...d, status: d.keyVersion === k.activeKeyVersion ? ("active" as const) : ("retired" as const) })));
        k.rootVersion = expected + 1;
        k.rotationState = "purge-pending";
        return { ok: true };
      },
      keysPurge: async (root) => {
        this.calls.push({ op: "keys-purge", userId });
        if (this.failNext?.on === "keys-purge") {
          this.failNext = null;
          return { ok: false, code: "network" };
        }
        if (this.offline) return { ok: false, code: "network" };
        const k = this.keys.get(userId);
        if (!k || k.rootVersion !== root) return { ok: false, code: "conflict" };
        k.envelopes = k.envelopes.filter((e) => e.status !== "retired");
        k.dataKeys = k.dataKeys.filter((d) => !((d.status as string) === "superseded" && d.rootVersion < root));
        k.rotationState = "idle";
        return { ok: true };
      },
      scrubSignupName: async () => {
        this.calls.push({ op: "scrub-name", userId });
        return this.offline ? { ok: false, code: "network" } : { ok: true };
      },
      fetchRecords: async (entity, ids) => {
        this.calls.push({ op: "fetch", userId, count: ids.length });
        const f = this.failure<{ records: Record<string, unknown>[] }>("fetch");
        if (f) return f;
        const t = this.user(userId).tables[entity];
        return { ok: true, records: ids.map((id) => t.get(id)).filter((r): r is Record<string, unknown> => Boolean(r)).map((r) => structuredClone(r)) };
      },
    };
  }

  private apply(userId: string, changes: CloudChange[], options: { allowPlaintext?: boolean } = {}): TransportResult<{ applied: number; skipped: number }> {
    const u = this.user(userId);
    // Atomic: work on copies, commit only if every change passes.
    const staged = Object.fromEntries(ENTITY_NAMES.map((n) => [n, new Map(u.tables[n])])) as Record<EntityName, Table>;
    const owners = new Map(this.owners);
    let applied = 0;
    let skipped = 0;
    for (const c of changes) {
      const table = staged[c.entity];
      const id = String(c.record.id);
      if (c.kind === "delete") {
        if (table.delete(id)) {
          owners.delete(id);
          applied++;
        } else skipped++;
        continue;
      }
      const valid = validateSealedRecord(c.entity, c.record, { allowPlaintext: options.allowPlaintext });
      if (!valid.ok) return { ok: false, code: "invalid-input", details: valid.issues };
      const owner = owners.get(id);
      if (c.kind === "insert" || c.kind === "insert_if_absent") {
        if (owner !== undefined) {
          if (c.kind === "insert_if_absent") {
            skipped++;
            continue;
          }
          return { ok: false, code: "rejected" };
        }
        table.set(id, structuredClone(c.record));
        owners.set(id, userId);
        applied++;
        continue;
      }
      const current = table.get(id);
      if (!current || Number(current.rev) !== c.baseRev) return { ok: false, code: "conflict" };
      if (Number(c.record.rev) <= Number(current.rev)) return { ok: false, code: "rejected" };
      table.set(id, { ...structuredClone(c.record), createdAt: current.createdAt });
      applied++;
    }
    for (const n of ENTITY_NAMES) u.tables[n] = staged[n];
    this.owners.clear();
    for (const [k, v] of owners) this.owners.set(k, v);
    for (const c of changes) {
      const id = String(c.record.id);
      if (c.kind === "delete") {
        this.stamps.delete(id);
        this.deletions.set(userId, [...(this.deletions.get(userId) ?? []), { entity: c.entity, id, at: this.now() }]);
      } else if (u.tables[c.entity].has(id)) this.stamps.set(id, this.now());
    }
    return { ok: true, applied, skipped };
  }

  /** As public.aureon_sync_push (SQL 11). */
  private push(userId: string, deviceId: string, operations: SyncOperation[]): TransportResult<PushPayload> {
    if (this.revokedDevices.has(`${userId}|${deviceId}`)) return { ok: false, code: "forbidden" };
    const changes: CloudChange[] = [];
    const record: string[] = [];
    let duplicates = 0;
    let tombstoned = 0;
    const seen = new Set<string>();
    for (const op of operations) {
      const owner = this.operations.get(op.operationId);
      if (owner !== undefined && owner !== userId) return { ok: false, code: "rejected" };
      if (owner === userId || seen.has(op.operationId)) {
        duplicates++;
        continue;
      }
      seen.add(op.operationId);
      const id = String(op.record.id);
      if (op.kind === "insert" && (this.deletions.get(userId) ?? []).some((d) => d.entity === op.entity && d.id === id)) {
        tombstoned++;
        record.push(op.operationId);
        continue;
      }
      changes.push({ entity: op.entity, kind: op.kind, record: op.record, baseRev: op.kind === "update" ? op.baseRev : null });
      record.push(op.operationId);
    }
    const r = changes.length > 0 ? this.apply(userId, changes) : ({ ok: true, applied: 0, skipped: 0 } as const);
    if (!r.ok) return r;
    for (const id of record) this.operations.set(id, userId);
    return { ok: true, applied: r.applied, skipped: r.skipped, duplicates, tombstoned, serverTime: new Date(this.now()).toISOString() };
  }

  /** As public.aureon_sync_pull (SQL 11). */
  private pull(userId: string, since: string): TransportResult<PullPayload> {
    const from = new Date(since).getTime();
    const cursor = new Date(this.now()).toISOString();
    const u = this.user(userId);
    let hasMore = false;
    const records = {} as PullPayload["records"];
    for (const n of ENTITY_NAMES) {
      const rows = [...u.tables[n].values()].filter((r) => (this.stamps.get(String(r.id)) ?? 0) >= from).map((r) => structuredClone(r));
      if (rows.length >= this.pullLimit) hasMore = true;
      records[n] = rows.slice(0, this.pullLimit);
    }
    const deleted = (this.deletions.get(userId) ?? []).filter((d) => d.at >= from).map(({ entity, id }) => ({ entity, id }));
    return { ok: true, records, deleted, settings: structuredClone(u.settings), profile: structuredClone(u.rawProfile), cursor, hasMore };
  }

  /** Another device of `userId` changes a record directly on the server (tests of multi-device). */
  async remoteUpdate(userId: string, entity: EntityName, id: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const current = this.user(userId).plain[entity].get(id);
    if (!current) throw new Error(`no ${entity} ${id}`);
    const next = { ...current, ...patch, rev: Number(current.rev) + 1 };
    const k = this.keyrings.get(userId);
    const sealed = k ? await k.sealRecord(entity, next) : next;
    const r = this.apply(userId, [{ entity, kind: "update", record: sealed, baseRev: Number(current.rev) }], { allowPlaintext: !k });
    if (!r.ok) throw new Error(r.code);
    await this.refreshPlain(userId, entity, id);
    return structuredClone(next);
  }
}

export const TEST_USER_ID = "0193b000-0000-4000-8000-0000000000f1";

/** The fake server of the current test (created in tests/setup.ts). */
export function testCloud(): FakeCloud {
  const c = (globalThis as { __cloud?: FakeCloud }).__cloud;
  if (!c) throw new Error("No FakeCloud: tests/setup.ts creates one per test");
  return c;
}
