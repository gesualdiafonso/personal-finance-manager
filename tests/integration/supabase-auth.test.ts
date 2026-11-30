// @vitest-environment node
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeSupabase } from "../helpers/fake-supabase-server.mjs";
import { FAKE } from "../helpers/supabase-fixtures";
import { samplePublication } from "../helpers/sample-data";
import type { EntityName } from "@/domain/schemas";
import { ENTITY_WRITE_ORDER, sameRecord } from "@/services/cloud/row-mapping";
import { Keyring } from "@/services/crypto/keyring";
import { generateDataKey, generateRecoveryCode, generateRootKey, importRootKey, sealRootWithRecovery, wrapDataKey } from "@/services/crypto/keys";

/**
 * Step 14 — Supabase Auth on the server, end to end through the REAL @supabase/supabase-js and
 * @supabase/ssr against a fake GoTrue (tests/helpers/fake-supabase-server.mjs, fictitious
 * users). Covers: register, email verification, login (valid/invalid), logout, persistent and
 * expired sessions, recovery and reset, route protection, unauthenticated access, HttpOnly
 * cookies and safe error results; Step 16: the data Server Actions (load, atomic changes,
 * conflicts, isolation, preferences) through the real client against the fake PostgREST.
 */
interface JarCookie {
  value: string;
  options: Record<string, unknown>;
}
const jar = vi.hoisted(() => ({ cookies: new Map<string, JarCookie>(), headers: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => [...jar.cookies].map(([name, c]) => ({ name, value: c.value })),
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      if (value === "" || options.maxAge === 0) jar.cookies.delete(name);
      else jar.cookies.set(name, { value, options });
    },
  }),
  headers: async () => ({ get: (k: string) => jar.headers.get(k.toLowerCase()) ?? null }),
}));

let fake: Awaited<ReturnType<typeof startFakeSupabase>>;
const actions = await import("@/features/auth/cloud-actions");
const data = await import("@/features/data/data-actions");
const { GET: sessionRoute } = await import("@/app/api/auth/session/route");
const { GET: confirmRoute } = await import("@/app/auth/confirm/route");
const { protectRequest } = await import("@/lib/supabase/proxy");
const { parseSupabaseConfig } = await import("@/lib/supabase/config");
const { supabaseCookieOptions } = await import("@/lib/supabase/cookies");

const PASSWORD = "frase-de-prueba-ficticia-1";
const EMAIL = "ana.ejemplo@ejemplo-ficticio.test";

beforeAll(async () => {
  fake = await startFakeSupabase();
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", fake.url);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", FAKE.publishableKey);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fetch(`${fake.url}/__test/reset`, { method: "POST" });
  jar.cookies.clear();
  jar.headers.clear();
  jar.headers.set("origin", "http://localhost:3000");
  jar.headers.set("host", "localhost:3000");
});

const outbox = async () => (await (await fetch(`${fake.url}/__test/outbox`)).json()) as { to: string; type: string; tokenHash: string; redirectTo: string | null }[];
const authCookies = () => [...jar.cookies.keys()].filter((n) => /^sb-[a-z0-9]+-auth-token(\.\d+)?$/.test(n));
const cookieHeader = () => [...jar.cookies].map(([n, c]) => `${n}=${c.value}`).join("; ");
const confirm = (query: string) => confirmRoute(new NextRequest(`http://localhost:3000/auth/confirm?${query}`));
const page = (path: string, withCookies = true) => new NextRequest(`http://localhost:3000${path}`, { headers: withCookies ? { cookie: cookieHeader() } : {} });

/** A verified, signed-in user (register → email link → session cookies). */
async function verifiedUser(email = EMAIL, password = PASSWORD) {
  expect(await actions.cloudSignUp({ email, password, confirmation: password, fullName: "Ana Ejemplo", preferredCurrency: "USD" })).toEqual({ ok: true, needsVerification: true });
  const link = (await outbox()).findLast((m) => m.to === email && m.type === "signup")!;
  const res = await confirm(`token_hash=${link.tokenHash}&type=email`);
  expect(res.status).toBe(303);
  return res;
}

