import { z } from "zod";
import { AppError } from "@/lib/errors/app-error";
import { fromB64url, toB64url } from "./field-envelope";

/**
 * Step 18 — key hierarchy (Web Crypto only; no custom algorithm; no hard-coded key):
 *
 *   encryption passphrase ──PBKDF2-SHA-256 (600 000, salt 16 B)──▶ KEK_pass ─┐
 *   recovery code (160 random bits) ──HKDF-SHA-256 (salt 16 B)──▶ KEK_rec ───┤ AES-256-GCM wrap
 *                                                                            ▼
 *                         User Root Key (URK, 256 random bits, version r) ◀─ root envelopes
 *                                 │ HKDF-SHA-256 (salt = user id, info "aureon/v1/dek-wrap/r")
 *                                 ▼
 *                         DEK-wrapping key ──AES-256-GCM wrap──▶ DEK v1, v2, … (256 bits each)
 *                                                                  │
 *                                         AES-256-GCM per field ◀──┘ (field-envelope.ts)
 *
 * The passphrase is NOT the login password (authentication and encryption are separate: a
 * login password change or reset never touches the keys). Only wrapped material leaves the
 * browser; the server stores it in encryption_key_envelopes / encryption_data_keys (SQL 12).
 */
export const KDF_PBKDF2 = "PBKDF2-SHA256";
export const KDF_HKDF = "HKDF-SHA256";
export const PASSPHRASE_ITERATIONS = 600_000;
export const MIN_PASSPHRASE_LENGTH = 12;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const SALT_BYTES = 16;
const RECOVERY_BYTES = 20;
const enc = new TextEncoder();

const b64 = z.string().regex(/^[A-Za-z0-9_-]+$/);
/** Same limits as the CHECK constraints of SQL 12 (sizes, and a KDF that cannot be weakened). */
export const rootEnvelopeSchema = z
  .strictObject({
    id: z.uuid(),
    kind: z.enum(["passphrase", "recovery"]),
    rootVersion: z.number().int().min(1),
    kdf: z.enum([KDF_PBKDF2, KDF_HKDF]),
    iterations: z.number().int().min(0).max(10_000_000),
    salt: b64.length(22),
    iv: b64.length(16),
    wrappedKey: b64.length(64),
    algorithm: z.literal("A256GCM"),
    formatVersion: z.literal(1),
    status: z.enum(["active", "retired"]),
  })
  .refine((e) => (e.kind === "passphrase" ? e.kdf === KDF_PBKDF2 && e.iterations >= PASSPHRASE_ITERATIONS : e.kdf === KDF_HKDF && e.iterations === 0), "weak or mismatched KDF");
export type RootEnvelope = z.infer<typeof rootEnvelopeSchema>;

export const wrappedDataKeySchema = z.strictObject({
  keyVersion: z.number().int().min(1),
  rootVersion: z.number().int().min(1),
  iv: b64.length(16),
  wrappedKey: b64.length(64),
  algorithm: z.literal("A256GCM"),
  formatVersion: z.literal(1),
  status: z.enum(["active", "retired"]),
});
export type WrappedDataKey = z.infer<typeof wrappedDataKeySchema>;

export const keyMaterialSchema = z.strictObject({
  rootVersion: z.number().int().min(1),
  activeKeyVersion: z.number().int().min(1),
  envelopes: z.array(rootEnvelopeSchema),
  dataKeys: z.array(wrappedDataKeySchema),
});
export type KeyMaterial = z.infer<typeof keyMaterialSchema>;

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new AppError("UNKNOWN", "Web Crypto unavailable");
  return s;
}

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  return globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(n)));
}

/** Best effort: overwrite key bytes once they are no longer needed. */
export function wipe(bytes: Uint8Array | null | undefined): void {
  bytes?.fill(0);
}

/* ------------------------------------------------------------------ passphrase & recovery code */

export function checkPassphrase(passphrase: string): "too-short" | null {
  return passphrase.length < MIN_PASSPHRASE_LENGTH ? "too-short" : null;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 160 random bits as 32 Crockford base-32 characters, in groups of four (no 0/O, 1/I/L ambiguity on input). */
export function generateRecoveryCode(): string {
  const bytes = randomBytes(RECOVERY_BYTES);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  wipe(bytes);
  return out.match(/.{4}/g)!.join("-");
}

export function parseRecoveryCode(code: string): Uint8Array<ArrayBuffer> | null {
  const clean = code.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (!/^[0-9A-HJKMNP-TV-Z]{32}$/.test(clean)) return null;
  const out = new Uint8Array(new ArrayBuffer(RECOVERY_BYTES));
  let bits = 0;
  let value = 0;
  let i = 0;
  for (const ch of clean) {
    value = (value << 5) | CROCKFORD.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out[i++] = (value >>> (bits - 8)) & 255;
      bits -= 8;
    }
  }
  return out;
}

