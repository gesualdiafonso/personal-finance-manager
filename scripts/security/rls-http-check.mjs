#!/usr/bin/env node
/**
 * AUREON — Step 15: RLS isolation check over HTTP with REAL Supabase Auth sessions.
 *
 * Signs in two DEDICATED TEST accounts (A and B) with email + password through Supabase Auth,
 * then uses the public Data API (PostgREST) exactly like the app would — publishable key + the
 * user's access token — to check that neither user can read, change, delete or reference the
 * other's rows, and that requests without a session get nothing.
 *
 * Run it YOURSELF against a development project after security/02–06 and 08 = 0 failures:
 *
 *   SUPABASE_URL=https://<ref>.supabase.co \
 *   SUPABASE_PUBLISHABLE_KEY=sb_publishable_… \
 *   RLS_TEST_A_EMAIL=… RLS_TEST_A_PASSWORD=… \
 *   RLS_TEST_B_EMAIL=… RLS_TEST_B_PASSWORD=… \
 *   node scripts/security/rls-http-check.mjs --confirm-test-accounts
 *
 * Safety:
 * - refuses privileged keys (sb_secret_…, service_role JWT): RLS must be tested as a client;
 * - writes ONLY rows with fixed fictitious ids (EJEMPLO-FICTICIO), owned by A or B, and deletes
 *   them at the end (also when a check fails). Never touches other rows;
 * - the two accounts must be test accounts you created (verified email), not real users;
 * - nothing is logged except check names and PASS/FAIL (no tokens, no passwords).
 */
import { createClient } from "@supabase/supabase-js";

const env = process.env;
const url = env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.SUPABASE_PUBLISHABLE_KEY ?? env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const users = {
  A: { email: env.RLS_TEST_A_EMAIL, password: env.RLS_TEST_A_PASSWORD },
  B: { email: env.RLS_TEST_B_EMAIL, password: env.RLS_TEST_B_PASSWORD },
};

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(2);
}

if (!process.argv.includes("--confirm-test-accounts")) {
  fail("Add --confirm-test-accounts to confirm A and B are dedicated test accounts (rows with fictitious ids are created and removed).");
}
if (!url || !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(url)) fail("SUPABASE_URL is missing or not https.");
if (!key) fail("SUPABASE_PUBLISHABLE_KEY is missing.");
if (/^sb_secret_/.test(key) || /service_role/.test(Buffer.from(key.split(".")[1] ?? "", "base64url").toString("utf8"))) {
  fail("A privileged key was given. RLS must be tested with the publishable key, as a client.");
}
for (const [name, u] of Object.entries(users)) if (!u.email || !u.password) fail(`RLS_TEST_${name}_EMAIL / RLS_TEST_${name}_PASSWORD are missing.`);
if (users.A.email === users.B.email) fail("A and B must be different accounts.");

const options = { auth: { persistSession: false, autoRefreshToken: false } };
const anon = createClient(url, key, options);
const client = { A: createClient(url, key, options), B: createClient(url, key, options) };
const uid = {};
const results = [];
const now = new Date().toISOString();
const ids = (p) => ({
  device: `rls-http-${p}`,
  account: `f9000000-0000-7000-8000-00000000000${p === "a" ? "a" : "b"}`,
  tx: `f9100000-0000-7000-8000-00000000000${p === "a" ? "a" : "b"}`,
});
const I = { A: ids("a"), B: ids("b") };

