import { SYNC_DB_NAME } from "@/services/sync/sync-store";

/**
 * Reads EVERYTHING the app stored in IndexedDB, as raw as possible (strings, and the bytes of
 * every ArrayBuffer/typed array decoded as text), so a test can assert that no financial value
 * or secret is stored in clear.
 */
export async function rawIndexedDbText(): Promise<string> {
  const parts: string[] = [];
  const dec = new TextDecoder("utf-8", { fatal: false });
  const walk = (v: unknown): void => {
    if (v == null) return;
    if (typeof v === "string") parts.push(v);
    else if (typeof v === "number" || typeof v === "boolean") parts.push(String(v));
    else if (v instanceof ArrayBuffer) parts.push(dec.decode(new Uint8Array(v)));
    else if (ArrayBuffer.isView(v)) parts.push(dec.decode(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && !(typeof CryptoKey !== "undefined" && v instanceof CryptoKey)) for (const [k, x] of Object.entries(v)) {
      parts.push(k);
      walk(x);
    }
  };
  for (const info of await indexedDB.databases()) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(info.name!);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    for (const store of [...db.objectStoreNames]) {
      const values = await new Promise<unknown[]>((resolve, reject) => {
        const r = db.transaction(store).objectStore(store).getAll();
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      walk(values);
    }
    db.close();
  }
  return parts.join("\n");
}

export async function databaseNames(): Promise<string[]> {
  return (await indexedDB.databases()).map((d) => d.name ?? "").sort();
}

export { SYNC_DB_NAME };
