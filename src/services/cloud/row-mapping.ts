import { DEFAULT_PROFILE_PREFERENCES, USERNAME_PATTERN, userProfileSchema, type UserProfile } from "@/domain/profile";
import { defaultExchangeSettings, exchangeSettingsSchema, type ExchangeSettings, type RateSet } from "@/domain/fx";
import { ENTITY_NAMES, financialSettingsSchema, type EntityName, type EntityOf, type FinancialSettings } from "@/domain/schemas";
import { AppError } from "@/lib/errors/app-error";
import { toIsoWithOffset } from "@/lib/formatting/date";
import { isSealed, SENSITIVE_FIELDS, validateSealedRecord } from "@/services/crypto/field-envelope";

/**
 * Domain record ↔ Supabase row (Step 16). Pure functions, shared by the server data service and
 * the tests; the field-by-field contract is docs/database/TYPESCRIPT-POSTGRES-MAPPING.md.
 *
 * - camelCase ↔ snake_case; `transaction.conversion` ↔ the 10 `conv_*` columns;
 * - `user_id` and `server_updated_at` never come from the client and are dropped on read;
 * - timestamptz comes back in UTC: re-formatted with the app's offset (same instant);
 * - NULL in an optional-only Zod field ⇒ the key is omitted (strict schemas reject null there);
 * - every row read is validated by the entity's Zod schema: nothing unvalidated reaches the app.
 *   Step 18: sensitive fields arrive as encrypted envelopes (or, for rows written before
 *   Step 18, in clear); the structure is validated here, the content after decryption.
 */
export type Row = Record<string, unknown>;

export const ENTITY_TABLES: Record<EntityName, string> = {
  accounts: "accounts",
  categories: "categories",
  cards: "cards",
  recurrences: "recurrences",
  bills: "bills",
  transactions: "transactions",
  budgets: "budgets",
  goals: "goals",
  goalContributions: "goal_contributions",
};

/** Write order (referenced tables first). Deletions use the reverse order. */
export const ENTITY_WRITE_ORDER: EntityName[] = ["accounts", "categories", "cards", "recurrences", "bills", "transactions", "budgets", "goals", "goalContributions"];

const TIMESTAMP_FIELDS = new Set(["createdAt", "updatedAt", "deletedAt", "cancelledAt", "completedAt", "archivedAt"]);
const OPTIONAL_ONLY: Partial<Record<EntityName, string[]>> = {
  budgets: ["status"],
  bills: ["description", "recurrenceId", "occurrenceDate"],
  recurrences: ["cancelledAt", "notes"],
  transactions: ["legacyIds", "conversion"],
};
const SERVER_ONLY = new Set(["user_id", "server_updated_at"]);

const toSnake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const toCamel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** A timestamptz value as the app writes it: ISO with the app's offset, second precision. */
export function formatInstant(value: string): string {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) throw new AppError("VALIDATION_FAILED", "Invalid timestamp from the server");
  return toIsoWithOffset(instant);
}

const CONVERSION_FIELDS = ["from", "to", "amount", "converted", "rate", "mode", "rateSetId", "source", "rateAt", "overridden"] as const;

export function recordToRow<N extends EntityName>(entity: N, record: EntityOf<N>): Row {
  const row: Row = {};
  for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
    if (entity === "transactions" && key === "conversion") continue;
    row[toSnake(key)] = value === undefined ? null : value;
  }
  if (entity === "transactions") {
    const conversion = (record as { conversion?: Record<string, unknown> }).conversion;
    for (const f of CONVERSION_FIELDS) row[`conv_${toSnake(f)}`] = conversion ? (conversion[f] ?? null) : null;
  }
  for (const key of OPTIONAL_ONLY[entity] ?? []) if (!(toSnake(key) in row) && key !== "conversion") row[toSnake(key)] = null;
  return row;
}

