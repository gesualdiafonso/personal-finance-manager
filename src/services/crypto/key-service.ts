import { AppError } from "@/lib/errors/app-error";
import { call, cloudFailure, type DataTransport, type TransportResult } from "@/services/cloud/transport";
import { open as openSealed, seal } from "@/services/sync/sync-crypto";
import { deleteVault, readVault, writeVault } from "@/services/sync/sync-store";
import { fromB64url, toB64url } from "./field-envelope";
import { Keyring, getKeyring, setKeyring } from "./keyring";
import {
  generateDataKey,
  generateRecoveryCode,
  generateRootKey,
  importRootKey,
  keyMaterialSchema,
  openRoot,
  sealRootWithPassphrase,
  sealRootWithRecovery,
  unwrapDataKeyBytes,
  wipe,
  wrapDataKey,
  type KeyMaterial,
  type RootEnvelope,
  type WrappedDataKey,
} from "./keys";

/**
 * Step 18 — key management: setup, unlock (passphrase, recovery code, this device), passphrase
 * change, new recovery code, data key rotation and root key rotation. Every change is atomic on
 * the server (SQL 12), verified here by opening the new material, and only then are the
 * superseded envelopes purged — the previous key is never destroyed before verification.
 * Raw key bytes exist only for the duration of an operation and are wiped after it.
 */
export interface SetupResult {
  recoveryCode: string;
  keyring: Keyring;
}

async function ok<T extends object>(work: () => Promise<TransportResult<T>>): Promise<T> {
  const r = await call(work);
  if (!r.ok) throw cloudFailure(r);
  return r;
}

export async function fetchKeyMaterial(transport: DataTransport): Promise<{ material: KeyMaterial | null; purgePending: boolean }> {
  return ok(() => transport.getKeyMaterial());
}

function envelope(material: KeyMaterial, kind: RootEnvelope["kind"]): RootEnvelope {
  const e = material.envelopes.find((x) => x.kind === kind && x.status === "active" && x.rootVersion === material.rootVersion);
  if (!e) throw new AppError("DECRYPTION_FAILED", `No active ${kind} envelope`);
  return e;
}

/* ------------------------------------------------------------------ device ("recordar") */

async function remember(userId: string, urk: Uint8Array, material: KeyMaterial): Promise<void> {
  await writeVault({ userId, rootVersion: material.rootVersion, root: await seal("vault", userId, userId, { urk: toB64url(urk) }), material, savedAt: new Date().toISOString() });
}

/** "Recordar en este dispositivo" (approved design B, option 2). */
export async function rememberDevice(userId: string, urk: Uint8Array, material: KeyMaterial): Promise<void> {
  await remember(userId, urk, material);
}

async function refreshRememberedMaterial(userId: string, material: KeyMaterial): Promise<void> {
  const v = await readVault(userId).catch(() => undefined);
  if (v && v.rootVersion === material.rootVersion) await writeVault({ ...v, material, savedAt: new Date().toISOString() });
}

export async function forgetDevice(userId: string): Promise<void> {
  await deleteVault(userId);
}

export async function isDeviceRemembered(userId: string): Promise<boolean> {
  return Boolean(await readVault(userId).catch(() => undefined));
}

/**
 * Unlocks with the key kept on this device. `material` = what the server has now (null when
 * offline: the copy kept with the vault is used). A vault from an older root (rotated on
 * another device) cannot open the new data keys: null → the passphrase is needed.
 */
export async function unlockFromDevice(userId: string, material: KeyMaterial | null): Promise<Keyring | null> {
  const v = await readVault(userId).catch(() => undefined);
  if (!v) return null;
  const m = material ?? keyMaterialSchema.parse(v.material);
  if (m.rootVersion !== v.rootVersion) return null;
  let raw: Uint8Array<ArrayBuffer> | null = null;
  try {
    raw = fromB64url((await openSealed<{ urk: string }>("vault", userId, userId, v.root)).urk);
    const keyring = await Keyring.open(userId, await importRootKey(raw), m);
    if (material) await refreshRememberedMaterial(userId, material);
    setKeyring(keyring);
    return keyring;
  } catch {
    return null; // unreadable or stale vault: ask for the passphrase
  } finally {
    wipe(raw);
  }
}

/* ------------------------------------------------------------------ setup & unlock */