function record(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : ` — ${detail}`}`);
}
const code = (error) => (error ? String(error.code ?? error.status ?? "error") : "none");

async function seed(who) {
  const c = client[who];
  const x = I[who];
  const steps = [
    ["user_devices", { device_id: x.device, label: "EJEMPLO-FICTICIO" }],
    ["accounts", { id: x.account, name: "EJEMPLO-FICTICIO Caja", account_type: "cash", currency: "ARS", initial_balance: 0, status: "active", rev: 1, created_at: now, updated_at: now, device_id: x.device }],
    ["transactions", { id: x.tx, type: "expense", description: "EJEMPLO-FICTICIO", amount: 100, currency: "ARS", account_id: x.account, date: "2026-11-20", status: "completed", rev: 1, created_at: now, updated_at: now, device_id: x.device }],
  ];
  for (const [table, row] of steps) {
    const { error } = await c.from(table).insert(row);
    record(`${who} inserts its own row in ${table}`, !error, code(error));
  }
}

async function cleanup() {
  for (const who of ["A", "B"]) {
    const c = client[who];
    const x = I[who];
    await c.from("transactions").delete().eq("id", x.tx);
    await c.from("accounts").delete().eq("id", x.account);
    await c.from("user_devices").delete().eq("device_id", x.device);
  }
}

async function main() {
  for (const who of ["A", "B"]) {
    const { data, error } = await client[who].auth.signInWithPassword(users[who]);
    if (error || !data.user) fail(`Sign-in of test account ${who} failed (${code(error)}). Is the email verified?`);
    uid[who] = data.user.id;
  }
  if (uid.A === uid.B) fail("A and B resolved to the same user.");
  await cleanup(); // leftovers of an interrupted run
  try {
    await seed("A");
    await seed("B");
    for (const [who, other] of [["A", "B"], ["B", "A"]]) {
      const c = client[who];
      const own = await c.from("accounts").select("id").eq("id", I[who].account);
      record(`${who} reads its own account`, !own.error && own.data?.length === 1, code(own.error));
      const theirs = await c.from("accounts").select("id").eq("id", I[other].account);
      record(`${who} cannot read ${other}'s account (IDOR by id)`, !theirs.error && theirs.data?.length === 0, code(theirs.error));
      const all = await c.from("transactions").select("user_id");
      record(`${who} sees no foreign transaction at all`, !all.error && all.data.every((r) => r.user_id === uid[who]), code(all.error));
      const profiles = await c.from("profiles").select("id");
      record(`${who} sees only its own profile`, !profiles.error && profiles.data.every((r) => r.id === uid[who]), code(profiles.error));
    }
    const upd = await client.A.from("accounts").update({ name: "INVADIDO", rev: 2 }).eq("id", I.B.account).select("id");
    record("A cannot update B's account (0 rows)", !upd.error && upd.data?.length === 0, code(upd.error));
    const del = await client.A.from("transactions").delete().eq("id", I.B.tx).select("id");
    record("A cannot delete B's transaction (0 rows)", !del.error && del.data?.length === 0, code(del.error));
    const spoof = await client.A.from("accounts").insert({ id: "f9200000-0000-7000-8000-000000000001", user_id: uid.B, name: "x", account_type: "cash", currency: "ARS", initial_balance: 0, status: "active", rev: 1, created_at: now, updated_at: now, device_id: "x" });
    record("A cannot insert a row with B's user_id (42501)", code(spoof.error) === "42501", code(spoof.error));
    const cross = await client.A.from("transactions").insert({ id: "f9200000-0000-7000-8000-000000000002", type: "expense", description: "x", amount: 1, currency: "ARS", account_id: I.B.account, date: "2026-11-20", status: "completed", rev: 1, created_at: now, updated_at: now, device_id: "x" });
    record("A cannot attach a transaction to B's account (23503)", code(cross.error) === "23503", code(cross.error));
    const idChange = await client.A.from("profiles").update({ id: uid.B }).eq("id", uid.A);
    record("A cannot change its profile id (42501)", code(idChange.error) === "42501", code(idChange.error));
    const ownerChange = await client.A.from("accounts").update({ user_id: uid.B }).eq("id", I.A.account);
    record("A cannot hand its account over to B (42501)", code(ownerChange.error) === "42501", code(ownerChange.error));
    const audit = await client.A.from("audit_logs").insert({ user_id: uid.A, table_name: "accounts", record_key: "x", action: "insert" });
    record("A cannot write the audit log (42501)", code(audit.error) === "42501", code(audit.error));
    const rpc = await client.A.rpc("initialize_user", { p_user_id: uid.B, p_metadata: {} });
    record("A cannot call the privileged initialize_user", Boolean(rpc.error), code(rpc.error));
    for (const table of ["accounts", "transactions", "profiles", "audit_logs"]) {
      const r = await anon.from(table).select("*").limit(1);
      record(`without a session, ${table} is not readable`, Boolean(r.error) || (r.data ?? []).length === 0, code(r.error));
    }
    const still = await client.B.from("accounts").select("name").eq("id", I.B.account).single();
    record("B's account is unchanged", !still.error && still.data?.name === "EJEMPLO-FICTICIO Caja", code(still.error));
  } finally {
    await cleanup();
    await Promise.all([client.A.auth.signOut(), client.B.auth.signOut()]);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} PASS`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => fail(`Unexpected error: ${e instanceof Error ? e.message : String(e)}`));
