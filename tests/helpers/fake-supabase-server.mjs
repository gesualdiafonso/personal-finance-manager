// FAKE Supabase Auth (GoTrue) + minimal PostgREST — TESTS ONLY (Steps 14 and 16).
// PostgREST subset: `profiles` (own row, like SQL 09), the 9 financial tables, user_preferences,
// exchange_rate_sets/quotes (rows scoped to the JWT's user, like the RLS policies of Step 15) and
// rpc/aureon_apply_changes (atomic, user_id forced to the caller, AU409 on a stale rev, like
// SQL 10), rpc/aureon_sync_push and rpc/aureon_sync_pull (idempotent by operation id,
// tombstones, incremental pull by server_updated_at, like SQL 11). The real guarantees are
// tested against PostgreSQL in database/tests.
//
// Speaks the subset of the real HTTP API that @supabase/supabase-js calls for email/password
// auth, so the application code runs UNCHANGED against it (real @supabase/ssr, real cookies).
// It is never bundled, never deployed and holds only fictitious users (EJEMPLO-FICTICIO).
// The JWT secret is generated at random on every start: nothing here is a credential.
//
// Test-control endpoints (prefix /__test): outbox of emails, expire/revoke sessions, toggles.
//
// Usage: `node tests/helpers/fake-supabase-server.mjs <port>` (E2E) or startFakeSupabase() (Vitest).
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const b64url = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

const FINANCIAL_TABLES = new Set(["accounts", "categories", "cards", "recurrences", "bills", "transactions", "budgets", "goals", "goal_contributions"]);
const DATA_TABLES = new Set([...FINANCIAL_TABLES, "user_preferences", "exchange_rate_sets", "exchange_rate_quotes"]);
const DEFAULT_PREFERENCES = {
  base_currency: "ARS", secondary_currency: null, timezone: "America/Argentina/Buenos_Aires", locale: "es-AR", number_format: "es-AR",
  first_day_of_week: "monday", language: "es-AR", date_format: "dd/MM/yyyy", enabled_currencies: ["ARS", "USD"],
  default_conversion_mode: "manual", active_rate_set_id: null, provider_enabled: false,
};