export function rowToRecord<N extends EntityName>(entity: N, row: Row): EntityOf<N> {
  const out: Record<string, unknown> = {};
  const conversion: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) {
    if (SERVER_ONLY.has(column)) continue;
    if (entity === "transactions" && column.startsWith("conv_")) {
      conversion[toCamel(column.slice(5))] = value;
      continue;
    }
    const key = toCamel(column);
    out[key] = TIMESTAMP_FIELDS.has(key) && typeof value === "string" ? formatInstant(value) : value;
  }
  if (entity === "transactions") {
    if (conversion.from !== null && conversion.from !== undefined) {
      out.conversion = { ...conversion, rateAt: formatInstant(String(conversion.rateAt)) };
    }
  }
  for (const key of OPTIONAL_ONLY[entity] ?? []) if (out[key] === null || out[key] === undefined) delete out[key];
  const parsed = validateSealedRecord(entity, out, { allowPlaintext: true });
  if (!parsed.ok) {
    throw new AppError("VALIDATION_FAILED", `A ${entity} row from the server failed validation`, {
      details: parsed.issues.map((i) => `${String(row.id ?? "?")} ${i}`),
    });
  }
  return parsed.value as EntityOf<N>;
}

/** Instant-level equality used by the migration verification (offsets may differ in text). */
export function sameRecord(entity: EntityName, a: unknown, b: unknown): boolean {
  const norm = (r: unknown) => JSON.stringify(recordToRow(entity, r as never), (key, value: unknown) => {
    if (typeof value === "string" && /T\d{2}:\d{2}:\d{2}/.test(value) && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
    return value;
  }, 0);
  const sort = (s: string) => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(s) as Row).sort(([x], [y]) => x.localeCompare(y))));
  return sort(norm(a)) === sort(norm(b));
}

export const isEntityName = (value: string): value is EntityName => (ENTITY_NAMES as string[]).includes(value);

/* -------------------------------------------------------------------------------------------- */
/* Settings: user_preferences + exchange_rate_sets + exchange_rate_quotes ↔ FinancialSettings     */
/* -------------------------------------------------------------------------------------------- */

export interface PreferencesRow {
  base_currency: string;
  secondary_currency: string | null;
  timezone: string;
  locale: string;
  number_format: string;
  first_day_of_week: string;
  language: string;
  date_format: string;
  enabled_currencies: string[];
  default_conversion_mode: string;
  active_rate_set_id: string | null;
  provider_enabled: boolean;
}
export interface RateSetRow {
  id: string;
  name: string;
  kind: string;
  base: string;
  deleted_at?: string | null;
}
export interface QuoteRow {
  rate_set_id: string;
  currency: string;
  mode: "manual" | "automatic";
  rate: string;
  quoted_at: string;
  source: string;
}

export function settingsFromRows(prefs: PreferencesRow, sets: RateSetRow[], quotes: QuoteRow[]): FinancialSettings {
  const live = sets.filter((s) => !s.deleted_at);
  const rateSets: RateSet[] = live.map((s) => {
    const manual: Record<string, unknown> = {};
    const automatic: Record<string, unknown> = {};
    for (const q of quotes.filter((x) => x.rate_set_id === s.id)) {
      (q.mode === "manual" ? manual : automatic)[q.currency] = { rate: q.rate, updatedAt: formatInstant(q.quoted_at), source: q.source };
    }
    return { id: s.id, name: s.name, kind: s.kind, base: s.base, manual, automatic } as RateSet;
  });
  let exchange: ExchangeSettings | undefined;
  if (rateSets.length > 0) {
    const candidate = {
      enabledCurrencies: prefs.enabled_currencies,
      defaultMode: prefs.default_conversion_mode,
      activeRateSetId: rateSets.some((r) => r.id === prefs.active_rate_set_id) ? prefs.active_rate_set_id : rateSets[0]!.id,
      rateSets,
      providerEnabled: prefs.provider_enabled,
    };
    const parsed = exchangeSettingsSchema.safeParse(candidate);
    exchange = parsed.success ? parsed.data : defaultExchangeSettings(prefs.base_currency as never);
  }
  const settings = {
    baseCurrency: prefs.base_currency,
    timezone: prefs.timezone,
    locale: prefs.locale,
    firstDayOfWeek: prefs.first_day_of_week,
    numberFormat: prefs.number_format,
    ...(exchange ? { exchange } : {}),
  };
  const parsed = financialSettingsSchema.safeParse(settings);
  if (!parsed.success) throw new AppError("VALIDATION_FAILED", "Preferences from the server failed validation");
  return parsed.data;
}

