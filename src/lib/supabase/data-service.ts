import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { ENTITY_NAMES, financialSettingsSchema, type EntityName, type EntityOf, type FinancialSettings } from "@/domain/schemas";
import { userProfileSchema, type UserProfile } from "@/domain/profile";
import {
  ENTITY_TABLES,
  profileFromRows,
  recordToRow,
  rowToRecord,
  settingsFromRows,
  settingsToRows,
  type PreferencesRow,
  type ProfileRow,
  type QuoteRow,
  type RateSetRow,
  type Row,
} from "@/services/cloud/row-mapping";
import type { Database } from "./types";
import { isSealed, validateSealedRecord } from "@/services/crypto/field-envelope";
import { keyMaterialSchema, rootEnvelopeSchema, wrappedDataKeySchema, type KeyMaterial } from "@/services/crypto/keys";

/**
 * Supabase data service (Step 16) — the ONLY code that reads or writes the user's data in
 * PostgreSQL. Runs on the server with the user's session (HttpOnly cookies): every query goes
 * through RLS, the column GRANTs and the composite FKs of Steps 13/15. The service never sends
 * a user_id: the database takes it from auth.uid().
 *
 * Results carry safe codes only (no provider message, no SQL detail).
 */
type Client = SupabaseClient<Database>;

export type DataErrorCode =
  | "invalid-input"
  | "conflict"
  | "rejected"
  | "reference"
  | "forbidden"
  | "session-missing"
  | "network"
  | "not-installed"
  | "invalid-data"
  | "unknown";

export type DataResult<T = object> = ({ ok: true } & T) | { ok: false; code: DataErrorCode; details?: string[] };

const PAGE = 1000;

export function dataErrorCode(error: unknown): DataErrorCode {
  const e = error as { code?: string; status?: number; name?: string; message?: string } | null;
  if (!e) return "unknown";
  if (e.name === "TypeError" || e.name === "AbortError" || e.status === 0 || /fetch failed|network/i.test(e.message ?? "")) return "network";
  switch (e.code) {
    case "AU409":
      return "conflict";
    case "23503":
      return "reference";
    case "23505":
    case "23514":
    case "23502":
    case "22P02":
    case "22023":
    case "P0001":
      return "rejected";
    case "42501":
      return "forbidden";
    case "PGRST301":
    case "PGRST303":
      return "session-missing";
    case "PGRST202": // function not found: SQL 10 not executed
    case "42883":
    case "PGRST205":
    case "42P01":
      return "not-installed";
  }
  if (e.status === 401) return "session-missing";
  if (typeof e.status === "number" && e.status >= 500) return "network";
  return "unknown";
}

function fail(error: unknown): { ok: false; code: DataErrorCode } {
  return { ok: false, code: dataErrorCode(error) };
}

/**
 * Every row of one of the user's tables (RLS), in pages ordered by id.
 * Step 20 audit (F-07): the next page starts after the rows actually received, and the loop
 * ends only on an empty page — a project whose PostgREST "max rows" is lower than PAGE would
 * otherwise return short pages and the load would stop early, silently missing data.
 */
async function selectAll(client: Client, table: string, orderBy: readonly string[] = ["id"]): Promise<Row[]> {
  const rows: Row[] = [];
  for (let from = 0; ; ) {
    let query = client.from(table as never).select("*");
    for (const column of orderBy) query = query.order(column as never);
    const { data, error } = await query.range(from, from + PAGE - 1);
    if (error) throw error;
    const page = (data ?? []) as Row[];
    if (page.length === 0) return rows;
    rows.push(...page);
    from += page.length;
  }
}

export interface CloudSnapshot {
  records: { [N in EntityName]: EntityOf<N>[] };
  settings: FinancialSettings;
  profile: UserProfile;
  loadedAt: string;
}

const DEFAULT_PREFS: PreferencesRow = {
  base_currency: "ARS",
  secondary_currency: null,
  timezone: "America/Argentina/Buenos_Aires",
  locale: "es-AR",
  number_format: "es-AR",
  first_day_of_week: "monday",
  language: "es-AR",
  date_format: "dd/MM/yyyy",
  enabled_currencies: ["ARS", "USD"],
  default_conversion_mode: "manual",
  active_rate_set_id: null,
  provider_enabled: false,
};