describe("registration and email verification", () => {
  it("registers, sends the verification link to /auth/confirm, and opens no session before verifying", async () => {
    const result = await actions.cloudSignUp({ email: EMAIL, password: PASSWORD, confirmation: PASSWORD, fullName: "Ana Ejemplo", preferredCurrency: "USD" });
    expect(result).toEqual({ ok: true, needsVerification: true });
    expect(authCookies()).toEqual([]);
    const [mail] = await outbox();
    expect(mail).toMatchObject({ to: EMAIL, type: "signup", redirectTo: "http://localhost:3000/auth/confirm" });
    // Metadata read by public.initialize_user() (database/sql/06).
    const state = (await (await fetch(`${fake.url}/__test/state`)).json()) as { users: { confirmed: boolean }[] };
    expect(state.users).toEqual([expect.objectContaining({ confirmed: false })]);
    expect(await actions.cloudSignIn({ email: EMAIL, password: PASSWORD })).toEqual({ ok: false, code: "email-not-confirmed" });
  });

  it("answers an already registered email exactly like a new one (no account enumeration)", async () => {
    await actions.cloudSignUp({ email: EMAIL, password: PASSWORD, confirmation: PASSWORD });
    const again = await actions.cloudSignUp({ email: EMAIL, password: "otra-frase-ficticia-2", confirmation: "otra-frase-ficticia-2" });
    expect(again).toEqual({ ok: true, needsVerification: true });
    expect(await outbox()).toHaveLength(1);
  });

  it("validates input before any network call", async () => {
    const before = fake.state.requests.length;
    expect(await actions.cloudSignUp({ email: "no-es-correo", password: PASSWORD, confirmation: PASSWORD })).toEqual({ ok: false, code: "invalid-input" });
    expect(await actions.cloudSignUp({ email: EMAIL, password: "corta", confirmation: "corta" })).toEqual({ ok: false, code: "weak-password" });
    expect(await actions.cloudSignUp({ email: EMAIL, password: PASSWORD, confirmation: "distinta-ficticia" })).toEqual({ ok: false, code: "invalid-input" });
    expect(await actions.cloudSignUp({ email: 42, password: null })).toEqual({ ok: false, code: "invalid-input" });
    expect(fake.state.requests.length).toBe(before);
  });

  it("the email link verifies the address and opens a session in HttpOnly, SameSite=Lax cookies", async () => {
    const res = await verifiedUser();
    expect(new URL(res.headers.get("location")!).pathname + new URL(res.headers.get("location")!).search).toBe("/?verificado=1");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const names = authCookies();
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const { options } = jar.cookies.get(name)!;
      expect(options).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });
    }
  });

  it("a used, forged or malformed link is refused with a neutral message", async () => {
    await actions.cloudSignUp({ email: EMAIL, password: PASSWORD, confirmation: PASSWORD });
    const [mail] = await outbox();
    await confirm(`token_hash=${mail!.tokenHash}&type=email`);
    jar.cookies.clear();
    for (const query of [`token_hash=${mail!.tokenHash}&type=email`, "token_hash=ffffffffffffffffffff&type=email", "token_hash=<script>&type=email", "type=email", `token_hash=${mail!.tokenHash}&type=desconocido`]) {
      const res = await confirm(query);
      expect(res.headers.get("location")).toBe("http://localhost:3000/entrar?motivo=enlace-invalido");
      expect(authCookies()).toEqual([]);
    }
  });

  it("never redirects an email link outside the app (open redirect)", async () => {
    await actions.cloudSignUp({ email: EMAIL, password: PASSWORD, confirmation: PASSWORD });
    const [mail] = await outbox();
    const res = await confirm(`token_hash=${mail!.tokenHash}&type=email&next=//malicioso.example/x`);
    expect(new URL(res.headers.get("location")!).origin).toBe("http://localhost:3000");
    expect(new URL(res.headers.get("location")!).pathname).toBe("/");
  });

  it("resend answers the same for unknown, verified and pending addresses", async () => {
    await actions.cloudSignUp({ email: EMAIL, password: PASSWORD, confirmation: PASSWORD });
    for (const email of [EMAIL, "nadie@ejemplo-ficticio.test"]) expect(await actions.cloudResendVerification({ email })).toEqual({ ok: true });
    expect((await outbox()).filter((m) => m.type === "signup")).toHaveLength(2); // only the pending address got one
  });
});

