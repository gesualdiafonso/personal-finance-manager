import { test as base } from "@playwright/test";

/**
 * Step 16: the app's data live in Supabase — here the FAKE server of the tests
 * (tests/helpers/fake-supabase-server.mjs, fictitious data only). Before every test the E2E
 * user's account is emptied, so each test starts from a clean account exactly as it used to
 * start from an empty IndexedDB. The user and the session (storageState) are kept.
 */
export const FAKE_SUPABASE = "http://127.0.0.1:54329";

export const test = base.extend<{ cleanAccount: void }>({
  cleanAccount: [
    async ({ request }, use) => {
      const r = await request.post(`${FAKE_SUPABASE}/__test/reset-data`);
      if (!r.ok()) throw new Error(`reset-data failed: ${r.status()}`);
      await use();
    },
    { auto: true },
  ],
});
export { expect } from "@playwright/test";