/** Everything of the signed-in user: the 9 financial tables, preferences, rate sets, profile. */
export async function loadSnapshot(client: Client, user: { id: string; email: string }): Promise<DataResult<{ snapshot: CloudSnapshot }>> {
  try {
    const records = {} as CloudSnapshot["records"];
    for (const entity of ENTITY_NAMES) {
      const rows = await selectAll(client, ENTITY_TABLES[entity]);
      (records as Record<string, unknown[]>)[entity] = rows.map((row) => rowToRecord(entity, row));
    }
    const prefsResult = await client.from("user_preferences").select("*").maybeSingle();
    if (prefsResult.error) throw prefsResult.error;
    const prefs = { ...DEFAULT_PREFS, ...((prefsResult.data ?? {}) as Partial<PreferencesRow>) };
    const sets = await selectAllBy(client, "exchange_rate_sets");
    const quotes = await selectAllBy(client, "exchange_rate_quotes");
    const profileResult = await client.from("profiles").select("id, username, full_name, phone, country, region, created_at, updated_at").eq("id", user.id).maybeSingle();
    if (profileResult.error) throw profileResult.error;
    const now = new Date().toISOString();
    const profileRow: ProfileRow = (profileResult.data as ProfileRow | null) ?? { id: user.id, username: null, full_name: "", phone: "", country: "", region: "", created_at: now, updated_at: now };
    return {
      ok: true,
      snapshot: {
        records,
        settings: settingsFromRows(prefs, sets as unknown as RateSetRow[], quotes as unknown as QuoteRow[]),
        profile: profileFromRows(profileRow, prefs, user.email),
        loadedAt: now,
      },
    };
  } catch (error) {
    if ((error as { code?: string }).code === "VALIDATION_FAILED") {
      return { ok: false, code: "invalid-data", details: ((error as { details?: string[] }).details ?? []).slice(0, 5) };
    }
    return fail(error);
  }
}

async function selectAllBy(client: Client, table: "exchange_rate_sets" | "exchange_rate_quotes"): Promise<Row[]> {
  // Step 20 (F-07): paged like the financial tables (was a single .limit(5000), capped by max rows).
  // A stable total order (the primary key without user_id, constant under RLS) for the pages.
  return selectAll(client, table, table === "exchange_rate_sets" ? ["id"] : ["rate_set_id", "currency", "mode"]);
}

/* -------------------------------------------------------------------------------------------- */
/* Writes                                                                                         */
/* -------------------------------------------------------------------------------------------- */

export const MAX_CHANGES_PER_CALL = 1000;

const changeSchema = z.strictObject({
  entity: z.enum(ENTITY_NAMES as [EntityName, ...EntityName[]]),
  kind: z.enum(["insert", "insert_if_absent", "update", "delete"]),
  record: z.record(z.string(), z.unknown()),
  baseRev: z.number().int().min(1).nullable(),
});
export type CloudChange = { entity: EntityName; kind: "insert" | "insert_if_absent" | "update" | "delete"; record: Record<string, unknown>; baseRev: number | null };

/**
 * Validates the changes (shape and every record against its Zod schema — the client is not
 * trusted) and applies them atomically through public.aureon_apply_changes (SQL 10).
 */
export async function applyChanges(client: Client, input: unknown): Promise<DataResult<{ applied: number; skipped: number }>> {
  const parsed = z.array(changeSchema).max(MAX_CHANGES_PER_CALL).safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid-input" };
  const payload: { table: string; kind: string; row: Row; base_rev: number | null }[] = [];
  for (const change of parsed.data) {
    if (change.kind === "delete") {
      const id = z.uuid().safeParse(change.record.id);
      if (!id.success) return { ok: false, code: "invalid-input" };
      payload.push({ table: ENTITY_TABLES[change.entity], kind: "delete", row: { id: id.data }, base_rev: null });
      continue;
    }
    // Step 18: sensitive fields must arrive encrypted (the server never sees them in clear).
    const record = validateSealedRecord(change.entity, change.record);
    if (!record.ok) return { ok: false, code: "invalid-input", details: record.issues };
    if (change.kind === "update" && change.baseRev === null) return { ok: false, code: "invalid-input" };
    payload.push({ table: ENTITY_TABLES[change.entity], kind: change.kind, row: recordToRow(change.entity, record.value as never), base_rev: change.baseRev });
  }
  if (payload.length === 0) return { ok: true, applied: 0, skipped: 0 };
  const { data, error } = await client.rpc("aureon_apply_changes" as never, { p_changes: payload } as never);
  if (error) return fail(error);
  const result = data as { applied?: number; skipped?: number } | null;
  return { ok: true, applied: result?.applied ?? 0, skipped: result?.skipped ?? 0 };
}