describe("login, session and logout", () => {
  it("rejects invalid credentials with one neutral code (unknown email and wrong password alike)", async () => {
    await verifiedUser();
    jar.cookies.clear();
    expect(await actions.cloudSignIn({ email: EMAIL, password: "incorrecta-ficticia" })).toEqual({ ok: false, code: "invalid-credentials" });
    expect(await actions.cloudSignIn({ email: "nadie@ejemplo-ficticio.test", password: PASSWORD })).toEqual({ ok: false, code: "invalid-credentials" });
    expect(await actions.cloudSignIn({ email: { $ne: "" }, password: PASSWORD })).toEqual({ ok: false, code: "invalid-credentials" });
    expect(authCookies()).toEqual([]);
  });

  it("valid login → session cookies; /api/auth/session returns who, never a token", async () => {
    await verifiedUser();
    jar.cookies.clear();
    const login = await actions.cloudSignIn({ email: EMAIL.toUpperCase(), password: PASSWORD });
    expect(login).toMatchObject({ ok: true, user: { email: EMAIL, emailConfirmed: true, fullName: "Ana Ejemplo" } });
    expect(JSON.stringify(login)).not.toMatch(/access_token|refresh_token|eyJ/);
    const res = await sessionRoute();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ state: "authenticated", user: { email: EMAIL, emailConfirmed: true } });
    expect(text).not.toMatch(/access_token|refresh_token|eyJ|password/);
  });

  it("the session persists across requests and is refreshed when the access token expires", async () => {
    await fetch(`${fake.url}/__test/toggle`, { method: "POST", body: JSON.stringify({ accessTtl: 1 }) });
    await verifiedUser();
    await new Promise((r) => setTimeout(r, 1200));
    const before = cookieHeader();
    const res = await sessionRoute();
    expect(res.status).toBe(200); // refresh_token grant happened on the server
    expect(cookieHeader()).not.toBe(before);
    expect(fake.state.requests.some((r) => r.path === "/auth/v1/token")).toBe(true);
  });

  it("logout ends the server session and clears the cookies", async () => {
    await verifiedUser();
    expect(await actions.cloudSignOut("local")).toEqual({ ok: true });
    expect(authCookies()).toEqual([]);
    expect((await sessionRoute()).status).toBe(401);
  });

  it("global logout ends the sessions of other devices too", async () => {
    await verifiedUser();
    const deviceA = new Map(jar.cookies);
    jar.cookies.clear();
    await actions.cloudSignIn({ email: EMAIL, password: PASSWORD });
    expect(await actions.cloudSignOut("global")).toEqual({ ok: true });
    jar.cookies.clear();
    for (const [k, v] of deviceA) jar.cookies.set(k, v);
    expect((await sessionRoute()).status).toBe(401);
  });

  it("an expired or revoked session is reported as anonymous (401), not as an error", async () => {
    await verifiedUser();
    await fetch(`${fake.url}/__test/expire-all`, { method: "POST" });
    expect((await sessionRoute()).status).toBe(401);
  });

  it("an unreachable Auth server is 'unavailable' (503) — never confused with signed out", async () => {
    await verifiedUser();
    await fetch(`${fake.url}/__test/toggle`, { method: "POST", body: JSON.stringify({ authDown: true }) });
    const res = await sessionRoute();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ state: "unavailable" });
  });
});

