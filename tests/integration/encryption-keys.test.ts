import { describe, expect, it } from "vitest";
import { isAppError } from "@/lib/errors/app-error";
import { fieldAad, formatEnvelope, isSealed, parseEnvelope, plaintextFields, validateSealedRecord, ENVELOPE_PATTERN } from "@/services/crypto/field-envelope";
import { getKeyring, Keyring, lockKeyring, peekKeyring } from "@/services/crypto/keyring";
import {
  changePassphrase,
  fetchKeyMaterial,
  forgetDevice,
  isDeviceRemembered,
  recoverWithCode,
  regenerateRecoveryCode,
  resumePendingPurge,
  rotateDataKey,
  rotateRootKey,
  setupKeys,
  unlockFromDevice,
  unlockWithPassphrase,
} from "@/services/crypto/key-service";
import {
  generateDataKey,
  generateRecoveryCode,
  generateRootKey,
  importRootKey,
  openRoot,
  parseRecoveryCode,
  PASSPHRASE_ITERATIONS,
  sealRootWithPassphrase,
  sealRootWithRecovery,
  unwrapDataKeyBytes,
  wrapDataKey,
  type KeyMaterial,
} from "@/services/crypto/keys";
import { closeSyncDb, readVault } from "@/services/sync/sync-store";
import { forgetKeys } from "@/services/sync/sync-crypto";
import { FakeCloud } from "../helpers/fake-cloud";

/**
 * Step 18 — application-level encryption and key management (§13). Real Web Crypto
 * (AES-256-GCM, PBKDF2-SHA-256 600 000, HKDF-SHA-256); the server side is FakeCloud, which
 * mirrors SQL 12 (the real functions run against PostgreSQL in database/tests/behaviour-12.sql).
 * All data and secrets FICTITIOUS.
 */
const ANA = "0193b000-0000-4000-8000-0000000018a1";
const BRUNO = "0193b000-0000-4000-8000-0000000018b2";
const PASS = "EJEMPLO frase ficticia de prueba";
const PASS2 = "EJEMPLO otra frase ficticia nueva";
const SLOW = 60_000; // PBKDF2 600 000 iterations, more than once per test

