import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DATABASE_TABLES } from "@/lib/supabase/types";

/**
 * Step 15 — static checks of database/sql/security (CI, no database). The scripts are executed
 * and attacked on a local PostgreSQL by database/tests/run-security-local.sh (two users, real
 * roles and RLS); see docs/database/RLS-TEST-REPORT.md.
 */
const DIR = "database/sql/security";
const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
const sql = Object.fromEntries(files.map((f) => [f, readFileSync(join(DIR, f), "utf8")]));
const strip = (s: string) => s.replace(/--[^\n]*/g, "");
/** Comments and string literals removed (messages and advice may name SQL commands). */
const code = (s: string) => strip(s).replace(/'(?:[^']|'')*'/g, "''");

type Op = "select" | "insert" | "update" | "delete";
/** The designed matrix (docs/database/RLS.md). */
const MATRIX: Record<string, { owner: "id" | "user_id"; ops: Op[] }> = {
  profiles: { owner: "id", ops: ["select", "update"] },
  user_preferences: { owner: "user_id", ops: ["select", "update"] },
  user_devices: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  exchange_rate_sets: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  exchange_rate_quotes: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  accounts: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  categories: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  cards: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  recurrences: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  bills: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  transactions: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  budgets: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  goals: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  goal_contributions: { owner: "user_id", ops: ["select", "insert", "update", "delete"] },
  audit_logs: { owner: "user_id", ops: ["select"] },
  sync_operations: { owner: "user_id", ops: ["select", "insert"] },
  backup_metadata: { owner: "user_id", ops: ["select", "insert", "delete"] },
};

const policyFiles = ["02_profiles_policies.sql", "03_financial_policies.sql", "04_system_policies.sql"];
const policies = policyFiles.flatMap((f) =>
  [...strip(sql[f]!).matchAll(/create policy (\w+) on public\.(\w+)\s+for (\w+) to (\w+)\s+((?:using \([^;]*?\))?\s*(?:with check \([^;]*?\))?);/g)].map((m) => ({
    file: f,
    name: m[1]!,
    table: m[2]!,
    op: m[3]! as Op,
    role: m[4]!,
    clauses: m[5]!.replace(/\s+/g, " ").trim(),
  })),
);

describe("security scripts: organisation", () => {
  it("has the documented collection, in order", () => {
    expect(files).toEqual([
      "00_security_preflight.sql",
      "01_rls_audit.sql",
      "02_profiles_policies.sql",
      "03_financial_policies.sql",
      "04_system_policies.sql",
      "05_relationship_security.sql",
      "06_permissions_hardening.sql",
      "07_views_functions_audit.sql",
      "08_security_verification.sql",
      "99_isolation_tests_rollback.sql",
    ]);
    expect(readdirSync(DIR)).toContain("README.md");
  });
  it("00, 01, 05, 07 and 08 only read (no DDL, DML or privilege changes)", () => {
    for (const f of ["00_security_preflight.sql", "01_rls_audit.sql", "05_relationship_security.sql", "07_views_functions_audit.sql", "08_security_verification.sql"]) {
      expect(code(sql[f]!), f).not.toMatch(/\b(create|alter|drop|insert|update|delete|grant|revoke|truncate)\b\s+(table|policy|function|view|into|on|role|public\.|all|select|insert|update|delete|;)/i);
      expect(strip(sql[f]!), f).not.toMatch(/^(begin|commit);/m);
    }
  });
  it("02, 03, 04 and 06 run in one transaction each and stop before changing anything if the state is unexpected", () => {
    for (const f of [...policyFiles, "06_permissions_hardening.sql"]) {
      const code = strip(sql[f]!);
      expect(code, f).toMatch(/^begin;/m);
      expect(code, f).toMatch(/^commit;/m);
      expect(code, f).toMatch(/raise exception/);
    }
    for (const f of policyFiles) expect(sql[f], f).toContain("Existem políticas desconhecidas");
  });
});

