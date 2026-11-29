import { ENTITY_SCHEMAS, type EntityName } from "@/domain/schemas";
import { userProfileSchema } from "@/domain/profile";

/**
 * Step 18 — the encrypted field representation (pure; shared by the browser, the server and the
 * tests). One sensitive field = one versioned envelope string, stored in the field's own column:
 *
 *   enc:v1:A256GCM:k<keyVersion>:<iv base64url, 12 bytes>:<ciphertext ‖ 128-bit tag, base64url>
 *
 *   v1       envelope format version (a future format is a new prefix, read side by side)
 *   A256GCM  algorithm: AES-256-GCM, 96-bit IV, 128-bit tag (WebCrypto appends the tag)
 *   k<n>     data key version (encryption_data_keys.key_version) — rotation-friendly
 *   AAD      "aureon|<header>|<userId>|<entity>|<recordId>|<field>": a ciphertext only opens in
 *            its own user, record and field (copying it elsewhere fails the GCM check)
 *
 * Plaintext stays for structural fields the app and the database need (ids, foreign keys,
 * types, statuses, dates, amounts, currencies, revisions) — see docs/security/encryption.md.
 */
export const ENVELOPE_VERSION = "v1";
export const ENVELOPE_ALGORITHM = "A256GCM";
export const ENVELOPE_PATTERN = /^enc:v1:A256GCM:k([1-9][0-9]{0,5}):([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22,})$/;
/** Same bound as public.aureon_is_sealed (SQL 12). */
export const ENVELOPE_MAX_LENGTH = 8100;

export type SealedEntity = EntityName | "profiles";
/** What an envelope's AAD can name: a record's entity, or a JSON backup (Step 19 integrity seal). */
export type AadScope = SealedEntity | "backups";

/** Encrypted field mapping (the single source; the SQL 12 constraints mirror it). */
export const SENSITIVE_FIELDS: Record<SealedEntity, readonly string[]> = {
  accounts: ["name", "institution"],
  categories: ["name"],
  cards: ["name"],
  recurrences: ["description", "notes"],
  bills: ["name", "description", "notes"],
  transactions: ["description", "notes"],
  budgets: ["name", "description"],
  goals: ["name", "description"],
  goalContributions: ["description"],
  profiles: ["fullName", "phone", "region"],
};

export function isSealed(value: unknown): value is string {
  return typeof value === "string" && value.length <= ENVELOPE_MAX_LENGTH && ENVELOPE_PATTERN.test(value);
}

export interface ParsedEnvelope {
  header: string;
  keyVersion: number;
  iv: Uint8Array<ArrayBuffer>;
  data: Uint8Array<ArrayBuffer>;
}

export function parseEnvelope(value: string): ParsedEnvelope {
  const m = value.length <= ENVELOPE_MAX_LENGTH ? ENVELOPE_PATTERN.exec(value) : null;
  if (!m) throw new Error("Not an AUREON v1 envelope");
  return { header: `enc:${ENVELOPE_VERSION}:${ENVELOPE_ALGORITHM}:k${m[1]}`, keyVersion: Number(m[1]), iv: fromB64url(m[2]!), data: fromB64url(m[3]!) };
}

export function formatEnvelope(keyVersion: number, iv: Uint8Array, data: Uint8Array): string {
  return `enc:${ENVELOPE_VERSION}:${ENVELOPE_ALGORITHM}:k${keyVersion}:${toB64url(iv)}:${toB64url(data)}`;
}

export function fieldAad(header: string, userId: string, entity: AadScope, recordId: string, field: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`aureon|${header}|${userId}|${entity}|${recordId}|${field}`);
}

export function toB64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(text: string): Uint8Array<ArrayBuffer> {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Fields of this record that carry a value in clear (legacy data, Steps 16–17). In profiles an
 * empty string means "not filled in" (the columns are NOT NULL DEFAULT '') and is not sealed.
 */
export function plaintextFields(entity: SealedEntity, record: Record<string, unknown>): string[] {
  return SENSITIVE_FIELDS[entity].filter((f) => record[f] !== null && record[f] !== undefined && !(entity === "profiles" && record[f] === "") && !isSealed(record[f]));
}

/**
 * Validates a record whose sensitive fields are envelopes, with the entity's own Zod schema:
 * each envelope is replaced by a neutral placeholder so every structural rule (types, amounts,
 * dates, references, refinements) still applies. The content of an envelope cannot be checked
 * on the server — that is the point; the browser validates it before encrypting.
 */
export function validateSealedRecord(
  entity: EntityName,
  record: unknown,
  options: { allowPlaintext?: boolean } = {},
): { ok: true; value: Record<string, unknown> } | { ok: false; issues: string[] } {
  if (!record || typeof record !== "object") return { ok: false, issues: ["not an object"] };
  const r = record as Record<string, unknown>;
  const probe: Record<string, unknown> = { ...r };
  for (const f of SENSITIVE_FIELDS[entity]) {
    const v = r[f];
    if (v === null || v === undefined) continue;
    if (isSealed(v)) probe[f] = "x";
    else if (!options.allowPlaintext) return { ok: false, issues: [`${entity}.${f}: must be encrypted`] };
  }
  const parsed = ENTITY_SCHEMAS[entity].safeParse(probe);
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.slice(0, 3).map((i) => `${entity} ${i.path.join(".")}: ${i.message}`) };
  const out = parsed.data as Record<string, unknown>;
  for (const f of SENSITIVE_FIELDS[entity]) if (isSealed(r[f])) out[f] = r[f];
  return { ok: true, value: out };
}

/** Same, for the profile fields that are encrypted (the rest of the profile in clear). */
export function validateSealedProfile(profile: Record<string, unknown>, options: { allowPlaintext?: boolean } = {}): boolean {
  const probe: Record<string, unknown> = { ...profile };
  for (const f of SENSITIVE_FIELDS.profiles) {
    const v = profile[f];
    if (isSealed(v)) probe[f] = f === "phone" ? "" : "x";
    else if (!options.allowPlaintext && typeof v === "string" && v !== "") return false;
  }
  return userProfileSchema.partial().safeParse(probe).success;
}