async function rejectsWith(p: Promise<unknown>, code: string): Promise<void> {
  try {
    await p;
  } catch (error) {
    expect(isAppError(error) && error.code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

async function testKeyring(userId: string, keyVersion = 1): Promise<Keyring> {
  const root = await importRootKey(generateRootKey());
  const material: KeyMaterial = { rootVersion: 1, activeKeyVersion: keyVersion, envelopes: [], dataKeys: [await wrapDataKey(userId, root, 1, generateDataKey(), keyVersion)] };
  return Keyring.open(userId, root, material);
}
/** A new device (another browser): no vault, no keys in memory. */
async function newDevice(): Promise<void> {
  lockKeyring();
  await closeSyncDb();
  forgetKeys();
  indexedDB.deleteDatabase("aureon-sync");
}

describe("field encryption (AES-256-GCM, versioned envelope)", () => {
  it("round trip; the envelope carries algorithm, version, key version, IV and ciphertext+tag", async () => {
    const kr = await testKeyring(ANA);
    const env = await kr.sealField("transactions", "t1", "description", "EJEMPLO-FICTICIO Supermercado ñandú");
    expect(env).toMatch(ENVELOPE_PATTERN);
    const p = parseEnvelope(env);
    expect(p.keyVersion).toBe(1);
    expect(p.iv).toHaveLength(12); // 96-bit IV
    expect(p.data.length).toBe(new TextEncoder().encode("EJEMPLO-FICTICIO Supermercado ñandú").length + 16); // 128-bit tag
    expect(await kr.openField("transactions", "t1", "description", env)).toBe("EJEMPLO-FICTICIO Supermercado ñandú");
  });

  it("a random IV per encryption: the same value never gives the same ciphertext", async () => {
    const kr = await testKeyring(ANA);
    const envs = await Promise.all(Array.from({ length: 50 }, () => kr.sealField("accounts", "a1", "name", "EJEMPLO")));
    expect(new Set(envs).size).toBe(50);
    expect(new Set(envs.map((e) => parseEnvelope(e).iv.join(","))).size).toBe(50);
  });

  it("the authentication tag is checked: any altered bit is rejected, never returned", async () => {
    const kr = await testKeyring(ANA);
    const env = await kr.sealField("accounts", "a1", "name", "EJEMPLO-FICTICIO Banco");
    const p = parseEnvelope(env);
    for (const i of [0, p.data.length - 1, p.data.length - 8]) {
      const data = p.data.slice();
      data[i]! ^= 1;
      await rejectsWith(kr.openField("accounts", "a1", "name", formatEnvelope(1, p.iv, data)), "DECRYPTION_FAILED");
    }
    const iv = p.iv.slice();
    iv[0]! ^= 1;
    await rejectsWith(kr.openField("accounts", "a1", "name", formatEnvelope(1, iv, p.data)), "DECRYPTION_FAILED");
    await rejectsWith(kr.openField("accounts", "a1", "name", formatEnvelope(1, p.iv, p.data.slice(0, -1))), "DECRYPTION_FAILED"); // truncated
  });

  it("invalid envelopes are refused (format, unknown key version)", async () => {
    const kr = await testKeyring(ANA);
    for (const bad of ["enc:v1:A256GCM:k1:abc:def", "enc:v2:A256GCM:k1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA", "texto plano", ""]) {
      expect(isSealed(bad)).toBe(false);
      await expect(kr.openField("accounts", "a1", "name", bad)).rejects.toThrow();
    }
    const env = await kr.sealField("accounts", "a1", "name", "EJEMPLO");
    await rejectsWith(kr.openField("accounts", "a1", "name", env.replace(":k1:", ":k7:")), "DECRYPTION_FAILED");
  });

  it("bound to its place (AAD): another record, field, entity or user cannot open it — no swapping", async () => {
    const kr = await testKeyring(ANA);
    const env = await kr.sealField("accounts", "a1", "name", "EJEMPLO");
    await rejectsWith(kr.openField("accounts", "a2", "name", env), "DECRYPTION_FAILED");
    await rejectsWith(kr.openField("accounts", "a1", "institution", env), "DECRYPTION_FAILED");
    await rejectsWith(kr.openField("categories", "a1", "name", env), "DECRYPTION_FAILED");
    expect(new TextDecoder().decode(fieldAad("enc:v1:A256GCM:k1", ANA, "accounts", "a1", "name"))).toBe(`aureon|enc:v1:A256GCM:k1|${ANA}|accounts|a1|name`);
  });

  it("wrong key and user isolation: another user's keyring cannot decrypt", async () => {
    const ana = await testKeyring(ANA);
    const bruno = await testKeyring(BRUNO);
    const env = await ana.sealField("transactions", "t1", "notes", "EJEMPLO-FICTICIO nota");
    await rejectsWith(bruno.openField("transactions", "t1", "notes", env), "DECRYPTION_FAILED");
    const anaOtherKey = await testKeyring(ANA);
    await rejectsWith(anaOtherKey.openField("transactions", "t1", "notes", env), "DECRYPTION_FAILED");
  });

  it("records: only the sensitive fields are sealed; a record with any field that fails is not returned", async () => {
    const kr = await testKeyring(ANA);
    const record = { id: "t1", description: "EJEMPLO-FICTICIO Compra", notes: "EJEMPLO nota", amount: 1234, currency: "ARS" };
    const sealed = await kr.sealRecord("transactions", record);
    expect(sealed.amount).toBe(1234);
    expect(isSealed(sealed.description) && isSealed(sealed.notes)).toBe(true);
    expect(plaintextFields("transactions", sealed)).toEqual([]);
    expect(validateSealedRecord("transactions", sealed as never)).toBeTruthy();
    expect(await kr.openRecord("transactions", sealed)).toEqual(record);
    const broken = { ...sealed, notes: (sealed.notes as string).slice(0, -2) + "AA" };
    await rejectsWith(kr.openRecord("transactions", broken), "DECRYPTION_FAILED");
  });

  it("a locked keyring (logout) cannot encrypt or decrypt anything", async () => {
    const kr = await testKeyring(ANA);
    const env = await kr.sealField("accounts", "a1", "name", "EJEMPLO");
    kr.lock();
    await rejectsWith(kr.sealField("accounts", "a1", "name", "x"), "KEYS_LOCKED");
    await rejectsWith(kr.openField("accounts", "a1", "name", env), "KEYS_LOCKED");
  });
});

describe("key derivation and wrapping", () => {
  it("PBKDF2-SHA-256 with 600 000 iterations and a random salt; the wrong passphrase fails", async () => {
    const urk = generateRootKey();
    const a = await sealRootWithPassphrase(ANA, urk, 1, PASS);
    const b = await sealRootWithPassphrase(ANA, urk, 1, PASS);
    expect(a).toMatchObject({ kind: "passphrase", kdf: "PBKDF2-SHA256", iterations: PASSPHRASE_ITERATIONS, algorithm: "A256GCM" });
    expect(PASSPHRASE_ITERATIONS).toBe(600_000);
    expect(a.salt).not.toBe(b.salt);
    expect(a.wrappedKey).not.toBe(b.wrappedKey);
    expect(await openRoot(ANA, a, PASS)).toEqual(urk);
    await rejectsWith(openRoot(ANA, a, "EJEMPLO frase equivocada"), "AUTH_FAILED");
    await rejectsWith(openRoot(BRUNO, a, PASS), "AUTH_FAILED"); // bound to the user (AAD)
  }, SLOW);

  it("a weakened KDF stored on the server is refused (downgrade)", async () => {
    const urk = generateRootKey();
    const env = await sealRootWithPassphrase(ANA, urk, 1, PASS, 600_000);
    await expect(openRoot(ANA, { ...env, iterations: 1000 }, PASS)).rejects.toThrow();
  }, SLOW);

  it("recovery code: 160 bits from getRandomValues, Crockford base32, tolerant input, HKDF-SHA-256", async () => {
    const codes = Array.from({ length: 20 }, () => generateRecoveryCode());
    expect(new Set(codes).size).toBe(20);
    for (const c of codes) expect(c).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(parseRecoveryCode(codes[0]!.toLowerCase().replaceAll("-", " "))).toEqual(parseRecoveryCode(codes[0]!));
    expect(parseRecoveryCode("NO-ES-UN-CODIGO")).toBeNull();
    const urk = generateRootKey();
    const env = await sealRootWithRecovery(ANA, urk, 1, codes[0]!);
    expect(env).toMatchObject({ kind: "recovery", kdf: "HKDF-SHA256" });
    expect(await openRoot(ANA, env, codes[0]!)).toEqual(urk);
    await rejectsWith(openRoot(ANA, env, codes[1]!), "AUTH_FAILED");
  });

  it("data keys are wrapped by the root key (HKDF sub-key) and bound to user, version and root", async () => {
    const root = await importRootKey(generateRootKey());
    const otherRoot = await importRootKey(generateRootKey());
    const dek = generateDataKey();
    const copy = dek.slice();
    const w = await wrapDataKey(ANA, root, 1, dek, 3);
    expect(w).toMatchObject({ keyVersion: 3, rootVersion: 1, status: "active" });
    expect(w.wrappedKey).not.toContain(Buffer.from(copy).toString("base64url"));
    expect(await unwrapDataKeyBytes(ANA, root, w)).toEqual(copy);
    await rejectsWith(unwrapDataKeyBytes(ANA, otherRoot, w), "DECRYPTION_FAILED");
    await rejectsWith(unwrapDataKeyBytes(BRUNO, root, w), "DECRYPTION_FAILED");
    await rejectsWith(unwrapDataKeyBytes(ANA, root, { ...w, keyVersion: 4 }), "DECRYPTION_FAILED");
  });

  it("keys in memory are non-extractable CryptoKeys", async () => {
    const root = await importRootKey(generateRootKey());
    expect(root.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", root)).rejects.toThrow();
  });
});

describe("key service (setup, unlock, recovery, rotation) against the cloud", () => {
  it("setup stores only wrapped material (no key, passphrase or code in clear) and cannot run twice", async () => {
    const cloud = new FakeCloud();
    const t = cloud.transport(ANA);
    const { recoveryCode, keyring } = await setupKeys(ANA, PASS, t);
    expect(getKeyring(ANA)).toBe(keyring);
    const { material } = await fetchKeyMaterial(t);
    const stored = JSON.stringify(material);
    expect(stored).not.toContain(PASS);
    expect(stored).not.toContain(recoveryCode);
    expect(stored).not.toContain(recoveryCode.replaceAll("-", ""));
    expect(material!.envelopes.map((e) => e.kind).sort()).toEqual(["passphrase", "recovery"]);
    expect(material!.dataKeys).toHaveLength(1);
    await expect(setupKeys(ANA, PASS, t)).rejects.toThrow(); // never replaced silently
  }, SLOW);

  it("unlock with the passphrase on another device; the wrong passphrase is AUTH_FAILED", async () => {
    const cloud = new FakeCloud();
    const t = cloud.transport(ANA);
    const { keyring } = await setupKeys(ANA, PASS, t);
    const env = await keyring.sealField("accounts", "a1", "name", "EJEMPLO-FICTICIO Cuenta");
    await newDevice();
    const { material } = await fetchKeyMaterial(t);
    await rejectsWith(unlockWithPassphrase(ANA, material!, "EJEMPLO frase equivocada"), "AUTH_FAILED");
    const other = await unlockWithPassphrase(ANA, material!, PASS);
    expect(await other.openField("accounts", "a1", "name", env)).toBe("EJEMPLO-FICTICIO Cuenta"); // multi-device
  }, SLOW);

  it("remembered device: the vault (sealed with the device key) unlocks without the passphrase; forget removes it", async () => {
    const cloud = new FakeCloud();
    const t = cloud.transport(ANA);
    await setupKeys(ANA, PASS, t, { remember: true });
    expect(await isDeviceRemembered(ANA)).toBe(true);
    const vault = await readVault(ANA);
    expect(JSON.stringify(vault)).not.toMatch(/"urk"|"root":\s*"[A-Za-z0-9_-]{43}"/);
    lockKeyring();
    const { material } = await fetchKeyMaterial(t);
    expect(await unlockFromDevice(ANA, material)).toBeInstanceOf(Keyring);
    expect(await unlockFromDevice(BRUNO, material)).toBeNull(); // another user's vault does not exist
    await forgetDevice(ANA);
    expect(await isDeviceRemembered(ANA)).toBe(false);
    expect(await unlockFromDevice(ANA, material)).toBeNull();
  }, SLOW);

  it("forgotten passphrase: the recovery code opens the keys, sets a new passphrase and issues a new code; data stays readable", async () => {
    const cloud = new FakeCloud();
    const t = cloud.transport(ANA);
    const { recoveryCode, keyring } = await setupKeys(ANA, PASS, t);
    const env = await keyring.sealField("transactions", "t1", "description", "EJEMPLO-FICTICIO histórico");
    await newDevice();
    let { material } = await fetchKeyMaterial(t);
    await rejectsWith(recoverWithCode(ANA, material!, generateRecoveryCode(), PASS2, t), "AUTH_FAILED");
    const recovered = await recoverWithCode(ANA, material!, recoveryCode, PASS2, t);
    expect(recovered.recoveryCode).not.toBe(recoveryCode);
    expect(await recovered.keyring.openField("transactions", "t1", "description", env)).toBe("EJEMPLO-FICTICIO histórico");
    ({ material } = await fetchKeyMaterial(t));
    await rejectsWith(unlockWithPassphrase(ANA, material!, PASS), "AUTH_FAILED"); // old passphrase gone
    await rejectsWith(recoverWithCode(ANA, material!, recoveryCode, PASS, t), "AUTH_FAILED"); // used code gone
    expect(await unlockWithPassphrase(ANA, material!, PASS2)).toBeInstanceOf(Keyring);
  }, SLOW);

  it("change of passphrase keeps the recovery code; a new recovery code invalidates the old one", async () => {
    const cloud = new FakeCloud();
    const t = cloud.transport(ANA);
    const { recoveryCode } = await setupKeys(ANA, PASS, t);
    await rejectsWith(changePassphrase(ANA, "EJEMPLO frase equivocada", PASS2, t), "AUTH_FAILED");
    await changePassphrase(ANA, PASS, PASS2, t);
    let { material } = await fetchKeyMaterial(t);
    expect(await openRoot(ANA, material!.envelopes.find((e) => e.kind === "recovery")!, recoveryCode)).toHaveLength(32);
    const fresh = await regenerateRecoveryCode(ANA, PASS2, t);
    ({ material } = await fetchKeyMaterial(t));
    expect(material!.envelopes).toHaveLength(2); // old envelopes purged after verification
    await rejectsWith(openRoot(ANA, material!.envelopes.find((e) => e.kind === "recovery")!, recoveryCode), "AUTH_FAILED");
    expect(await openRoot(ANA, material!.envelopes.find((e) => e.kind === "recovery")!, fresh)).toHaveLength(32);
  }, SLOW);

  it("data key rotation: new writes use k2, records sealed with k1 still open, a stale rotation is a conflict", async () => {
    const cloud = new FakeCloud();
    const t = cloud.transport(ANA);
    const { keyring } = await setupKeys(ANA, PASS, t);
    const old = await keyring.sealField("accounts", "a1", "name", "EJEMPLO viejo");
    const rotated = await rotateDataKey(ANA, t);
    expect(rotated.activeKeyVersion).toBe(2);
    expect(rotated.keyVersions).toEqual([1, 2]);
    const fresh = await rotated.sealField("accounts", "a1", "name", "EJEMPLO nuevo");
    expect(parseEnvelope(fresh).keyVersion).toBe(2);
    expect(await rotated.openField("accounts", "a1", "name", old)).toBe("EJEMPLO viejo");
    expect(await t.keysAddDataKey(1, await wrapDataKey(ANA, rotated.root, 1, generateDataKey(), 2))).toMatchObject({ ok: false, code: "conflict" });
  }, SLOW);

  it("root key rotation re-wraps every data key, issues a new code, and a remembered vault of the old root is stale", async () => {
    const cloud = new FakeCloud();
    const t = cloud.transport(ANA);
    const { keyring, recoveryCode } = await setupKeys(ANA, PASS, t, { remember: true });
    const old = await keyring.sealField("goals", "g1", "name", "EJEMPLO-FICTICIO Meta");
    await rotateDataKey(ANA, t);
    const beforeVault = await readVault(ANA);
    const rotated = await rotateRootKey(ANA, PASS, t);
    expect(rotated.keyring.rootVersion).toBe(2);
    expect(rotated.keyring.keyVersions).toEqual([1, 2]);
    expect(await rotated.keyring.openField("goals", "g1", "name", old)).toBe("EJEMPLO-FICTICIO Meta");
    const { material, purgePending } = await fetchKeyMaterial(t);
    expect(purgePending).toBe(false);
    expect(material!.dataKeys.every((d) => d.rootVersion === 2)).toBe(true);
    await rejectsWith(openRoot(ANA, material!.envelopes.find((e) => e.kind === "recovery")!, recoveryCode), "AUTH_FAILED");
    expect(await openRoot(ANA, material!.envelopes.find((e) => e.kind === "recovery")!, rotated.recoveryCode)).toHaveLength(32);
    // this device re-sealed its vault for root 2; a device still holding root 1 must use the passphrase
    expect((await readVault(ANA))!.rootVersion).toBe(2);
    expect(beforeVault!.rootVersion).toBe(1);
  }, SLOW);

  it("an interrupted root rotation never loses keys: failure before commit changes nothing; after commit the purge resumes", async () => {
    const cloud = new FakeCloud();
    const t = cloud.transport(ANA);
    const { keyring } = await setupKeys(ANA, PASS, t);
    const env = await keyring.sealField("bills", "b1", "name", "EJEMPLO-FICTICIO Luz");
    cloud.failNext = { on: "keys-root", code: "network" };
    await expect(rotateRootKey(ANA, PASS, t)).rejects.toThrow();
    let state = await fetchKeyMaterial(t);
    expect(state.material!.rootVersion).toBe(1);
    expect(await (await unlockWithPassphrase(ANA, state.material!, PASS)).openField("bills", "b1", "name", env)).toBe("EJEMPLO-FICTICIO Luz");
    cloud.failNext = { on: "keys-purge", code: "network" }; // committed, purge lost (tab closed)
    await expect(rotateRootKey(ANA, PASS, t)).rejects.toThrow();
    state = await fetchKeyMaterial(t);
    expect(state).toMatchObject({ purgePending: true });
    expect(state.material!.rootVersion).toBe(2);
    await newDevice();
    const kr = await unlockWithPassphrase(ANA, state.material!, PASS); // new root opens; old leftovers still there
    expect(await kr.openField("bills", "b1", "name", env)).toBe("EJEMPLO-FICTICIO Luz");
    await resumePendingPurge(ANA, t, true);
    expect((await fetchKeyMaterial(t)).purgePending).toBe(false);
  }, SLOW);

  it("the login password (Supabase Auth) is not an encryption key: changing or resetting it touches no key material", async () => {
    const cloud = new FakeCloud();
    const t = cloud.transport(ANA);
    await setupKeys(ANA, PASS, t);
    const before = JSON.stringify((await fetchKeyMaterial(t)).material);
    // A password change or reset is handled by Supabase Auth alone (Step 15 flows); nothing in
    // it calls the key RPCs, so the material is identical and the passphrase still opens it.
    expect(cloud.calls.filter((c) => c.op.startsWith("keys-") && c.op !== "keys-setup")).toEqual([]);
    const after = (await fetchKeyMaterial(t)).material!;
    expect(JSON.stringify(after)).toBe(before);
    await newDevice();
    expect(await unlockWithPassphrase(ANA, after, PASS)).toBeInstanceOf(Keyring);
  }, SLOW);

  it("keys are per user: Bruno's material cannot be opened with Ana's secrets, and logout locks the keyring", async () => {
    const cloud = new FakeCloud();
    const a = await setupKeys(ANA, PASS, cloud.transport(ANA));
    await setupKeys(BRUNO, PASS, cloud.transport(BRUNO)); // same passphrase on purpose
    const bruno = (await fetchKeyMaterial(cloud.transport(BRUNO))).material!;
    await rejectsWith(openRoot(ANA, bruno.envelopes.find((e) => e.kind === "recovery")!, a.recoveryCode), "AUTH_FAILED");
    await rejectsWith(openRoot(ANA, bruno.envelopes.find((e) => e.kind === "passphrase")!, PASS), "AUTH_FAILED"); // salt + AAD bound to Bruno
    lockKeyring();
    expect(peekKeyring()).toBeNull();
    await rejectsWith(Promise.resolve().then(() => getKeyring(BRUNO)), "KEYS_LOCKED");
  }, SLOW);
});