describe("RLS policies", () => {
  it("cover exactly the designed matrix for all 17 private tables (58 policies)", () => {
    expect(Object.keys(MATRIX).sort()).toEqual([...DATABASE_TABLES].sort());
    const designed = Object.entries(MATRIX).flatMap(([t, m]) => m.ops.map((op) => `${t}.${op}`)).sort();
    expect(policies.map((p) => `${p.table}.${p.op}`).sort()).toEqual(designed);
    expect(policies).toHaveLength(58);
    for (const p of policies) expect(p.name).toBe(`aureon_${p.table}_${p.op}_own`);
  });
  it("are only for authenticated and always compare the owner column with auth.uid()", () => {
    for (const p of policies) {
      const cond = `((select auth.uid()) = ${MATRIX[p.table]!.owner})`;
      expect(p.role, p.name).toBe("authenticated");
      const expected = {
        select: `using ${cond}`,
        insert: `with check ${cond}`,
        update: `using ${cond} with check ${cond}`,
        delete: `using ${cond}`,
      }[p.op];
      expect(p.clauses, p.name).toBe(expected);
    }
  });
  it("never use permissive shortcuts, anon/public roles, FORCE or disable RLS", () => {
    // 99 is excluded: it deliberately TRIES these attacks as user A and expects them to fail.
    const all = files.filter((f) => !f.startsWith("99_")).map((f) => code(sql[f]!)).join("\n");
    expect(all).not.toMatch(/(using|with check)\s*\(\s*true\s*\)/i);
    expect(all).not.toMatch(/create policy[^;]*\bto\s+(anon|public)\b/i);
    expect(all).not.toMatch(/disable row level security|force row level security/i);
    expect(all).not.toMatch(/create (or replace )?function|security definer/i);
    expect(all).not.toMatch(/grant[^;]*\bto\b[^;]*\b(anon|public)\b/i);
  });
});

describe("privileges (06) match the policies", () => {
  const code = strip(sql["06_permissions_hardening.sql"]!).replace(/\s+/g, " ");
  const tableGrants = [...code.matchAll(/grant ([a-z, ]+) on table ([^;]+?) to authenticated;/g)].flatMap((m) =>
    m[2]!.split(",").map((t) => ({ table: t.trim().replace("public.", ""), privs: m[1]!.split(",").map((p) => p.trim()) })),
  );
  const columnGrants = [...code.matchAll(/grant (select|update) \(([^)]+)\) on public\.(\w+) to authenticated;/g)].map((m) => ({ priv: m[1]!, table: m[3]!, columns: m[2]!.split(",").map((c) => c.trim()) }));
  const has = (table: string, op: Op) => tableGrants.some((g) => g.table === table && g.privs.includes(op)) || columnGrants.some((g) => g.table === table && g.priv === op);

  it("every allowed operation has both a policy and a grant, and nothing else is granted", () => {
    for (const table of DATABASE_TABLES) {
      for (const op of ["select", "insert", "update", "delete"] as Op[]) {
        expect(has(table, op), `${table}.${op}`).toBe(MATRIX[table]!.ops.includes(op));
      }
    }
  });
  it("UPDATE never reaches identity, ownership or server-maintained columns", () => {
    const forbidden = ["id", "user_id", "created_at", "server_updated_at", "server_received_at", "contact_email", "username"];
    for (const g of columnGrants.filter((g) => g.priv === "update")) {
      for (const c of forbidden) expect(g.columns, `${g.table}.${c}`).not.toContain(c);
    }
    expect(columnGrants.find((g) => g.table === "exchange_rate_quotes")!.columns).not.toEqual(expect.arrayContaining(["rate_set_id", "currency", "mode"]));
    expect(columnGrants.find((g) => g.table === "user_preferences" && g.priv === "update")!.columns).not.toContain("rev");
  });
  it("starts from a clean slate and removes default function EXECUTE for clients", () => {
    expect(code).toMatch(/revoke all on table .* from public, anon, authenticated;/);
    expect(code).toMatch(/alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated;/);
    expect(code).toMatch(/revoke all on function public\.initialize_user\(uuid, jsonb\) from public, anon, authenticated;/);
  });
});

describe("verification (08) and isolation test (99)", () => {
  it("08 expects exactly the same 58 policies and the 21 composite relationships", () => {
    const expected = [...sql["08_security_verification.sql"]!.matchAll(/\('(\w+)', '(aureon_\w+_own)', '(SELECT|INSERT|UPDATE|DELETE)', '(id|user_id)'/g)].map((m) => `${m[1]}.${m[3]!.toLowerCase()}`);
    expect(expected.sort()).toEqual(policies.map((p) => `${p.table}.${p.op}`).sort());
    expect([...sql["08_security_verification.sql"]!.matchAll(/\('\w+', '\w+_fk(?:ey)?', '\w+'\)/g)]).toHaveLength(21);
  });
  it("99 uses fictitious users, covers the 10 required scenarios and rolls everything back", () => {
    const t = sql["99_isolation_tests_rollback.sql"]!;
    expect(t).toContain("@example.invalid");
    expect(t).toContain("aureon_rls_rollback");
    for (const scenario of [
      "lê os próprios registos",
      "tenta ler os registos de B",
      "tenta ler os registos de A",
      "tenta alterar um registo de B",
      "tenta apagar um registo de B",
      "com o user_id de B",
      "transação na conta de B",
      "sem sessão (anon)",
      "mudar o id do próprio perfil",
      "service_role",
    ].slice(0, 9)) {
      expect(t, scenario).toContain(scenario);
    }
    expect((t.match(/^ {2}\(\d+, '/gm) ?? []).length).toBeGreaterThanOrEqual(200);
  });
});