/** Records of `entity` with these ids, as the server has them (migration verification). */
export async function fetchRecords(client: Client, entity: EntityName, ids: string[]): Promise<DataResult<{ records: Record<string, unknown>[] }>> {
  const parsedIds = z.array(z.uuid()).max(MAX_CHANGES_PER_CALL).safeParse(ids);
  if (!parsedIds.success) return { ok: false, code: "invalid-input" };
  try {
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < parsedIds.data.length; i += 200) {
      const { data, error } = await client
        .from(ENTITY_TABLES[entity] as never)
        .select("*")
        .in("id" as never, parsedIds.data.slice(i, i + 200) as never);
      if (error) throw error;
      for (const row of (data ?? []) as Row[]) out.push(rowToRecord(entity, row) as Record<string, unknown>);
    }
    return { ok: true, records: out };
  } catch (error) {
    if ((error as { code?: string }).code === "VALIDATION_FAILED") return { ok: false, code: "invalid-data" };
    return fail(error);
  }
}

/**
 * Saves preferences in one go: Financial Settings (user_preferences + rate sets + quotes), the
 * profile's display preferences (same user_preferences row, ONE update — its checks see the
 * final state) and the editable profile fields (public.profiles, own row). Rate sets and quotes
 * no longer present are removed (a removed set's quotes go with it, ON DELETE CASCADE).
 */
/** Step 18: an encrypted profile field — an envelope, or empty. Never text in clear. */
const sealedOrEmpty = z.string().refine((v) => v === "" || isSealed(v), "must be encrypted");
const preferencesInputSchema = z.strictObject({
  settings: financialSettingsSchema.optional(),
  display: userProfileSchema.pick({ secondaryCurrency: true, language: true, dateFormat: true }).strict().optional(),
  profile: z.strictObject({ fullName: sealedOrEmpty, phone: sealedOrEmpty, country: userProfileSchema.shape.country, region: sealedOrEmpty }).optional(),
});

export async function savePreferences(client: Client, userId: string, input: unknown): Promise<DataResult> {
  const parsed = preferencesInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid-input" };
  const { settings, display, profile } = parsed.data;
  try {
    const rows = settings ? settingsToRows(settings) : { prefs: {}, sets: [] as RateSetRow[], quotes: [] as QuoteRow[] };
    if (rows.sets.length > 0) {
      const up = await client.from("exchange_rate_sets").upsert(rows.sets as never, { onConflict: "user_id,id" });
      if (up.error) throw up.error;
      const existing = await client.from("exchange_rate_quotes").select("rate_set_id, currency, mode");
      if (existing.error) throw existing.error;
      const keep = new Set(rows.quotes.map((q) => `${q.rate_set_id}|${q.currency}|${q.mode}`));
      for (const q of (existing.data ?? []) as { rate_set_id: string; currency: string; mode: string }[]) {
        if (keep.has(`${q.rate_set_id}|${q.currency}|${q.mode}`)) continue;
        const del = await client.from("exchange_rate_quotes").delete().eq("rate_set_id", q.rate_set_id).eq("currency", q.currency as never).eq("mode", q.mode);
        if (del.error) throw del.error;
      }
      if (rows.quotes.length > 0) {
        const uq = await client.from("exchange_rate_quotes").upsert(rows.quotes as never, { onConflict: "user_id,rate_set_id,currency,mode" });
        if (uq.error) throw uq.error;
      }
    }
    const prefs: Record<string, unknown> = { ...rows.prefs };
    if (display) Object.assign(prefs, { secondary_currency: display.secondaryCurrency, language: display.language, date_format: display.dateFormat });
    if (Object.keys(prefs).length > 0) {
      const pu = await client.from("user_preferences").update(prefs as never).eq("user_id", userId);
      if (pu.error) throw pu.error;
    }
    if (rows.sets.length > 0) {
      const allSets = await client.from("exchange_rate_sets").select("id");
      if (allSets.error) throw allSets.error;
      const keepSets = new Set(rows.sets.map((s) => s.id));
      for (const s of (allSets.data ?? []) as { id: string }[]) {
        if (keepSets.has(s.id)) continue;
        const del = await client.from("exchange_rate_sets").delete().eq("id", s.id);
        if (del.error) throw del.error;
      }
    }
    if (profile) {
      const pr = await client
        .from("profiles")
        .update({ full_name: profile.fullName, phone: profile.phone, country: profile.country, region: profile.region } as never)
        .eq("id", userId);
      if (pr.error) throw pr.error;
    }
    return { ok: true };
  } catch (error) {
    return fail(error);
  }
}

/* -------------------------------------------------------------------------------------------- */
/* Synchronization (Step 17) — public.aureon_sync_push / aureon_sync_pull (SQL 11)               */
/* -------------------------------------------------------------------------------------------- */