export function settingsToRows(settings: FinancialSettings): { prefs: Partial<PreferencesRow>; sets: RateSetRow[]; quotes: QuoteRow[] } {
  const exchange = settings.exchange;
  const prefs: Partial<PreferencesRow> = {
    base_currency: settings.baseCurrency,
    timezone: settings.timezone,
    locale: settings.locale,
    number_format: settings.numberFormat,
    first_day_of_week: settings.firstDayOfWeek,
  };
  const sets: RateSetRow[] = [];
  const quotes: QuoteRow[] = [];
  if (exchange) {
    prefs.enabled_currencies = exchange.enabledCurrencies;
    prefs.default_conversion_mode = exchange.defaultMode;
    prefs.active_rate_set_id = exchange.activeRateSetId;
    prefs.provider_enabled = exchange.providerEnabled;
    for (const s of exchange.rateSets) {
      sets.push({ id: s.id, name: s.name, kind: s.kind, base: s.base });
      for (const [mode, map] of [["manual", s.manual], ["automatic", s.automatic]] as const) {
        for (const [currency, q] of Object.entries(map)) {
          if (q) quotes.push({ rate_set_id: s.id, currency, mode, rate: q.rate, quoted_at: q.updatedAt, source: q.source });
        }
      }
    }
  }
  return { prefs, sets, quotes };
}

/* -------------------------------------------------------------------------------------------- */
/* Profile: profiles + user_preferences ↔ UserProfile (the device profile of the identity)        */
/* -------------------------------------------------------------------------------------------- */

export interface ProfileRow {
  id: string;
  username: string | null;
  full_name: string;
  phone: string;
  country: string;
  region: string;
  created_at: string;
  updated_at: string;
}

export function deriveUsername(email: string): string {
  const base = (email.split("@")[0] ?? "")
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 32)
    .replace(/[._-]+$/g, "");
  return USERNAME_PATTERN.test(base) ? base : "usuario";
}

export function profileFromRows(profile: ProfileRow, prefs: Pick<PreferencesRow, "secondary_currency" | "language" | "date_format">, email: string): UserProfile {
  const candidate = {
    id: profile.id,
    username: profile.username && USERNAME_PATTERN.test(profile.username) ? profile.username : deriveUsername(email),
    fullName: profile.full_name ?? "",
    // The login email belongs to Supabase Auth and is never copied into the profile (D-SB-06).
    email: "",
    phone: profile.phone ?? "",
    country: profile.country ?? "",
    region: profile.region ?? "",
    secondaryCurrency: prefs.secondary_currency ?? DEFAULT_PROFILE_PREFERENCES.secondaryCurrency,
    language: prefs.language ?? DEFAULT_PROFILE_PREFERENCES.language,
    dateFormat: prefs.date_format ?? DEFAULT_PROFILE_PREFERENCES.dateFormat,
    createdAt: formatInstant(profile.created_at),
    updatedAt: formatInstant(profile.updated_at),
  };
  // Step 18: encrypted profile fields are checked structurally (their content after decryption).
  const probe: Record<string, unknown> = { ...candidate };
  for (const f of SENSITIVE_FIELDS.profiles) if (isSealed(probe[f])) probe[f] = "";
  const parsed = userProfileSchema.safeParse(probe);
  if (parsed.success) for (const f of SENSITIVE_FIELDS.profiles) if (isSealed((candidate as Record<string, unknown>)[f])) (parsed.data as Record<string, unknown>)[f] = (candidate as Record<string, unknown>)[f];
  if (!parsed.success) {
    // A value written elsewhere that the app cannot show: fall back to safe defaults, keep the id.
    return userProfileSchema.parse({ ...candidate, fullName: "", phone: "", country: "", region: "", ...DEFAULT_PROFILE_PREFERENCES });
  }
  return parsed.data;
}