describe("route protection on the server (proxy)", () => {
  const config = () => parseSupabaseConfig();

  it("redirects an unauthenticated request for any private page to /entrar, keeping the destination", async () => {
    for (const path of ["/", "/cuentas", "/transacciones?tipo=gasto", "/perfil", "/configuracion", "/ruta-desconocida"]) {
      const res = await protectRequest(page(path, false), config());
      expect(res.status).toBe(307);
      const location = new URL(res.headers.get("location")!);
      expect(location.pathname).toBe("/entrar");
      if (path !== "/") expect(location.searchParams.get("next")).toBe(path);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  it("leaves public pages, email links and API routes alone", async () => {
    for (const path of ["/entrar", "/registro", "/recuperar", "/restablecer", "/verificar", "/auth/confirm", "/offline", "/api/auth/session", "/api/health/supabase"]) {
      const res = await protectRequest(page(path, false), config());
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("lets a verified session through and marks an invalid one as expired", async () => {
    await verifiedUser();
    expect((await protectRequest(page("/cuentas"), config())).headers.get("location")).toBeNull();
    await fetch(`${fake.url}/__test/expire-all`, { method: "POST" });
    const res = await protectRequest(page("/cuentas"), config());
    expect(new URL(res.headers.get("location")!).searchParams.get("motivo")).toBe("expired");
  });

  it("with the Auth server unreachable, a request carrying a session goes through (offline-first client decides)", async () => {
    await verifiedUser();
    await fetch(`${fake.url}/__test/toggle`, { method: "POST", body: JSON.stringify({ authDown: true }) });
    await fetch(`${fake.url}/__test/toggle`, { method: "POST", body: JSON.stringify({ accessTtl: 0 }) });
    expect((await protectRequest(page("/cuentas"), config())).headers.get("location")).toBeNull();
    expect((await protectRequest(page("/cuentas", false), config())).status).toBe(307);
  });

  it("does nothing when Supabase is not configured (local mode)", async () => {
    const res = await protectRequest(page("/cuentas", false), parseSupabaseConfig({}));
    expect(res.headers.get("location")).toBeNull();
  });
});

describe("password recovery and change", () => {
  it("recovery answers the same for unknown emails and only mails existing accounts", async () => {
    await verifiedUser();
    for (const email of [EMAIL, "nadie@ejemplo-ficticio.test"]) expect(await actions.cloudRequestReset({ email })).toEqual({ ok: true });
    expect((await outbox()).filter((m) => m.type === "recovery").map((m) => m.to)).toEqual([EMAIL]);
  });

  it("recovery link → /restablecer → new password without the old one; old password stops working", async () => {
    await verifiedUser();
    await actions.cloudSignOut("local");
    await actions.cloudRequestReset({ email: EMAIL });
    const link = (await outbox()).find((m) => m.type === "recovery")!;
    expect(link.redirectTo).toBe("http://localhost:3000/auth/confirm");
    const res = await confirm(`token_hash=${link.tokenHash}&type=recovery`);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/restablecer");
    const next = "nueva-frase-ficticia-3";
    expect(await actions.cloudChangePassword({ newPassword: next, confirmation: next })).toEqual({ ok: true });
    await actions.cloudSignOut("local");
    expect(await actions.cloudSignIn({ email: EMAIL, password: PASSWORD })).toEqual({ ok: false, code: "invalid-credentials" });
    expect(await actions.cloudSignIn({ email: EMAIL, password: next })).toMatchObject({ ok: true });
  });

  it("an ordinary session cannot set a password without the current one (stolen-session guard)", async () => {
    await verifiedUser(); // amr "otp", not "recovery"
    const next = "nueva-frase-ficticia-4";
    expect(await actions.cloudChangePassword({ newPassword: next, confirmation: next })).toEqual({ ok: false, code: "session-missing" });
    jar.cookies.clear();
    await actions.cloudSignIn({ email: EMAIL, password: PASSWORD }); // amr "password"
    expect(await actions.cloudChangePassword({ newPassword: next, confirmation: next })).toEqual({ ok: false, code: "session-missing" });
  });

  it("changing the password re-verifies the current one", async () => {
    await verifiedUser();
    const next = "nueva-frase-ficticia-5";
    expect(await actions.cloudChangePassword({ currentPassword: "incorrecta-ficticia", newPassword: next, confirmation: next })).toEqual({ ok: false, code: "invalid-credentials" });
    expect(await actions.cloudChangePassword({ currentPassword: PASSWORD, newPassword: PASSWORD, confirmation: PASSWORD })).toEqual({ ok: false, code: "same-password" });
    expect(await actions.cloudChangePassword({ currentPassword: PASSWORD, newPassword: "corta", confirmation: "corta" })).toEqual({ ok: false, code: "weak-password" });
    expect(await actions.cloudChangePassword({ currentPassword: PASSWORD, newPassword: next, confirmation: next })).toEqual({ ok: true });
  });

  it("without a session nothing can be changed", async () => {
    const next = "nueva-frase-ficticia-6";
    expect(await actions.cloudChangePassword({ currentPassword: PASSWORD, newPassword: next, confirmation: next })).toEqual({ ok: false, code: "session-missing" });
    expect(await data.saveCloudPreferences({ profile: { fullName: "X", phone: "", country: "", region: "" } })).toEqual({ ok: false, code: "session-missing" });
    expect(await data.loadCloudData()).toEqual({ ok: false, code: "session-missing" });
    expect(await data.applyCloudChanges([])).toEqual({ ok: false, code: "session-missing" });
    expect(await data.fetchCloudRecords("accounts", [])).toEqual({ ok: false, code: "session-missing" });
    expect(await data.pushCloudOperations("dev-1", [])).toEqual({ ok: false, code: "session-missing" });
    expect(await data.pullCloudChanges("2026-11-29T10:00:00Z")).toEqual({ ok: false, code: "session-missing" });
  });
});

/* Step 18: the browser encrypts before calling the Server Actions and decrypts what comes back.
   These helpers play that role with a real test keyring (AES-256-GCM); the server never sees a key. */
let kr: Keyring;
beforeAll(async () => {
  const urk = generateRootKey();
  const root = await importRootKey(urk);
  const material = { rootVersion: 1, activeKeyVersion: 1, envelopes: [], dataKeys: [await wrapDataKey("browser-user", root, 1, generateDataKey(), 1)] };
  kr = await Keyring.open("browser-user", root, material);
});
type Rec = Record<string, unknown>;
const apply = async (changes: { entity: string; kind: string; record: Rec; baseRev: number | null }[]) =>
  data.applyCloudChanges(await Promise.all(changes.map(async (c) => (c.kind === "delete" ? c : { ...c, record: await kr.sealRecord(c.entity as EntityName, c.record) }))));
const push = async (device: string, ops: { entity: string; kind: string; record: Rec; operationId: string; baseRev: number | null; createdAt: string }[]) =>
  data.pushCloudOperations(device, await Promise.all(ops.map(async (o) => (o.kind === "delete" ? o : { ...o, record: await kr.sealRecord(o.entity as EntityName, o.record) }))));
async function openRecords<T extends { records: Record<string, Rec[]> }>(x: T): Promise<T> {
  const records: Record<string, Rec[]> = {};
  for (const [e, rows] of Object.entries(x.records)) records[e] = await Promise.all(rows.map((r) => kr.openRecord(e as EntityName, r)));
  return { ...x, records };
}
const load = async () => {
  const r = await data.loadCloudData();
  if (!r.ok) return r;
  const snapshot = await openRecords(r.snapshot as never as { records: Record<string, Rec[]>; profile: Rec });
  return { ...r, snapshot: { ...r.snapshot, ...snapshot, profile: await kr.openProfileFields(String(r.snapshot.profile.id), r.snapshot.profile as never) } } as unknown as typeof r;
};
const pull = async (since: string) => {
  const r = await data.pullCloudChanges(since);
  return r.ok ? ({ ...r, ...(await openRecords(r as never as { records: Record<string, Rec[]> })) } as typeof r) : r;
};
const prefs = async (input: { profile?: Rec; display?: Rec; settings?: Rec }) => {
  if (!input.profile) return data.saveCloudPreferences(input);
  const l = await data.loadCloudData();
  const id = l.ok ? String(l.snapshot.profile.id) : "";
  return data.saveCloudPreferences({ ...input, profile: await kr.sealProfileFields(id, input.profile) });
};

describe("cloud data (Step 16: Server Actions → PostgREST / aureon_apply_changes)", () => {
  const ID = (n: number) => `0193c000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
  const account = (n: number, over: Record<string, unknown> = {}) => ({
    id: ID(n), name: `EJEMPLO-FICTICIO Cuenta ${n}`, institution: null, accountType: "cash", currency: "ARS", initialBalance: 1_000_00,
    openingDate: null, status: "active", createdAt: "2026-11-28T10:00:00-03:00", updatedAt: "2026-11-28T10:00:00-03:00", deletedAt: null, rev: 1, deviceId: "dispositivo-ficticio", ...over,
  });
  const insert = (record: Record<string, unknown>, kind = "insert") => ({ entity: "accounts", kind, record, baseRev: null });
  const restCalls = (from: number) => fake.state.requests.slice(from).filter((r) => r.path.startsWith("/rest/"));

  it("an empty account loads with default settings and the profile of the signed-in user", async () => {
    await verifiedUser();
    const r = await load();
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    for (const rows of Object.values(r.snapshot.records)) expect(rows).toEqual([]);
    expect(r.snapshot.settings.baseCurrency).toBe("ARS");
    expect(r.snapshot.profile).toMatchObject({ fullName: "Ana Ejemplo", email: "" }); // the login email stays in Supabase Auth
  });

  it("loads every row even when the project's PostgREST max rows is smaller than a page (Step 20, F-07)", async () => {
    await verifiedUser();
    expect(await apply(Array.from({ length: 7 }, (_, i) => insert(account(i + 1))))).toMatchObject({ ok: true, applied: 7 });
    fake.state.maxRows = 3; // a project configured with "max rows" = 3: every response is cut short
    try {
      const r = await load();
      expect(r.ok && r.snapshot.records.accounts.map((a) => a.id)).toEqual(Array.from({ length: 7 }, (_, i) => ID(i + 1)));
    } finally {
      fake.state.maxRows = Infinity;
    }
  });

  it("create, update (optimistic rev) and delete; a stale revision is a conflict", async () => {
    await verifiedUser();
    expect(await apply([insert(account(1))])).toEqual({ ok: true, applied: 1, skipped: 0 });
    expect(await apply([{ entity: "accounts", kind: "update", record: account(1, { name: "EJEMPLO-FICTICIO Editada", rev: 2 }), baseRev: 1 }])).toMatchObject({ ok: true, applied: 1 });
    expect(await apply([{ entity: "accounts", kind: "update", record: account(1, { name: "Vieja", rev: 2 }), baseRev: 1 }])).toEqual({ ok: false, code: "conflict" });
    const loaded = await load();
    expect(loaded.ok && loaded.snapshot.records.accounts.map((a) => [a.name, a.rev])).toEqual([["EJEMPLO-FICTICIO Editada", 2]]);
    expect(await apply([{ entity: "accounts", kind: "delete", record: { id: ID(1) }, baseRev: null }])).toMatchObject({ ok: true, applied: 1 });
  });

  it("the batch is atomic: one invalid change and nothing is written", async () => {
    await verifiedUser();
    await apply([insert(account(1))]);
    const r = await apply([insert(account(2)), { entity: "accounts", kind: "update", record: account(1, { rev: 3 }), baseRev: 9 }]);
    expect(r).toEqual({ ok: false, code: "conflict" });
    const loaded = await load();
    expect(loaded.ok && loaded.snapshot.records.accounts).toHaveLength(1);
  });

  it("refuses invalid records and any attempt to choose the owner — before reaching the database", async () => {
    await verifiedUser();
    const before = fake.state.requests.length;
    for (const bad of [
      [insert(account(1, { user_id: "0193b000-0000-4000-8000-0000000000ff" }))], // strict schema: no user_id from the client
      [insert(account(1, { initialBalance: 10.5 }))], // minor units only
      [insert(account(1, { name: "EJEMPLO-FICTICIO en claro" }))], // Step 18: sensitive text must arrive encrypted
      [{ entity: "profiles", kind: "insert", record: {}, baseRev: null }], // closed table list
      Array.from({ length: 1001 }, (_, i) => insert(account(i + 10))),
    ]) {
      expect(await data.applyCloudChanges(bad)).toMatchObject({ ok: false, code: "invalid-input" }); // raw: never sealed
    }
    expect(restCalls(before)).toEqual([]);
  });

  it("user isolation: another user sees nothing, cannot take over an id, and cannot read it by id", async () => {
    await verifiedUser();
    await apply([insert(account(1))]);
    await actions.cloudSignOut("local");
    await verifiedUser("bruno@ejemplo-ficticio.test");
    const loaded = await load();
    expect(loaded.ok && loaded.snapshot.records.accounts).toEqual([]);
    expect(await data.fetchCloudRecords("accounts", [ID(1)])).toEqual({ ok: true, records: [] });
    expect(await apply([insert(account(1, { name: "Intruso" }), "insert_if_absent")])).toEqual({ ok: true, applied: 0, skipped: 1 });
    expect(await apply([{ entity: "accounts", kind: "update", record: account(1, { name: "Intruso", rev: 2 }), baseRev: 1 }])).toEqual({ ok: false, code: "conflict" });
    expect(await apply([{ entity: "accounts", kind: "delete", record: { id: ID(1) }, baseRev: null }])).toEqual({ ok: true, applied: 0, skipped: 1 });
    const anaRow = [...(fake.state.rows.get("accounts")?.values() ?? [])].find((r) => r.id === ID(1))!;
    expect(anaRow).toMatchObject({ rev: 1 });
    expect(String(anaRow.name)).toMatch(/^enc:v1:A256GCM:k1:/); // the database only has the envelope
    expect(await kr.openField("accounts", ID(1), "name", String(anaRow.name))).toBe("EJEMPLO-FICTICIO Cuenta 1");
  });

  it("financial integrity: the sample data survive the round trip through the real client and HTTP", async () => {
    await verifiedUser();
    const { dataSet } = await samplePublication();
    const records = {
      accounts: dataSet.accounts, categories: dataSet.categories, cards: dataSet.cards, recurrences: dataSet.recurrences, bills: dataSet.bills,
      transactions: Object.values(dataSet.transactions).flat(), budgets: Object.values(dataSet.budgets).flat(), goals: dataSet.goals, goalContributions: dataSet.goalContributions,
    } as Record<EntityName, Record<string, unknown>[]>;
    const changes = ENTITY_WRITE_ORDER.flatMap((entity) => [...records[entity]].sort((a, b) => Number(a.parentId != null) - Number(b.parentId != null)).map((record) => ({ entity, kind: "insert", record, baseRev: null })));
    for (let i = 0; i < changes.length; i += 1000) expect(await apply(changes.slice(i, i + 1000))).toMatchObject({ ok: true });
    const loaded = await load();
    if (!loaded.ok) throw new Error(loaded.code);
    for (const entity of ENTITY_WRITE_ORDER) {
      const byId = new Map((loaded.snapshot.records[entity] as Record<string, unknown>[]).map((r) => [String(r.id), r]));
      expect(byId.size).toBe(records[entity].length);
      for (const r of records[entity]) expect(sameRecord(entity, r, byId.get(String(r.id)))).toBe(true);
    }
  });

  it("preferences: settings and profile fields are saved; unknown fields are refused", async () => {
    await verifiedUser();
    expect(await prefs({ profile: { fullName: "Ana E. Ejemplo", phone: "+54 11 5555-0000", country: "AR", region: "Córdoba" }, display: { secondaryCurrency: "USD", language: "es-AR", dateFormat: "yyyy-MM-dd" } })).toEqual({ ok: true });
    const loaded = await load();
    expect(loaded.ok && loaded.snapshot.profile).toMatchObject({ fullName: "Ana E. Ejemplo", country: "AR", region: "Córdoba", secondaryCurrency: "USD", dateFormat: "yyyy-MM-dd" });
    const before = fake.state.requests.length;
    for (const bad of [{ profile: { fullName: "A", phone: "", country: "", region: "", email: "x@y.z" } }, { profile: { fullName: "A", phone: "letras", country: "", region: "" } }, { password: "x" }]) {
      expect(await data.saveCloudPreferences(bad)).toEqual({ ok: false, code: "invalid-input" });
    }
    expect(restCalls(before)).toEqual([]);
  });

  it("reports a database without SQL 10 or SQL 09 with safe codes", async () => {
    await verifiedUser();
    await fetch(`${fake.url}/__test/toggle`, { method: "POST", body: JSON.stringify({ dataApi: false, profilesPolicies: false }) });
    expect(await apply([insert(account(1))])).toEqual({ ok: false, code: "not-installed" });
    expect(await data.saveCloudPreferences({ profile: { fullName: await kr.sealField("profiles", "x", "fullName", "A"), phone: "", country: "", region: "" } })).toEqual({ ok: false, code: "forbidden" });
  });
});

describe("synchronization (Step 17: aureon_sync_push / aureon_sync_pull through the real client)", () => {
  const ID = (n: number) => `0193c000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
  const OP = (n: number) => `0193d000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
  const account = (n: number, over: Record<string, unknown> = {}) => ({
    id: ID(n), name: `EJEMPLO-FICTICIO Cuenta ${n}`, institution: null, accountType: "cash", currency: "ARS", initialBalance: 1_000_00,
    openingDate: null, status: "active", createdAt: "2026-11-29T10:00:00-03:00", updatedAt: "2026-11-29T10:00:00-03:00", deletedAt: null, rev: 1, deviceId: "dispositivo-ficticio", ...over,
  });
  const op = (n: number, kind: string, record: Record<string, unknown>, baseRev: number | null = null) => ({ operationId: OP(n), entity: "accounts", kind, record, baseRev, createdAt: "2026-11-29T10:00:00-03:00" });

  it("a push is idempotent by operation id (a lost response retried does not apply twice)", async () => {
    await verifiedUser();
    expect(await push("dev-1", [op(1, "insert", account(1))])).toMatchObject({ ok: true, applied: 1, duplicates: 0 });
    expect(await push("dev-1", [op(1, "insert", account(1))])).toMatchObject({ ok: true, applied: 0, duplicates: 1 });
    const loaded = await load();
    expect(loaded.ok && loaded.snapshot.records.accounts).toHaveLength(1);
  });

  it("a stale revision is a conflict; a deleted record is not re-created (tombstone)", async () => {
    await verifiedUser();
    await push("dev-1", [op(1, "insert", account(1)), op(2, "update", account(1, { name: "EJEMPLO-FICTICIO B", rev: 2 }), 1)]);
    expect(await push("dev-2", [op(3, "update", account(1, { name: "VIEJA", rev: 2 }), 1)])).toEqual({ ok: false, code: "conflict" });
    await push("dev-1", [op(4, "delete", { id: ID(1) })]);
    expect(await push("dev-2", [op(5, "insert", account(1))])).toMatchObject({ ok: true, applied: 0, tombstoned: 1 });
    const loaded = await load();
    expect(loaded.ok && loaded.snapshot.records.accounts).toEqual([]);
  });

  it("the pull returns only what changed since the cursor, plus deletions, never another user's rows", async () => {
    await verifiedUser();
    await push("dev-1", [op(1, "insert", account(1)), op(2, "insert", account(2))]);
    const first = await pull("2000-01-01T00:00:00Z");
    expect(first.ok && first.records.accounts.map((a) => a.id).sort()).toEqual([ID(1), ID(2)]);
    const cursor = first.ok ? first.cursor : "";
    expect(await pull(cursor)).toMatchObject({ ok: true, deleted: [] });
    const again = await pull(cursor);
    expect(again.ok && again.records.accounts).toEqual([]);
    await push("dev-1", [op(3, "update", account(2, { name: "EJEMPLO-FICTICIO Cambiada", rev: 2 }), 1), op(4, "delete", { id: ID(1) })]);
    const next = await pull(cursor);
    expect(next.ok && next.records.accounts.map((a) => a.name)).toEqual(["EJEMPLO-FICTICIO Cambiada"]);
    expect(next.ok && next.deleted).toEqual([{ entity: "accounts", id: ID(1) }]);

    await actions.cloudSignOut("local");
    await verifiedUser("bruno@ejemplo-ficticio.test");
    const other = await pull("2000-01-01T00:00:00Z");
    expect(other.ok && other.records.accounts).toEqual([]);
    expect(other.ok && other.deleted).toEqual([]);
    expect(await push("dev-b", [op(1, "insert", account(9))])).toEqual({ ok: false, code: "rejected" }); // Ana's operation id
  });

  it("refuses invalid input before reaching the database, and reports a database without SQL 11", async () => {
    await verifiedUser();
    const before = fake.state.requests.length;
    for (const [device, ops] of [
      ["dev-1", [op(1, "insert", account(1, { user_id: "0193b000-0000-4000-8000-0000000000ff" }))]],
      ["dev-1", [{ ...op(1, "insert", account(1)), operationId: "no-es-uuid" }]],
      ["dev-1", [op(1, "upsert", account(1))]],
      ["dispositivo con espacios", [op(1, "insert", account(1))]],
      ["dev-1", []],
    ] as const) {
      expect(await data.pushCloudOperations(device, ops)).toMatchObject({ ok: false, code: "invalid-input" });
    }
    expect(await data.pullCloudChanges("ayer")).toEqual({ ok: false, code: "invalid-input" });
    expect(fake.state.requests.slice(before).filter((r) => r.path.startsWith("/rest/"))).toEqual([]);
    await fetch(`${fake.url}/__test/toggle`, { method: "POST", body: JSON.stringify({ syncApi: false }) });
    expect(await push("dev-1", [op(1, "insert", account(1))])).toEqual({ ok: false, code: "not-installed" });
    expect(await data.pullCloudChanges("2000-01-01T00:00:00Z")).toEqual({ ok: false, code: "not-installed" });
  });
});

describe("encryption keys (Step 18: Server Actions → aureon_keys_*)", () => {
  async function material(userId: string, passphraseless = true) {
    const urk = generateRootKey();
    const root = await importRootKey(urk);
    const code = generateRecoveryCode();
    const recovery = await sealRootWithRecovery(userId, urk, 1, code);
    const second = passphraseless ? { ...(await sealRootWithRecovery(userId, urk, 1, generateRecoveryCode())), kind: "passphrase" as const, kdf: "PBKDF2-SHA256" as const, iterations: 600000 } : recovery;
    return { envelopes: [second, recovery], dataKey: await wrapDataKey(userId, root, 1, generateDataKey(), 1), root };
  }
  // The user id only enters the AAD of the wraps (checked in the browser); any fixed id works here.
  const userId = async () => "0193c000-0000-7000-8000-0000000018aa";

  it("no material before setup; setup stores only wrapped keys; a second setup is refused", async () => {
    await verifiedUser();
    expect(await data.getCloudKeyMaterial()).toEqual({ ok: true, material: null, purgePending: false });
    const m = await material(await userId());
    expect(await data.setupCloudKeys({ envelopes: m.envelopes, dataKey: m.dataKey })).toEqual({ ok: true });
    const r = await data.getCloudKeyMaterial();
    expect(r).toMatchObject({ ok: true, purgePending: false, material: { rootVersion: 1, activeKeyVersion: 1 } });
    expect(r.ok && r.material!.envelopes.map((e) => e.kind).sort()).toEqual(["passphrase", "recovery"]);
    expect(await data.setupCloudKeys({ envelopes: m.envelopes, dataKey: m.dataKey })).toMatchObject({ ok: false });
  });

  it("refuses malformed or weak material before reaching the database", async () => {
    await verifiedUser();
    const m = await material(await userId());
    const before = fake.state.requests.length;
    for (const bad of [
      { envelopes: [m.envelopes[0]], dataKey: m.dataKey },
      { envelopes: [{ ...m.envelopes[0], iterations: 1000 }, m.envelopes[1]], dataKey: m.dataKey },
      { envelopes: m.envelopes, dataKey: { ...m.dataKey, wrappedKey: "corto" } },
      { envelopes: m.envelopes, dataKey: { ...m.dataKey, raw: "x" } },
    ]) expect(await data.setupCloudKeys(bad)).toEqual({ ok: false, code: "invalid-input" });
    expect(fake.state.requests.slice(before).filter((r) => r.path.startsWith("/rest/"))).toEqual([]);
  });

  it("data key rotation and a stale rotation (conflict); purge; per-user isolation", async () => {
    await verifiedUser();
    const uid = await userId();
    const m = await material(uid);
    await data.setupCloudKeys({ envelopes: m.envelopes, dataKey: m.dataKey });
    const k2 = await wrapDataKey(uid, m.root, 1, generateDataKey(), 2);
    expect(await data.addCloudDataKey(1, k2)).toEqual({ ok: true });
    expect(await data.addCloudDataKey(1, k2)).toEqual({ ok: false, code: "conflict" });
    expect(await data.purgeCloudKeys(1)).toEqual({ ok: true });
    await actions.cloudSignOut("local");
    await verifiedUser("bruno@ejemplo-ficticio.test");
    expect(await data.getCloudKeyMaterial()).toEqual({ ok: true, material: null, purgePending: false }); // Ana's keys invisible
  });

  it("the signup name leaves Supabase Auth metadata after the profile is encrypted", async () => {
    await verifiedUser();
    expect(await data.scrubCloudSignupName()).toEqual({ ok: true });
    const u = [...fake.state.users.values()].find((x) => x.email === EMAIL)!;
    expect(u.meta?.full_name).toBeUndefined();
  });
});

describe("cookie security settings", () => {
  it("HttpOnly and SameSite=Lax always; Secure in production", () => {
    expect(supabaseCookieOptions()).toMatchObject({ httpOnly: true, sameSite: "lax", secure: false, path: "/" });
    vi.stubEnv("NODE_ENV", "production");
    expect(supabaseCookieOptions()).toMatchObject({ httpOnly: true, secure: true });
    vi.stubEnv("NODE_ENV", "test");
  });

  it("results never carry provider messages, tokens or stack traces", async () => {
    const results = [
      await actions.cloudSignIn({ email: EMAIL, password: "x" }),
      await actions.cloudSignUp({ email: EMAIL, password: "x", confirmation: "x" }),
      await actions.cloudRequestReset({ email: "x" }),
    ];
    for (const r of results) {
      expect(Object.keys(r).sort()).toEqual(r.ok ? expect.any(Array) : ["code", "ok"]);
      expect(JSON.stringify(r)).not.toMatch(/Invalid login|stack|token/i);
    }
  });
});
