import { DEFAULT_FINANCIAL_SETTINGS } from "@/domain/settings";
import { DEFAULT_PROFILE_PREFERENCES, type UserProfile } from "@/domain/profile";
import { ENTITY_NAMES, ENTITY_SCHEMAS, type EntityName, type FinancialSettings } from "@/domain/schemas";
import type { CloudChange, DataTransport, PreferencesPayload, SnapshotPayload, TransportResult } from "@/services/cloud/data-session";

/**
 * In-memory stand-in for the SERVER side of the data layer (tests only). Reproduces what the
 * real stack guarantees and the client relies on: per-user isolation (as RLS), atomic batches
 * (as aureon_apply_changes), optimistic concurrency on rev (AU409), rev must grow (trigger),
 * insert_if_absent idempotency (an id taken by another user is skipped), validation of every
 * record (as the Server Action). The REAL guarantees are tested against PostgreSQL in
 * database/tests (behaviour-10.sql, security/99) — this fake only lets UI/data-layer tests run.
 */
type Table = Map<string, Record<string, unknown>>;
interface UserData {
  tables: Record<EntityName, Table>;
  settings: FinancialSettings;
  profile: UserProfile;
}

export class FakeCloud {
  private readonly users = new Map<string, UserData>();
  /** Every id in use, across users (PRIMARY KEY (id) is global in PostgreSQL). */
  private readonly owners = new Map<string, string>();
  offline = false;
  failNext: { code: "network" | "conflict" | "rejected" | "session-missing" | "not-installed"; on: "apply" | "load" | "preferences" | "fetch" } | null = null;
  readonly calls: { op: string; userId: string; count?: number }[] = [];

  user(userId: string, email = `${userId.slice(0, 8)}@ejemplo-ficticio.test`): UserData {
    let u = this.users.get(userId);
    if (!u) {
      const now = "2026-11-28T10:00:00-03:00";
      u = {
        tables: Object.fromEntries(ENTITY_NAMES.map((n) => [n, new Map()])) as Record<EntityName, Table>,
        settings: structuredClone(DEFAULT_FINANCIAL_SETTINGS),
        profile: { id: userId, username: email.split("@")[0]!.replace(/[^a-z0-9]/g, "") || "usuario", fullName: "", email: "", phone: "", country: "", region: "", ...DEFAULT_PROFILE_PREFERENCES, createdAt: now, updatedAt: now },
      };
      this.users.set(userId, u);
    }
    return u;
  }

  records(userId: string, entity: EntityName): Record<string, unknown>[] {
    return [...this.user(userId).tables[entity].values()].map((r) => structuredClone(r));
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
            records: Object.fromEntries(ENTITY_NAMES.map((n) => [n, this.records(userId, n)])) as SnapshotPayload["records"],
            settings: structuredClone(u.settings),
            profile: structuredClone(u.profile),
            loadedAt: new Date().toISOString(),
          },
        };
      },
      apply: async (changes) => {
        this.calls.push({ op: "apply", userId, count: changes.length });
        const f = this.failure<{ applied: number; skipped: number }>("apply");
        if (f) return f;
        return this.apply(userId, changes);
      },
      savePreferences: async (input: PreferencesPayload) => {
        this.calls.push({ op: "preferences", userId });
        const f = this.failure("preferences");
        if (f) return f;
        const u = this.user(userId);
        if (input.settings) u.settings = structuredClone(input.settings);
        if (input.display) Object.assign(u.profile, input.display);
        if (input.profile) Object.assign(u.profile, input.profile);
        return { ok: true };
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

  private apply(userId: string, changes: CloudChange[]): TransportResult<{ applied: number; skipped: number }> {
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
      if (!ENTITY_SCHEMAS[c.entity].safeParse(c.record).success) return { ok: false, code: "invalid-input" };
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
    return { ok: true, applied, skipped };
  }
}

export const TEST_USER_ID = "0193b000-0000-4000-8000-0000000000f1";

/** The fake server of the current test (created in tests/setup.ts). */
export function testCloud(): FakeCloud {
  const c = (globalThis as { __cloud?: FakeCloud }).__cloud;
  if (!c) throw new Error("No FakeCloud: tests/setup.ts creates one per test");
  return c;
}