async function passphraseKek(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const base = await subtle().importKey("raw", enc.encode(passphrase.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function recoveryKek(code: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const base = await subtle().importKey("raw", code, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode("aureon/v1/recovery") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

function rootAad(userId: string, e: Pick<RootEnvelope, "id" | "kind" | "rootVersion">): Uint8Array<ArrayBuffer> {
  return enc.encode(`aureon|root|v1|${userId}|${e.kind}|${e.rootVersion}|${e.id}`);
}

/* ------------------------------------------------------------------ root key */

export function generateRootKey(): Uint8Array<ArrayBuffer> {
  return randomBytes(KEY_BYTES);
}

export async function sealRootWithPassphrase(userId: string, urk: Uint8Array, rootVersion: number, passphrase: string, iterations = PASSPHRASE_ITERATIONS): Promise<RootEnvelope> {
  if (checkPassphrase(passphrase)) throw new AppError("VALIDATION_FAILED", "Passphrase too short");
  const id = globalThis.crypto.randomUUID();
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const meta = { id, kind: "passphrase" as const, rootVersion };
  const kek = await passphraseKek(passphrase, salt, iterations);
  const data = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: rootAad(userId, meta), tagLength: 128 }, kek, urk as BufferSource));
  return { ...meta, kdf: KDF_PBKDF2, iterations, salt: toB64url(salt), iv: toB64url(iv), wrappedKey: toB64url(data), algorithm: "A256GCM", formatVersion: 1, status: "active" };
}

export async function sealRootWithRecovery(userId: string, urk: Uint8Array, rootVersion: number, recoveryCode: string): Promise<RootEnvelope> {
  const code = parseRecoveryCode(recoveryCode);
  if (!code) throw new AppError("VALIDATION_FAILED", "Invalid recovery code");
  const id = globalThis.crypto.randomUUID();
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const meta = { id, kind: "recovery" as const, rootVersion };
  const kek = await recoveryKek(code, salt);
  wipe(code);
  const data = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: rootAad(userId, meta), tagLength: 128 }, kek, urk as BufferSource));
  return { ...meta, kdf: KDF_HKDF, iterations: 0, salt: toB64url(salt), iv: toB64url(iv), wrappedKey: toB64url(data), algorithm: "A256GCM", formatVersion: 1, status: "active" };
}

/** Opens a root envelope; throws AUTH_FAILED for a wrong passphrase/code or altered envelope. */
export async function openRoot(userId: string, envelope: RootEnvelope, secret: string): Promise<Uint8Array<ArrayBuffer>> {
  let kek: CryptoKey;
  if (envelope.kind === "passphrase") {
    if (envelope.kdf !== KDF_PBKDF2 || envelope.iterations < PASSPHRASE_ITERATIONS) throw new AppError("AUTH_FAILED", "Weak or unknown key derivation");
    kek = await passphraseKek(secret, fromB64url(envelope.salt), envelope.iterations);
  } else {
    const code = parseRecoveryCode(secret);
    if (!code) throw new AppError("AUTH_FAILED", "Invalid recovery code");
    kek = await recoveryKek(code, fromB64url(envelope.salt));
    wipe(code);
  }
  try {
    return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: fromB64url(envelope.iv), additionalData: rootAad(userId, envelope), tagLength: 128 }, kek, fromB64url(envelope.wrappedKey)));
  } catch {
    throw new AppError("AUTH_FAILED", "Wrong passphrase or recovery code");
  }
}

/* ------------------------------------------------------------------ data keys */

/** The URK as a non-extractable HKDF key (kept in memory during the session; raw bytes wiped). */
export async function importRootKey(urk: Uint8Array<ArrayBuffer>, wipeRaw = false): Promise<CryptoKey> {
  try {
    return await subtle().importKey("raw", urk, "HKDF", false, ["deriveKey"]);
  } finally {
    if (wipeRaw) wipe(urk);
  }
}

async function dekWrapKey(userId: string, root: CryptoKey, rootVersion: number): Promise<CryptoKey> {
  const base = root;
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode(userId), info: enc.encode(`aureon/v1/dek-wrap/${rootVersion}`) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function dekAad(userId: string, keyVersion: number, rootVersion: number): Uint8Array<ArrayBuffer> {
  return enc.encode(`aureon|dek|v1|${userId}|${keyVersion}|${rootVersion}`);
}

export function generateDataKey(): Uint8Array<ArrayBuffer> {
  return randomBytes(KEY_BYTES);
}

export async function wrapDataKey(userId: string, root: CryptoKey, rootVersion: number, dek: Uint8Array, keyVersion: number, status: "active" | "retired" = "active"): Promise<WrappedDataKey> {
  const iv = randomBytes(IV_BYTES);
  const key = await dekWrapKey(userId, root, rootVersion);
  const data = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: dekAad(userId, keyVersion, rootVersion), tagLength: 128 }, key, dek as BufferSource));
  return { keyVersion, rootVersion, iv: toB64url(iv), wrappedKey: toB64url(data), algorithm: "A256GCM", formatVersion: 1, status };
}

export async function unwrapDataKeyBytes(userId: string, root: CryptoKey, w: WrappedDataKey): Promise<Uint8Array<ArrayBuffer>> {
  const key = await dekWrapKey(userId, root, w.rootVersion);
  try {
    return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: fromB64url(w.iv), additionalData: dekAad(userId, w.keyVersion, w.rootVersion), tagLength: 128 }, key, fromB64url(w.wrappedKey)));
  } catch {
    throw new AppError("DECRYPTION_FAILED", "A data key could not be unwrapped");
  }
}

/** The DEK as a non-extractable AES-GCM key (the raw bytes are wiped). */
export async function importDataKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  try {
    return await subtle().importKey("raw", raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  } finally {
    wipe(raw);
  }
}