/** First time: root key v1, data key v1, envelopes for the passphrase and a NEW recovery code. */
export async function setupKeys(userId: string, passphrase: string, transport: DataTransport, options: { remember?: boolean } = {}): Promise<SetupResult> {
  const urk = generateRootKey();
  const dek = generateDataKey();
  const recoveryCode = generateRecoveryCode();
  try {
    const envelopes = [await sealRootWithPassphrase(userId, urk, 1, passphrase), await sealRootWithRecovery(userId, urk, 1, recoveryCode)];
    const root = await importRootKey(urk);
    const dataKey = await wrapDataKey(userId, root, 1, dek, 1);
    await ok(() => transport.keysSetup({ envelopes, dataKey }));
    // Verify what the server stored opens with the passphrase before using it.
    const { material } = await fetchKeyMaterial(transport);
    if (!material) throw new AppError("DECRYPTION_FAILED", "The key material was not stored");
    const check = await openRoot(userId, envelope(material, "passphrase"), passphrase);
    wipe(check);
    const keyring = await Keyring.open(userId, root, material);
    if (options.remember) await remember(userId, urk, material);
    setKeyring(keyring);
    return { recoveryCode, keyring };
  } finally {
    wipe(urk);
    wipe(dek);
  }
}

export async function unlockWithPassphrase(userId: string, material: KeyMaterial, passphrase: string, options: { remember?: boolean } = {}): Promise<Keyring> {
  const urk = await openRoot(userId, envelope(material, "passphrase"), passphrase);
  try {
    const keyring = await Keyring.open(userId, await importRootKey(urk), material);
    if (options.remember) await remember(userId, urk, material);
    setKeyring(keyring);
    return keyring;
  } finally {
    wipe(urk);
  }
}

/**
 * Forgotten passphrase: the recovery code opens the root key; the user sets a new passphrase,
 * and the used recovery code is replaced by a new one (shown once). Data and keys are kept.
 */
export async function recoverWithCode(userId: string, material: KeyMaterial, recoveryCode: string, newPassphrase: string, transport: DataTransport, options: { remember?: boolean } = {}): Promise<SetupResult> {
  const urk = await openRoot(userId, envelope(material, "recovery"), recoveryCode);
  return replaceSecrets(userId, urk, material, { passphrase: newPassphrase, newRecovery: true }, transport, options);
}

/** Writes new passphrase and/or recovery envelopes for the same root, verifies, then purges. */
async function replaceSecrets(
  userId: string,
  urk: Uint8Array<ArrayBuffer>,
  material: KeyMaterial,
  change: { passphrase?: string; newRecovery?: boolean },
  transport: DataTransport,
  options: { remember?: boolean } = {},
): Promise<SetupResult> {
  try {
    let recoveryCode = "";
    const writes: RootEnvelope[] = [];
    if (change.passphrase) writes.push(await sealRootWithPassphrase(userId, urk, material.rootVersion, change.passphrase));
    if (change.newRecovery) {
      recoveryCode = generateRecoveryCode();
      writes.push(await sealRootWithRecovery(userId, urk, material.rootVersion, recoveryCode));
    }
    for (const e of writes) await ok(() => transport.keysReplaceEnvelope(e));
    // Verify the stored material with the NEW secrets before removing the old envelopes.
    const { material: stored } = await fetchKeyMaterial(transport);
    if (!stored) throw new AppError("DECRYPTION_FAILED", "Key material missing after the change");
    if (change.passphrase) wipe(await openRoot(userId, envelope(stored, "passphrase"), change.passphrase));
    if (change.newRecovery) wipe(await openRoot(userId, envelope(stored, "recovery"), recoveryCode));
    await ok(() => transport.keysPurge(stored.rootVersion));
    const keyring = await Keyring.open(userId, await importRootKey(urk), stored);
    if (options.remember || (await isDeviceRemembered(userId))) await remember(userId, urk, stored);
    setKeyring(keyring);
    return { recoveryCode, keyring };
  } finally {
    wipe(urk);
  }
}

/** New encryption passphrase (the current one is required). The recovery code stays valid. */
export async function changePassphrase(userId: string, current: string, next: string, transport: DataTransport): Promise<void> {
  const { material } = await fetchKeyMaterial(transport);
  if (!material) throw new AppError("KEYS_LOCKED", "Encryption is not set up");
  const urk = await openRoot(userId, envelope(material, "passphrase"), current);
  await replaceSecrets(userId, urk, material, { passphrase: next }, transport);
}