export function createFakeSupabase() {
  const secret = randomBytes(32);
  const state = {
    users: new Map(), // email -> user
    sessions: new Map(), // sessionId -> { userId, revoked, amr }
    refresh: new Map(), // refresh token -> sessionId
    tokens: new Map(), // token_hash -> { email, type, used, expiresAt }
    outbox: [], // { to, type, tokenHash, redirectTo }
    profiles: new Map(), // userId -> row
    profilesPolicies: true, // false simulates "SQL 09 not applied" (permission denied)
    rows: new Map(), // table -> Map(key -> row) — every row has user_id (Step 16)
    dataApi: true, // false simulates "SQL 10 not applied" (function not found)
    maxRows: Infinity, // Step 20: PostgREST "max rows" (Supabase → API settings); caps every GET
    syncApi: true, // false simulates "SQL 11 not applied"
    syncOps: new Map(), // operation_id -> { userId, entity, recordKey, op, result, receivedAt }
    devices: new Map(), // userId|deviceId -> { revoked }
    keys: new Map(), // Step 18: userId -> { root_version, active_key_version, rotation_state, envelopes[], dataKeys[] } (wrapped only)
    clock: 0,
    accessTtl: 3600,
    requests: [], // { method, path } — to assert what reached the "server"
    authDown: false, // simulate an unreachable Auth server (503)
  };

  const now = () => Math.floor(Date.now() / 1000);

  function sign(payload) {
    const head = b64url({ alg: "HS256", typ: "JWT" });
    const body = b64url(payload);
    const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
    return `${head}.${body}.${sig}`;
  }
  function verify(token) {
    const parts = String(token ?? "").split(".");
    if (parts.length !== 3) return null;
    const sig = createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest("base64url");
    if (sig !== parts[2]) return null;
    try {
      return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    } catch {
      return null;
    }
  }

  function publicUser(u) {
    return {
      id: u.id,
      aud: "authenticated",
      role: "authenticated",
      email: u.email,
      email_confirmed_at: u.confirmedAt,
      confirmed_at: u.confirmedAt,
      user_metadata: u.meta,
      app_metadata: { provider: "email", providers: ["email"] },
      identities: [],
      created_at: u.createdAt,
      updated_at: u.createdAt,
    };
  }

  function issueSession(user, method) {
    const sessionId = randomUUID();
    state.sessions.set(sessionId, { userId: user.id, revoked: false, amr: [{ method, timestamp: now() }] });
    return tokensFor(user, sessionId);
  }
  function tokensFor(user, sessionId) {
    const s = state.sessions.get(sessionId);
    const iat = now();
    const exp = iat + state.accessTtl;
    const access = sign({ sub: user.id, email: user.email, aud: "authenticated", role: "authenticated", iat, exp, session_id: sessionId, amr: s.amr, aal: "aal1", is_anonymous: false });
    const refresh = randomBytes(18).toString("base64url");
    state.refresh.set(refresh, sessionId);
    return { access_token: access, token_type: "bearer", expires_in: state.accessTtl, expires_at: exp, refresh_token: refresh, user: publicUser(user) };
  }

  function userById(id) {
    for (const u of state.users.values()) if (u.id === id) return u;
    return null;
  }

  /** The user behind a Bearer token, or an error tuple. */
  function authenticate(req) {
    const h = req.headers.authorization ?? "";
    const claims = verify(h.replace(/^Bearer\s+/i, ""));
    if (!claims) return [403, { code: "bad_jwt", message: "invalid JWT" }];
    if (claims.exp <= now()) return [403, { code: "bad_jwt", message: "token is expired" }];
    const s = state.sessions.get(claims.session_id);
    if (!s || s.revoked) return [403, { code: "session_not_found", message: "Session from session_id claim in JWT does not exist" }];
    const user = userById(claims.sub);
    if (!user) return [403, { code: "user_not_found", message: "User not found" }];
    return [null, user, claims];
  }

  function mail(to, type, redirectTo) {
    const tokenHash = randomBytes(20).toString("hex");
    state.tokens.set(tokenHash, { email: to, type, used: false, expiresAt: Date.now() + 3600_000 });
    state.outbox.push({ to, type, tokenHash, redirectTo: redirectTo ?? null });
  }


  // ---- Step 16 data helpers -----------------------------------------------------------------
  function table(name) {
    let t = state.rows.get(name);
    if (!t) state.rows.set(name, (t = new Map()));
    return t;
  }
  function rowKey(name, row) {
    if (name === "user_preferences") return row.user_id;
    if (name === "exchange_rate_sets") return `${row.user_id}|${row.id}`;
    if (name === "exchange_rate_quotes") return `${row.user_id}|${row.rate_set_id}|${row.currency}|${row.mode}`;
    return row.id; // financial tables: PRIMARY KEY (id), global
  }
  function stripOwner(row) {
    const rest = { ...row };
    delete rest.user_id;
    delete rest.server_updated_at;
    return rest;
  }
  function matchFilter(value, filter) {
    const [op, ...restParts] = filter.split(".");
    const rest = restParts.join(".");
    if (op === "eq") return String(value) === rest;
    if (op === "in") return rest.replace(/^\(|\)$/g, "").split(",").map((v) => v.replace(/^"|"$/g, "")).includes(String(value));
    if (op === "is") return rest === "null" ? value == null : String(value) === rest;
    return false;
  }
  function stamp() {
    state.clock = Math.max(state.clock + 1, Date.now());
    return new Date(state.clock).toISOString();
  }
  const ENTITY_TABLE = { accounts: "accounts", categories: "categories", cards: "cards", recurrences: "recurrences", bills: "bills", transactions: "transactions", budgets: "budgets", goals: "goals", goalContributions: "goal_contributions" };

  /** Same contract as public.aureon_sync_push (database/sql/11_sync_engine.sql). */
  function syncPush(userId, deviceId, operations) {
    const err = (status, code, message) => ({ status, error: { code, message, details: null, hint: null } });
    if (typeof deviceId !== "string" || deviceId.length < 1 || deviceId.length > 64) return err(400, "22023", "AUREON: device_id inválido");
    if (!Array.isArray(operations)) return err(400, "22023", "AUREON: p_operations tem de ser uma lista");
    if (operations.length > 1000) return err(400, "22023", "AUREON: no máximo 1000 operações por chamada");
    const dev = state.devices.get(`${userId}|${deviceId}`);
    if (dev?.revoked) return err(403, "42501", "AUREON: dispositivo bloqueado");
    const changes = [];
    const record = [];
    let duplicates = 0;
    let tombstoned = 0;
    for (const op of operations) {
      const tableName = ENTITY_TABLE[op?.entity];
      if (!tableName) return err(400, "22023", "AUREON: entidade não permitida");
      if (!["insert", "update", "delete"].includes(op.kind)) return err(400, "22023", "AUREON: kind desconhecido");
      const id = op.row?.id;
      if (typeof op.operation_id !== "string" || typeof id !== "string") return err(400, "22023", "AUREON: operation_id e row.id");
      const known = state.syncOps.get(op.operation_id);
      if (known && known.userId !== userId) return err(409, "23505", "duplicate key value violates unique constraint");
      if (known || record.some((r) => r.opId === op.operation_id)) {
        duplicates++;
        continue;
      }
      const tomb = op.kind === "insert" && [...state.syncOps.values()].some((o) => o.userId === userId && o.entity === op.entity && o.recordKey === id && o.op === "delete" && o.result === "applied");
      if (tomb) {
        tombstoned++;
        record.push({ opId: op.operation_id, entity: op.entity, recordKey: id, op: "create", result: "rejected" });
        continue;
      }
      changes.push({ table: tableName, kind: op.kind, row: op.row, base_rev: op.base_rev ?? null });
      record.push({ opId: op.operation_id, entity: op.entity, recordKey: id, op: op.kind === "insert" ? "create" : op.kind, result: "applied" });
    }
    const r = changes.length > 0 ? applyChanges(userId, changes) : { value: { applied: 0, skipped: 0 } };
    if (r.error) return r;
    state.devices.set(`${userId}|${deviceId}`, { revoked: false });
    const receivedAt = stamp();
    for (const x of record) state.syncOps.set(x.opId, { userId, entity: x.entity, recordKey: x.recordKey, op: x.op, result: x.result, receivedAt });
    return { value: { ...r.value, duplicates, tombstoned, server_time: stamp() } };
  }

  /** Same contract as public.aureon_sync_pull (database/sql/11_sync_engine.sql). */
  function syncPull(userId, since, limit = 1000) {
    if (!since) return { status: 400, error: { code: "22023", message: "AUREON: p_since é obrigatório" } };
    const from = new Date(since).getTime();
    const cursor = stamp();
    const tables = {};
    let hasMore = false;
    for (const n of FINANCIAL_TABLES) {
      const rows = [...table(n).values()].filter((r) => r.user_id === userId && new Date(r.server_updated_at ?? 0).getTime() >= from);
      if (rows.length >= limit) hasMore = true;
      tables[n] = rows.slice(0, limit).map((r) => {
        const out = { ...r };
        delete out.user_id;
        return out;
      });
    }
    const deleted = [...state.syncOps.values()].filter((o) => o.userId === userId && o.op === "delete" && o.result === "applied" && new Date(o.receivedAt).getTime() >= from).map((o) => ({ entity: o.entity, id: o.recordKey }));
    const prefs = table("user_preferences").get(userId);
    const own = (name) => [...table(name).values()].filter((r) => r.user_id === userId).map(stripOwner);
    const p = state.profiles.get(userId);
    return {
      value: {
        cursor,
        has_more: hasMore,
        tables,
        deleted,
        preferences: prefs ? stripOwner(prefs) : null,
        rate_sets: own("exchange_rate_sets"),
        rate_quotes: own("exchange_rate_quotes"),
        profile: p ? { id: p.id, username: p.username ?? null, full_name: p.full_name, phone: p.phone, country: p.country, region: p.region, created_at: p.created_at, updated_at: p.updated_at } : null,
      },
    };
  }

  /** Same contract as public.aureon_apply_changes (database/sql/10_data_api.sql). */
  function applyChanges(userId, changes) {
    const err = (status, code, message) => ({ status, error: { code, message, details: null, hint: null } });
    if (!Array.isArray(changes)) return err(400, "22023", "AUREON: p_changes tem de ser uma lista");
    if (changes.length > 1000) return err(400, "22023", "AUREON: no máximo 1000 alterações por chamada");
    const staged = new Map([...FINANCIAL_TABLES].map((n) => [n, new Map(table(n))]));
    const owners = new Map(); // id -> table, across tables
    for (const [n, t] of staged) for (const id of t.keys()) owners.set(id, n);
    let applied = 0;
    let skipped = 0;
    for (const c of changes) {
      const t = staged.get(c?.table);
      if (!t) return err(400, "22023", "AUREON: tabela não permitida");
      const id = c.row?.id;
      if (typeof id !== "string") return err(400, "22023", "AUREON: cada alteração precisa de row.id");
      const row = { ...c.row, user_id: userId };
      delete row.server_updated_at;
      const current = t.get(id);
      if (c.kind === "insert" || c.kind === "insert_if_absent") {
        if (owners.has(id)) {
          if (c.kind === "insert_if_absent") {
            skipped++;
            continue;
          }
          return err(409, "23505", "duplicate key value violates unique constraint");
        }
        t.set(id, { ...row, server_updated_at: stamp() });
        owners.set(id, c.table);
        applied++;
      } else if (c.kind === "update") {
        if (c.base_rev == null) return err(400, "22023", "AUREON: update precisa de base_rev");
        if (!current || current.user_id !== userId || Number(current.rev) !== Number(c.base_rev)) return err(409, "AU409", "AUREON_CONFLICT");
        if (Number(row.rev) <= Number(current.rev)) return err(400, "P0001", "rev must increase");
        t.set(id, { ...row, created_at: current.created_at, server_updated_at: stamp() });
        applied++;
      } else if (c.kind === "delete") {
        if (current && current.user_id === userId) {
          t.delete(id);
          applied++;
        } else skipped++;
      } else return err(400, "22023", "AUREON: kind desconhecido");
    }
    for (const [n, t] of staged) state.rows.set(n, t);
    return { value: { applied, skipped } };
  }

  const weak = (p) => typeof p !== "string" || p.length < 6;

  // ---- Step 18: key material (wrapped only), same contract as database/sql/12_encryption.sql ----
  const envRow = (e) => ({ id: e.id, kind: e.kind, root_version: e.rootVersion, kdf: e.kdf, iterations: e.iterations, salt: e.salt, iv: e.iv, wrapped_key: e.wrappedKey, algorithm: e.algorithm, format_version: e.formatVersion, status: "active" });
  const dekRow = (k, status) => ({ key_version: k.keyVersion, root_version: k.rootVersion, iv: k.iv, wrapped_key: k.wrappedKey, algorithm: k.algorithm, format_version: k.formatVersion, status });
  const conflict = { status: 409, error: { code: "AU409", message: "AUREON_CONFLICT" } };
  const bad = (m) => ({ status: 400, error: { code: "22023", message: m } });
  function keysRpc(userId, fn, b) {
    const k = state.keys.get(userId);
    if (fn === "aureon_keys_setup") {
      if (k) return { status: 409, error: { code: "23505", message: "keys exist" } };
      const envs = b.p_envelopes ?? [];
      if (envs.length !== 2 || new Set(envs.map((e) => e.kind)).size !== 2 || envs.some((e) => e.rootVersion !== 1)) return bad("envelopes");
      if (b.p_data_key?.keyVersion !== 1 || b.p_data_key?.rootVersion !== 1) return bad("data key");
      state.keys.set(userId, { root_version: 1, active_key_version: 1, rotation_state: "idle", envelopes: envs.map(envRow), dataKeys: [dekRow(b.p_data_key, "active")] });
      return { value: { root_version: 1, active_key_version: 1 } };
    }
    if (!k) return { status: 404, error: { code: "P0002", message: "no keys" } };
    if (fn === "aureon_keys_replace_envelope") {
      const e = b.p_envelope;
      if (e.rootVersion !== k.root_version) return conflict;
      for (const x of k.envelopes) if (x.kind === e.kind && x.status === "active") x.status = "retired";
      k.envelopes.push(envRow(e));
      k.rotation_state = "purge-pending";
      return { value: { root_version: k.root_version } };
    }
    if (fn === "aureon_keys_add_data_key") {
      const d = b.p_data_key;
      if (k.active_key_version !== b.p_expected_active || d.keyVersion !== b.p_expected_active + 1 || d.rootVersion !== k.root_version) return conflict;
      for (const x of k.dataKeys) if (x.status === "active") x.status = "retired";
      k.dataKeys.push(dekRow(d, "active"));
      k.active_key_version = d.keyVersion;
      return { value: { root_version: k.root_version, active_key_version: k.active_key_version } };
    }
    if (fn === "aureon_keys_rotate_root") {
      if (k.root_version !== b.p_expected_root) return conflict;
      const next = b.p_expected_root + 1;
      const versions = k.dataKeys.filter((d) => d.root_version === b.p_expected_root).map((d) => d.key_version).sort((x, y) => x - y);
      const given = (b.p_data_keys ?? []).map((d) => d.keyVersion).sort((x, y) => x - y);
      if (JSON.stringify(versions) !== JSON.stringify(given)) return bad("all data keys must be re-wrapped");
      if ((b.p_envelopes ?? []).length !== 2 || [...b.p_envelopes, ...b.p_data_keys].some((x) => x.rootVersion !== next)) return bad("root version");
      for (const x of k.envelopes) if (x.status === "active") x.status = "retired";
      for (const d of k.dataKeys) if (d.root_version === b.p_expected_root) d.status = "superseded";
      k.envelopes.push(...b.p_envelopes.map(envRow));
      k.dataKeys.push(...b.p_data_keys.map((d) => dekRow(d, d.keyVersion === k.active_key_version ? "active" : "retired")));
      k.root_version = next;
      k.rotation_state = "purge-pending";
      return { value: { root_version: next } };
    }
    if (fn === "aureon_keys_purge") {
      if (k.root_version !== b.p_root) return conflict;
      k.envelopes = k.envelopes.filter((e) => e.status !== "retired");
      k.dataKeys = k.dataKeys.filter((d) => !(d.status === "superseded" && d.root_version < b.p_root));
      k.rotation_state = "idle";
      return { value: { root_version: k.root_version } };
    }
    return { status: 404, error: { code: "PGRST202", message: "Could not find the function" } };
  }
  const KEY_TABLES = new Set(["encryption_state", "encryption_key_envelopes", "encryption_data_keys"]);

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://fake");
    const path = url.pathname;
    const send = (status, body, extra = {}) => {
      res.writeHead(status, { "content-type": "application/json", "x-supabase-api-version": "2024-01-01", "access-control-allow-origin": "*", ...extra });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" });
      res.end();
      return;
    }
    if (!path.startsWith("/__test")) state.requests.push({ method: req.method, path });
    const body = req.method === "GET" ? {} : await readBody(req);

    // ---- test control -------------------------------------------------------------------
    if (path === "/__test/outbox") return send(200, state.outbox);
    // Step 18: what the "database" really holds (to assert that only envelopes reach it)
    if (path === "/__test/raw") return send(200, { rows: Object.fromEntries([...state.rows].map(([t, m]) => [t, [...m.values()]])), profiles: [...state.profiles.values()], keys: [...state.keys.values()] });
    if (path === "/__test/state") return send(200, { users: [...state.users.values()].map((u) => ({ id: u.id, email: u.email, confirmed: Boolean(u.confirmedAt) })), sessions: state.sessions.size });
    if (path === "/__test/expire-all") {
      for (const s of state.sessions.values()) s.revoked = true;
      state.refresh.clear();
      return send(200, { ok: true });
    }
    if (path === "/__test/toggle") {
      if (typeof body.profilesPolicies === "boolean") state.profilesPolicies = body.profilesPolicies;
      if (typeof body.dataApi === "boolean") state.dataApi = body.dataApi;
      if (typeof body.syncApi === "boolean") state.syncApi = body.syncApi;
      if (typeof body.authDown === "boolean") state.authDown = body.authDown;
      if (typeof body.accessTtl === "number") state.accessTtl = body.accessTtl;
      return send(200, { ok: true });
    }
    if (path === "/__test/reset-data") {
      // Step 16 E2E: every test starts with an empty account; users and sessions are kept.
      state.rows.clear();
      state.syncOps.clear();
      state.devices.clear();
      state.syncApi = true;
      for (const u of state.users.values()) {
        table("user_preferences").set(u.id, { ...DEFAULT_PREFERENCES, user_id: u.id });
        const p = state.profiles.get(u.id);
        // Step 18: an encrypted name stays (the keys are kept too); the signup name was scrubbed from meta
        if (p) Object.assign(p, { full_name: String(p.full_name ?? "").startsWith("enc:") ? p.full_name : String(u.meta.full_name ?? ""), phone: "", country: "", region: "" });
      }
      state.dataApi = true;
      state.profilesPolicies = true;
      return send(200, { ok: true });
    }
    if (path === "/__test/reset") {
      for (const k of ["users", "sessions", "refresh", "tokens", "profiles", "rows", "syncOps", "devices", "keys"]) state[k].clear();
      state.dataApi = true;
      state.syncApi = true;
      state.outbox.length = 0;
      state.requests.length = 0;
      state.profilesPolicies = true;
      state.authDown = false;
      state.accessTtl = 3600;
      return send(200, { ok: true });
    }

    if (state.authDown && path.startsWith("/auth/")) return send(503, { message: "unavailable" });

    // ---- GoTrue ---------------------------------------------------------------------------
    if (path === "/auth/v1/health") return send(200, { version: "fake", name: "GoTrue", description: "EJEMPLO-FICTICIO" });
    if (path === "/auth/v1/signup" && req.method === "POST") {
      const email = String(body.email ?? "").toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(400, { code: "validation_failed", message: "invalid email" });
      if (weak(body.password)) return send(422, { code: "weak_password", message: "Password should be at least 6 characters.", weak_password: { reasons: ["length"] } });
      const existing = state.users.get(email);
      if (existing) {
        // GoTrue with "Confirm email": an obfuscated user, no session, no email sent.
        return send(200, { ...publicUser(existing), id: randomUUID(), identities: [] });
      }
      const user = { id: randomUUID(), email, password: body.password, confirmedAt: null, meta: body.data ?? {}, createdAt: new Date().toISOString() };
      state.users.set(email, user);
      state.profiles.set(user.id, { id: user.id, username: null, full_name: String(user.meta.full_name ?? ""), phone: "", country: "", region: "", created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      table("user_preferences").set(user.id, { ...DEFAULT_PREFERENCES, user_id: user.id }); // as the Step 13 trigger
      mail(email, "signup", url.searchParams.get("redirect_to"));
      return send(200, publicUser(user));
    }
    if (path === "/auth/v1/token" && req.method === "POST") {
      const grant = url.searchParams.get("grant_type");
      if (grant === "password") {
        const user = state.users.get(String(body.email ?? "").toLowerCase());
        if (!user || user.password !== body.password) return send(400, { code: "invalid_credentials", message: "Invalid login credentials" });
        if (!user.confirmedAt) return send(400, { code: "email_not_confirmed", message: "Email not confirmed" });
        return send(200, issueSession(user, "password"));
      }
      if (grant === "refresh_token") {
        const sessionId = state.refresh.get(body.refresh_token);
        const s = sessionId ? state.sessions.get(sessionId) : null;
        if (!s || s.revoked) return send(400, { code: "refresh_token_not_found", message: "Invalid Refresh Token: Refresh Token Not Found" });
        state.refresh.delete(body.refresh_token);
        return send(200, tokensFor(userById(s.userId), sessionId));
      }
      return send(400, { code: "validation_failed", message: "unsupported grant" });
    }
    if (path === "/auth/v1/user" && req.method === "GET") {
      const [err, user] = authenticate(req);
      if (err) return send(err, user);
      return send(200, publicUser(user));
    }
    if (path === "/auth/v1/user" && req.method === "PUT") {
      const [err, user] = authenticate(req);
      if (err) return send(err, user);
      if (body.password !== undefined) {
        if (weak(body.password)) return send(422, { code: "weak_password", message: "weak", weak_password: { reasons: ["length"] } });
        if (body.password === user.password) return send(422, { code: "same_password", message: "New password should be different from the old password." });
        user.password = body.password;
      }
      if (body.data && typeof body.data === "object") {
        // Supabase merges user_metadata; a null value clears the key (Step 18 scrubs full_name)
        const meta = { ...(user.meta ?? {}) };
        for (const [k, v] of Object.entries(body.data)) if (v === null) delete meta[k]; else meta[k] = v;
        user.meta = meta;
      }
      return send(200, publicUser(user));
    }
    if (path === "/auth/v1/logout" && req.method === "POST") {
      const [err, user, claims] = authenticate(req);
      if (err) return send(204);
      const scope = url.searchParams.get("scope") ?? "global";
      for (const [id, s] of state.sessions) {
        if (s.userId !== user.id) continue;
        if (scope === "global" || (scope === "local" && id === claims.session_id) || (scope === "others" && id !== claims.session_id)) s.revoked = true;
      }
      return send(204);
    }
    if (path === "/auth/v1/recover" && req.method === "POST") {
      const user = state.users.get(String(body.email ?? "").toLowerCase());
      if (user) mail(user.email, "recovery", url.searchParams.get("redirect_to"));
      return send(200, {});
    }
    if (path === "/auth/v1/resend" && req.method === "POST") {
      const user = state.users.get(String(body.email ?? "").toLowerCase());
      if (user && !user.confirmedAt && body.type === "signup") mail(user.email, "signup", url.searchParams.get("redirect_to"));
      return send(200, {});
    }
    if (path === "/auth/v1/verify" && req.method === "POST") {
      const token = state.tokens.get(body.token_hash);
      const type = body.type === "email" ? "signup" : body.type;
      if (!token || token.used || token.expiresAt < Date.now() || token.type !== type) return send(403, { code: "otp_expired", message: "Email link is invalid or has expired" });
      token.used = true;
      const user = state.users.get(token.email);
      if (!user.confirmedAt) user.confirmedAt = new Date().toISOString();
      return send(200, issueSession(user, type === "recovery" ? "recovery" : "otp"));
    }


    // ---- PostgREST: Step 16 data (own rows only, like the RLS policies of Step 15) -------------
    if (path === "/rest/v1/rpc/aureon_apply_changes" && req.method === "POST") {
      const [err, user] = authenticate(req);
      if (err) return send(401, { code: "PGRST301", message: "JWT invalid" });
      if (!state.dataApi) return send(404, { code: "PGRST202", message: "Could not find the function" });
      const result = applyChanges(user.id, body.p_changes);
      return result.error ? send(result.status, result.error) : send(200, result.value);
    }
    if ((path === "/rest/v1/rpc/aureon_sync_push" || path === "/rest/v1/rpc/aureon_sync_pull") && req.method === "POST") {
      const [err, user] = authenticate(req);
      if (err) return send(401, { code: "PGRST301", message: "JWT invalid" });
      if (!state.syncApi || !state.dataApi) return send(404, { code: "PGRST202", message: "Could not find the function" });
      const result = path.endsWith("push") ? syncPush(user.id, body.p_device_id, body.p_operations) : syncPull(user.id, body.p_since, body.p_limit);
      return result.error ? send(result.status, result.error) : send(200, result.value);
    }
    if (path.startsWith("/rest/v1/rpc/aureon_keys_") && req.method === "POST") {
      const [err, user] = authenticate(req);
      if (err) return send(401, { code: "PGRST301", message: "JWT invalid" });
      const result = keysRpc(user.id, path.slice("/rest/v1/rpc/".length), body);
      return result.error ? send(result.status, result.error) : send(200, result.value);
    }
    const tableName = path.startsWith("/rest/v1/") ? path.slice("/rest/v1/".length) : "";
    if (KEY_TABLES.has(tableName) && req.method === "GET") {
      // Read-only through PostgREST here; writes go through the aureon_keys_* functions (RLS: own rows)
      const [err, user] = authenticate(req);
      if (err) return send(401, { code: "PGRST301", message: "JWT invalid" });
      const k = state.keys.get(user.id);
      const filters = [...url.searchParams.entries()].filter(([q]) => !["select", "order", "limit", "offset"].includes(q));
      const rows = !k ? [] : tableName === "encryption_state" ? [{ root_version: k.root_version, active_key_version: k.active_key_version, rotation_state: k.rotation_state }] : tableName === "encryption_key_envelopes" ? k.envelopes : k.dataKeys;
      const out = rows.filter((r) => filters.every(([q, v]) => matchFilter(r[q], v))).map((r) => ({ ...r }));
      const accept = String(req.headers.accept ?? "");
      if (accept.includes("application/vnd.pgrst.object")) return out.length === 1 ? send(200, out[0]) : out.length === 0 ? send(406, { code: "PGRST116", message: "0 rows" }) : send(406, { code: "PGRST116", message: "many rows" });
      return send(200, out);
    }
    if (DATA_TABLES.has(tableName)) {
      const [err, user] = authenticate(req);
      if (err) return send(401, { code: "PGRST301", message: "JWT invalid" });
      const t = table(tableName);
      const filters = [...url.searchParams.entries()].filter(([k]) => !["select", "order", "limit", "offset", "on_conflict", "columns"].includes(k));
      const matches = (row) => row.user_id === user.id && filters.every(([k, v]) => matchFilter(row[k], v));
      if (req.method === "GET") {
        let rows = [...t.values()].filter(matches);
        const order = url.searchParams.get("order");
        if (order) {
          const [col] = order.split(".");
          rows.sort((a, b) => String(a[col]).localeCompare(String(b[col])));
        }
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const limit = Math.min(url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : Infinity, state.maxRows);
        rows = rows.slice(offset, offset + limit);
        const select = url.searchParams.get("select");
        if (select && select !== "*") {
          const cols = select.split(",").map((c) => c.trim());
          rows = rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]])));
        }
        return send(200, rows.map(stripOwner));
      }
      if (req.method === "PATCH") {
        if ("user_id" in body) return send(403, { code: "42501", message: "permission denied for column user_id" });
        const hit = [...t.values()].filter(matches);
        for (const r of hit) Object.assign(r, body);
        return send(204);
      }
      if (req.method === "DELETE") {
        for (const [k, r] of [...t.entries()]) if (matches(r)) t.delete(k);
        if (tableName === "exchange_rate_sets") {
          const sets = new Set([...t.values()].map((r) => `${r.user_id}|${r.id}`));
          const q = table("exchange_rate_quotes");
          for (const [k, r] of [...q.entries()]) if (!sets.has(`${r.user_id}|${r.rate_set_id}`)) q.delete(k); // ON DELETE CASCADE
        }
        return send(204);
      }
      if (req.method === "POST") {
        const list = Array.isArray(body) ? body : [body];
        for (const raw of list) {
          const row = { ...raw, user_id: user.id }; // the owner is the session (default auth.uid())
          const key = rowKey(tableName, row);
          const existing = t.get(key);
          if (existing && existing.user_id !== user.id) return send(403, { code: "42501", message: "new row violates row-level security policy" });
          t.set(key, existing ? { ...existing, ...row } : row);
        }
        return send(201);
      }
    }

    // ---- PostgREST: public.profiles (own row only, like database/sql/09) -------------------
    if (path === "/rest/v1/profiles") {
      const [err, user] = authenticate(req);
      if (err) return send(401, { code: "PGRST301", message: "JWT invalid" });
      if (!state.profilesPolicies) return send(403, { code: "42501", message: "permission denied for table profiles" });
      const idFilter = url.searchParams.get("id");
      const row = state.profiles.get(user.id);
      const visible = row && (!idFilter || idFilter === `eq.${user.id}`) ? [row] : [];
      if (req.method === "GET") return send(200, visible);
      if (req.method === "PATCH") {
        const allowed = ["full_name", "phone", "country", "region"];
        if (Object.keys(body).some((k) => !allowed.includes(k))) return send(403, { code: "42501", message: "permission denied for column" });
        for (const r of visible) Object.assign(r, body, { updated_at: new Date().toISOString() });
        return send(200, visible);
      }
    }
    return send(404, { code: "not_found", message: "not found" });
  }

  return { state, handle };
}

/** Starts the fake on 127.0.0.1 (port 0 = random). Returns { url, state, close }. */
export async function startFakeSupabase(port = 0) {
  const fake = createFakeSupabase();
  const server = createServer((req, res) => {
    fake.handle(req, res).catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    state: fake.state,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2] ?? 54329);
  const { url } = await startFakeSupabase(port);
  console.warn(`fake supabase listening on ${url}`);
}
