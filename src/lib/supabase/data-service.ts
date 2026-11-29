import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { ENTITY_NAMES, ENTITY_SCHEMAS, financialSettingsSchema, type EntityName, type EntityOf, type FinancialSettings } from "@/domain/schemas";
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

async function selectAll(client: Client, table: string): Promise<Row[]> {
  const rows: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await client
      .from(table as never)
      .select("*")
      .order("id" as never)
      .range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as Row[]));
    if (!data || data.length < PAGE) return rows;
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
  const { data, error } = await client.from(table).select("*").limit(5000);
  if (error) throw error;
  return (data ?? []) as Row[];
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
    const record = ENTITY_SCHEMAS[change.entity].safeParse(change.record);
    if (!record.success) {
      return { ok: false, code: "invalid-input", details: record.error.issues.slice(0, 3).map((i) => `${change.entity} ${i.path.join(".")}: ${i.message}`) };
    }
    if (change.kind === "update" && change.baseRev === null) return { ok: false, code: "invalid-input" };
    payload.push({ table: ENTITY_TABLES[change.entity], kind: change.kind, row: recordToRow(change.entity, record.data as never), base_rev: change.baseRev });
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
const preferencesInputSchema = z.strictObject({
  settings: financialSettingsSchema.optional(),
  display: userProfileSchema.pick({ secondaryCurrency: true, language: true, dateFormat: true }).strict().optional(),
  profile: userProfileSchema.pick({ fullName: true, phone: true, country: true, region: true }).strict().optional(),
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
      const record = ENTITY_SCHEMAS[op.entity].safeParse(op.record);
      if (!record.success) {
        return { ok: false, code: "invalid-input", details: record.error.issues.slice(0, 3).map((i) => `${op.entity} ${i.path.join(".")}: ${i.message}`) };
      }
      if (op.kind === "update" && op.baseRev === null) return { ok: false, code: "invalid-input" };
      row = recordToRow(op.entity, record.data as never);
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
