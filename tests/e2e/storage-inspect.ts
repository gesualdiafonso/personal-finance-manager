import type { Page } from "@playwright/test";

/**
 * Step 17: everything the app stored in this browser's IndexedDB, as text (strings and the bytes
 * of every binary value), to assert that nothing financial or secret is stored in clear.
 */
export async function indexedDbState(page: Page): Promise<{ names: string[]; raw: string }> {
  return page.evaluate(async () => {
    const dec = new TextDecoder("utf-8", { fatal: false });
    const parts: string[] = [];
    const walk = (v: unknown): void => {
      if (v == null) return;
      if (typeof v === "string") parts.push(v);
      else if (typeof v === "number" || typeof v === "boolean") parts.push(String(v));
      else if (v instanceof ArrayBuffer) parts.push(dec.decode(new Uint8Array(v)));
      else if (ArrayBuffer.isView(v)) parts.push(dec.decode(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)));
      else if (v instanceof CryptoKey) parts.push(`[CryptoKey extractable=${v.extractable}]`);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (typeof v === "object")
        for (const [k, x] of Object.entries(v)) {
          parts.push(k);
          walk(x);
        }
    };
    const names = (await indexedDB.databases()).map((d) => d.name ?? "").sort();
    for (const name of names) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open(name);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      for (const store of [...db.objectStoreNames]) {
        walk(await new Promise<unknown[]>((resolve, reject) => {
          const r = db.transaction(store).objectStore(store).getAll();
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        }));
      }
      db.close();
    }
    return { names, raw: parts.join("\n") };
  });
}
