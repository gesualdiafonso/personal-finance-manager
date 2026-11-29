import { Keyring, setKeyring } from "@/services/crypto/keyring";
import { rememberDevice } from "@/services/crypto/key-service";
import { generateDataKey, generateRecoveryCode, generateRootKey, importRootKey, sealRootWithRecovery, wrapDataKey, type KeyMaterial } from "@/services/crypto/keys";
import type { FakeCloud } from "./fake-cloud";

/**
 * Tests: an account whose encryption is already set up, without the 600 000-iteration PBKDF2 of
 * a real passphrase (only a recovery envelope, HKDF — fast). The keys are REAL (Web Crypto,
 * AES-256-GCM); only the setup ceremony is skipped. The tests of the ceremony itself are in
 * tests/integration/encryption-keys.test.ts.
 */
interface Provisioned {
  urk: Uint8Array<ArrayBuffer>;
  material: KeyMaterial;
  recoveryCode: string;
}
const provisioned = new Map<string, Provisioned>();

export async function provisionTestKeys(cloud: FakeCloud, userId: string, options: { remember?: boolean; unlock?: boolean } = {}): Promise<Keyring> {
  let p = provisioned.get(`${userId}`);
  if (!p) {
    const urk = generateRootKey();
    const root = await importRootKey(urk);
    const recoveryCode = generateRecoveryCode();
    const material: KeyMaterial = {
      rootVersion: 1,
      activeKeyVersion: 1,
      envelopes: [await sealRootWithRecovery(userId, urk, 1, recoveryCode)],
      dataKeys: [await wrapDataKey(userId, root, 1, generateDataKey(), 1)],
    };
    p = { urk, material, recoveryCode };
    provisioned.set(userId, p);
  }
  cloud.storeKeyMaterial(userId, p.material);
  cloud.useKeyring(userId, await Keyring.open(userId, await importRootKey(p.urk), p.material));
  const keyring = await Keyring.open(userId, await importRootKey(p.urk), p.material);
  if (options.unlock !== false) setKeyring(keyring);
  if (options.remember) await rememberDevice(userId, p.urk, p.material);
  return keyring;
}

/** After a simulated reload (memory gone): unlock again, as the device vault would. */
export async function unlockTestKeys(userId: string): Promise<Keyring> {
  const p = provisioned.get(userId);
  if (!p) throw new Error(`no test keys for ${userId}`);
  const keyring = await Keyring.open(userId, await importRootKey(p.urk), p.material);
  setKeyring(keyring);
  return keyring;
}

export function testRecoveryCode(userId: string): string {
  return provisioned.get(userId)!.recoveryCode;
}
