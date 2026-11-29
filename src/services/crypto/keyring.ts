import type { EntityName } from "@/domain/schemas";
import { AppError } from "@/lib/errors/app-error";
import { fieldAad, formatEnvelope, isSealed, parseEnvelope, SENSITIVE_FIELDS, type SealedEntity } from "./field-envelope";
import { importDataKey, randomBytes, unwrapDataKeyBytes, type KeyMaterial } from "./keys";

/**
 * Step 18 — the unlocked keys of the signed-in user, in memory only: the User Root Key as a
 * non-extractable HKDF key and every data key version as a non-extractable AES-GCM key. The
 * raw bytes are wiped as soon as they are imported. `lock()` (logout) drops them.
 *
 * This is the encryption service of the data layer: records are sealed field by field before
 * they leave the browser (Server Actions → Supabase, the sync queue) and opened after they come
 * back. A field that does not open (altered, wrong key, swapped) is an error: nothing corrupted
 * or half-decrypted is ever returned.
 */
export class Keyring {
  readonly userId: string;
  readonly rootVersion: number;
  readonly activeKeyVersion: number;
  readonly root: CryptoKey;
  private readonly keys: Map<number, CryptoKey>;
  private locked = false;

  private constructor(userId: string, rootVersion: number, activeKeyVersion: number, root: CryptoKey, keys: Map<number, CryptoKey>) {
    this.userId = userId;
    this.rootVersion = rootVersion;
    this.activeKeyVersion = activeKeyVersion;
    this.root = root;
    this.keys = keys;
  }

  /** Unwraps every data key of the material that belongs to the current root. */
  static async open(userId: string, root: CryptoKey, material: KeyMaterial): Promise<Keyring> {
    const keys = new Map<number, CryptoKey>();
    for (const w of material.dataKeys) {
      if (w.rootVersion !== material.rootVersion) continue;
      keys.set(w.keyVersion, await importDataKey(await unwrapDataKeyBytes(userId, root, w)));
    }
    if (!keys.has(material.activeKeyVersion)) throw new AppError("DECRYPTION_FAILED", "The active data key is missing");
    return new Keyring(userId, material.rootVersion, material.activeKeyVersion, root, keys);
  }

  get keyVersions(): number[] {
    return [...this.keys.keys()].sort((a, b) => a - b);
  }

  lock(): void {
    this.locked = true;
    this.keys.clear();
  }

  private key(version: number): CryptoKey {
    if (this.locked) throw new AppError("KEYS_LOCKED", "The keys are locked");
    const k = this.keys.get(version);
    if (!k) throw new AppError("DECRYPTION_FAILED", `Unknown data key version ${version}`);
    return k;
  }

  async sealField(entity: SealedEntity, recordId: string, field: string, plaintext: string): Promise<string> {
    const version = this.activeKeyVersion;
    const header = `enc:v1:A256GCM:k${version}`;
    const iv = randomBytes(12);
    const data = await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: fieldAad(header, this.userId, entity, recordId, field), tagLength: 128 },
      this.key(version),
      new TextEncoder().encode(plaintext),
    );
    return formatEnvelope(version, iv, new Uint8Array(data));
  }

  async openField(entity: SealedEntity, recordId: string, field: string, envelope: string): Promise<string> {
    const e = parseEnvelope(envelope);
    try {
      const plain = await globalThis.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: e.iv, additionalData: fieldAad(e.header, this.userId, entity, recordId, field), tagLength: 128 },
        this.key(e.keyVersion),
        e.data,
      );
      return new TextDecoder("utf-8", { fatal: true }).decode(plain);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("DECRYPTION_FAILED", `${entity}.${field} of ${recordId} did not decrypt`);
    }
  }

  /** A copy of the record with every sensitive field sealed (already sealed fields are kept). */
  async sealRecord<T extends Record<string, unknown>>(entity: EntityName, record: T): Promise<T> {
    const out: Record<string, unknown> = { ...record };
    const id = String(record.id);
    for (const f of SENSITIVE_FIELDS[entity]) {
      const v = record[f];
      if (v === null || v === undefined || isSealed(v)) continue;
      if (typeof v !== "string") throw new AppError("VALIDATION_FAILED", `${entity}.${f} is not text`);
      out[f] = await this.sealField(entity, id, f, v);
    }
    return out as T;
  }

  /** A copy with every sealed field opened. Plaintext (legacy, pre-Step-18) passes through. */
  async openRecord<T extends Record<string, unknown>>(entity: EntityName, record: T): Promise<T> {
    const out: Record<string, unknown> = { ...record };
    const id = String(record.id);
    for (const f of SENSITIVE_FIELDS[entity]) if (isSealed(record[f])) out[f] = await this.openField(entity, id, f, record[f]);
    return out as T;
  }

  async sealProfileFields<T extends Record<string, unknown>>(profileId: string, fields: T): Promise<T> {
    const out: Record<string, unknown> = { ...fields };
    for (const f of SENSITIVE_FIELDS.profiles) {
      const v = fields[f];
      if (typeof v === "string" && v !== "" && !isSealed(v)) out[f] = await this.sealField("profiles", profileId, f, v);
    }
    return out as T;
  }

  async openProfileFields<T extends Record<string, unknown>>(profileId: string, fields: T): Promise<T> {
    const out: Record<string, unknown> = { ...fields };
    for (const f of SENSITIVE_FIELDS.profiles) if (isSealed(fields[f])) out[f] = await this.openField("profiles", profileId, f, fields[f] as string);
    return out as T;
  }
}

/* ------------------------------------------------------------------ the session's keyring */

let current: Keyring | null = null;

export function setKeyring(k: Keyring | null): void {
  if (current && current !== k) current.lock();
  current = k;
}

export function getKeyring(userId: string): Keyring {
  if (!current || current.userId !== userId) throw new AppError("KEYS_LOCKED", "The encryption keys are locked");
  return current;
}

export function peekKeyring(): Keyring | null {
  return current;
}

/** Logout: the unlocked keys leave memory (as far as JavaScript allows). */
export function lockKeyring(): void {
  current?.lock();
  current = null;
}