const syncOperationSchema = z.strictObject({
  operationId: z.uuid(),
  entity: z.enum(ENTITY_NAMES as [EntityName, ...EntityName[]]),
  kind: z.enum(["insert", "update", "delete"]),
  record: z.record(z.string(), z.unknown()),
  baseRev: z.number().int().min(1).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type SyncOperationInput = z.infer<typeof syncOperationSchema>;
const deviceIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/);

export interface PushResult {
  applied: number;
  skipped: number;
  duplicates: number;
  tombstoned: number;
  serverTime: string;
}

/**
 * Sends queued operations (one atomic group). Every record is validated again here (the client
 * is not trusted); the database adds idempotency by operation id, tombstones and RLS.
 */
export async function pushOperations(client: Client, deviceId: unknown, input: unknown): Promise<DataResult<PushResult>> {
  const device = deviceIdSchema.safeParse(deviceId);
  const parsed = z.array(syncOperationSchema).min(1).max(MAX_CHANGES_PER_CALL).safeParse(input);
  if (!device.success || !parsed.success) return { ok: false, code: "invalid-input" };
  const payload: { operation_id: string; entity: string; kind: string; row: Row; base_rev: number | null; client_created_at: string }[] = [];
  for (const op of parsed.data) {
    let row: Row;
    if (op.kind === "delete") {
      const id = z.uuid().safeParse(op.record.id);
      if (!id.success) return { ok: false, code: "invalid-input" };
      row = { id: id.data };
    } else {
      const record = validateSealedRecord(op.entity, op.record);
      if (!record.ok) return { ok: false, code: "invalid-input", details: record.issues };
      if (op.kind === "update" && op.baseRev === null) return { ok: false, code: "invalid-input" };
      row = recordToRow(op.entity, record.value as never);
    }
    payload.push({ operation_id: op.operationId, entity: op.entity, kind: op.kind, row, base_rev: op.kind === "update" ? op.baseRev : null, client_created_at: op.createdAt });
  }
  const { data, error } = await client.rpc("aureon_sync_push" as never, { p_device_id: device.data, p_operations: payload } as never);
  if (error) return fail(error);
  const r = (data ?? {}) as { applied?: number; skipped?: number; duplicates?: number; tombstoned?: number; server_time?: string };
  return { ok: true, applied: r.applied ?? 0, skipped: r.skipped ?? 0, duplicates: r.duplicates ?? 0, tombstoned: r.tombstoned ?? 0, serverTime: r.server_time ?? new Date().toISOString() };
}

export interface PullResult {
  records: { [N in EntityName]: EntityOf<N>[] };
  deleted: { entity: EntityName; id: string }[];
  settings: FinancialSettings;
  profile: UserProfile;
  cursor: string;
  /** More changes than one page: the client does a full (paged) load instead. */
  hasMore: boolean;
}

/** What changed since `since` (incremental: only the user's rows touched since then). */
export async function pullChanges(client: Client, user: { id: string; email: string }, since: unknown): Promise<DataResult<PullResult>> {
  const parsed = z.iso.datetime({ offset: true }).safeParse(since);
  if (!parsed.success) return { ok: false, code: "invalid-input" };
  const { data, error } = await client.rpc("aureon_sync_pull" as never, { p_since: parsed.data } as never);
  if (error) return fail(error);
  try {
    const r = data as {
      cursor: string;
      has_more: boolean;
      tables: Record<string, Row[]>;
      deleted: { entity: string; id: string }[];
      preferences: Partial<PreferencesRow> | null;
      rate_sets: Row[];
      rate_quotes: Row[];
      profile: ProfileRow | null;
    };
    const records = {} as PullResult["records"];
    for (const entity of ENTITY_NAMES) {
      (records as Record<string, unknown[]>)[entity] = (r.tables?.[ENTITY_TABLES[entity]] ?? []).map((row) => rowToRecord(entity, row));
    }
    const deleted = (r.deleted ?? []).filter((d): d is { entity: EntityName; id: string } => (ENTITY_NAMES as readonly string[]).includes(d.entity));
    const prefs = { ...DEFAULT_PREFS, ...(r.preferences ?? {}) };
    const now = new Date().toISOString();
    const profileRow: ProfileRow = r.profile ?? { id: user.id, username: null, full_name: "", phone: "", country: "", region: "", created_at: now, updated_at: now };
    return {
      ok: true,
      records,
      deleted,
      settings: settingsFromRows(prefs, (r.rate_sets ?? []) as unknown as RateSetRow[], (r.rate_quotes ?? []) as unknown as QuoteRow[]),
      profile: profileFromRows(profileRow, prefs, user.email),
      cursor: new Date(r.cursor).toISOString(),
      hasMore: Boolean(r.has_more),
    };
  } catch (e) {
    if ((e as { code?: string }).code === "VALIDATION_FAILED") return { ok: false, code: "invalid-data" };
    return fail(e);
  }
}

/* -------------------------------------------------------------------------------------------- */
/* Key material (Step 18) — only WRAPPED keys; the server never sees a key in clear              */
/* -------------------------------------------------------------------------------------------- */

const envelopeToApp = (r: Row) => ({
  id: r.id, kind: r.kind, rootVersion: r.root_version, kdf: r.kdf, iterations: r.iterations, salt: r.salt, iv: r.iv,
  wrappedKey: r.wrapped_key, algorithm: r.algorithm, formatVersion: r.format_version, status: r.status,
});
const dataKeyToApp = (r: Row) => ({
  keyVersion: r.key_version, rootVersion: r.root_version, iv: r.iv, wrappedKey: r.wrapped_key, algorithm: r.algorithm, formatVersion: r.format_version, status: r.status,
});

/** The user's wrapped key material (null = encryption not set up yet). */
export async function getKeyMaterial(client: Client): Promise<DataResult<{ material: KeyMaterial | null; purgePending: boolean }>> {
  try {
    const state = await client.from("encryption_state" as never).select("root_version, active_key_version, rotation_state").maybeSingle();
    if (state.error) throw state.error;
    const st = state.data as { root_version: number; active_key_version: number; rotation_state: string } | null;
    if (!st) return { ok: true, material: null, purgePending: false };
    const envelopes = await client.from("encryption_key_envelopes" as never).select("*").eq("status" as never, "active" as never).eq("root_version" as never, st.root_version as never);
    if (envelopes.error) throw envelopes.error;
    const keys = await client.from("encryption_data_keys" as never).select("*").eq("root_version" as never, st.root_version as never);
    if (keys.error) throw keys.error;
    const parsed = keyMaterialSchema.safeParse({
      rootVersion: st.root_version,
      activeKeyVersion: st.active_key_version,
      envelopes: ((envelopes.data ?? []) as Row[]).map(envelopeToApp),
      dataKeys: ((keys.data ?? []) as Row[]).map(dataKeyToApp),
    });
    if (!parsed.success) return { ok: false, code: "invalid-data" };
    return { ok: true, material: parsed.data, purgePending: st.rotation_state === "purge-pending" };
  } catch (error) {
    return fail(error);
  }
}

const keyRpc = async (client: Client, fn: string, args: Record<string, unknown>): Promise<DataResult> => {
  const { error } = await client.rpc(fn as never, args as never);
  return error ? fail(error) : { ok: true };
};

export async function keysSetup(client: Client, input: unknown): Promise<DataResult> {
  const parsed = z.strictObject({ envelopes: z.array(rootEnvelopeSchema).length(2), dataKey: wrappedDataKeySchema }).safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid-input" };
  return keyRpc(client, "aureon_keys_setup", { p_envelopes: parsed.data.envelopes, p_data_key: parsed.data.dataKey });
}

export async function keysReplaceEnvelope(client: Client, input: unknown): Promise<DataResult> {
  const parsed = rootEnvelopeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid-input" };
  return keyRpc(client, "aureon_keys_replace_envelope", { p_envelope: parsed.data });
}

export async function keysAddDataKey(client: Client, expectedActive: unknown, dataKey: unknown): Promise<DataResult> {
  const e = z.number().int().min(1).safeParse(expectedActive);
  const k = wrappedDataKeySchema.safeParse(dataKey);
  if (!e.success || !k.success) return { ok: false, code: "invalid-input" };
  return keyRpc(client, "aureon_keys_add_data_key", { p_expected_active: e.data, p_data_key: k.data });
}

export async function keysRotateRoot(client: Client, expectedRoot: unknown, envelopes: unknown, dataKeys: unknown): Promise<DataResult> {
  const r = z.number().int().min(1).safeParse(expectedRoot);
  const e = z.array(rootEnvelopeSchema).length(2).safeParse(envelopes);
  const k = z.array(wrappedDataKeySchema).min(1).max(1000).safeParse(dataKeys);
  if (!r.success || !e.success || !k.success) return { ok: false, code: "invalid-input" };
  return keyRpc(client, "aureon_keys_rotate_root", { p_expected_root: r.data, p_envelopes: e.data, p_data_keys: k.data });
}

export async function keysPurge(client: Client, rootVersion: unknown): Promise<DataResult> {
  const r = z.number().int().min(1).safeParse(rootVersion);
  if (!r.success) return { ok: false, code: "invalid-input" };
  return keyRpc(client, "aureon_keys_purge", { p_root: r.data });
}