/** A new recovery code (the old one stops working). The passphrase is required. */
export async function regenerateRecoveryCode(userId: string, passphrase: string, transport: DataTransport): Promise<string> {
  const { material } = await fetchKeyMaterial(transport);
  if (!material) throw new AppError("KEYS_LOCKED", "Encryption is not set up");
  const urk = await openRoot(userId, envelope(material, "passphrase"), passphrase);
  return (await replaceSecrets(userId, urk, material, { newRecovery: true }, transport)).recoveryCode;
}

/* ------------------------------------------------------------------ rotation */

/**
 * Data key rotation: a new DEK version for everything written from now on. Older versions stay
 * (status "retired") so historical records keep opening; nothing is re-encrypted.
 */
export async function rotateDataKey(userId: string, transport: DataTransport): Promise<Keyring> {
  const current = getKeyring(userId);
  const dek = generateDataKey();
  try {
    const next = current.activeKeyVersion + 1;
    const wrapped = await wrapDataKey(userId, current.root, current.rootVersion, dek, next);
    await ok(() => transport.keysAddDataKey(current.activeKeyVersion, wrapped));
    const { material } = await fetchKeyMaterial(transport);
    if (!material || material.activeKeyVersion !== next) throw new AppError("CONFLICT", "The rotation was not stored");
    const keyring = await Keyring.open(userId, current.root, material); // verifies every version opens
    await refreshRememberedMaterial(userId, material);
    setKeyring(keyring);
    return keyring;
  } finally {
    wipe(dek);
  }
}

/**
 * Root key rotation (the passphrase is required): a new URK; every data key is re-wrapped (no
 * record is re-encrypted); new passphrase and recovery envelopes (a NEW recovery code). Atomic
 * on the server; the old wraps are purged only after the new material verifies. If it is
 * interrupted after the server committed, `resumePendingPurge` finishes it at the next unlock.
 */
export async function rotateRootKey(userId: string, passphrase: string, transport: DataTransport): Promise<SetupResult> {
  const { material } = await fetchKeyMaterial(transport);
  if (!material) throw new AppError("KEYS_LOCKED", "Encryption is not set up");
  const oldUrk = await openRoot(userId, envelope(material, "passphrase"), passphrase);
  const newUrk = generateRootKey();
  const recoveryCode = generateRecoveryCode();
  try {
    const oldRoot = await importRootKey(oldUrk);
    const newRoot = await importRootKey(newUrk);
    const nextRoot = material.rootVersion + 1;
    const dataKeys: WrappedDataKey[] = [];
    for (const w of material.dataKeys.filter((k) => k.rootVersion === material.rootVersion)) {
      const raw = await unwrapDataKeyBytes(userId, oldRoot, w);
      try {
        dataKeys.push(await wrapDataKey(userId, newRoot, nextRoot, raw, w.keyVersion, w.status === "active" ? "active" : "retired"));
      } finally {
        wipe(raw);
      }
    }
    const envelopes = [await sealRootWithPassphrase(userId, newUrk, nextRoot, passphrase), await sealRootWithRecovery(userId, newUrk, nextRoot, recoveryCode)];
    await ok(() => transport.keysRotateRoot(material.rootVersion, envelopes, dataKeys));
    const { material: stored } = await fetchKeyMaterial(transport);
    if (!stored || stored.rootVersion !== nextRoot) throw new AppError("CONFLICT", "The rotation was not stored");
    wipe(await openRoot(userId, envelope(stored, "passphrase"), passphrase));
    wipe(await openRoot(userId, envelope(stored, "recovery"), recoveryCode));
    const keyring = await Keyring.open(userId, newRoot, stored); // every data key opens under the new root
    await ok(() => transport.keysPurge(nextRoot));
    if (await isDeviceRemembered(userId)) await remember(userId, newUrk, stored);
    setKeyring(keyring);
    return { recoveryCode, keyring };
  } finally {
    wipe(oldUrk);
    wipe(newUrk);
  }
}

/**
 * A change committed on the server but not purged (tab closed in between): once the current
 * material has opened (we are unlocked), the leftovers of the previous secrets are removed.
 */
export async function resumePendingPurge(userId: string, transport: DataTransport, purgePending: boolean): Promise<void> {
  if (!purgePending) return;
  const keyring = getKeyring(userId); // only after a successful unlock with the current material
  await ok(() => transport.keysPurge(keyring.rootVersion));
}
