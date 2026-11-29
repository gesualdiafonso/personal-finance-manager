import { expect, test as base, type Page } from "@playwright/test";

/**
 * Step 16: the app's data live in Supabase — here the FAKE server of the tests
 * (tests/helpers/fake-supabase-server.mjs, fictitious data only). Before every test the E2E
 * user's account is emptied, so each test starts from a clean account exactly as it used to
 * start from an empty IndexedDB. The user and the session (storageState) are kept.
 */
export const FAKE_SUPABASE = "http://127.0.0.1:54329";
/** Step 18: the fictitious ENCRYPTION passphrase of the E2E user (separate from the login password). */
export const E2E_PASSPHRASE = "EJEMPLO frase de cifrado e2e";

/**
 * Step 18: the saved state has the session cookies but not this browser's key vault (IndexedDB
 * is not part of storageState), so every test context is a NEW device. This unlocks it once
 * with the fictitious passphrase ("remember" on), like a user would, before the test starts.
 */
export async function unlockIfAsked(page: Page): Promise<void> {
  const unlock = page.getByRole("form", { name: "Desbloqueá tus datos" });
  const inside = page.getByRole("navigation").first();
  await expect(unlock.or(inside).first()).toBeVisible({ timeout: 30_000 });
  if (await unlock.isVisible()) {
    await unlock.getByLabel("Frase de cifrado", { exact: true }).fill(E2E_PASSPHRASE);
    await unlock.getByRole("button", { name: "Desbloquear" }).click();
    await expect(unlock).toHaveCount(0, { timeout: 30_000 });
  }
  // Signed in and the data loaded (the encrypted offline copy is written right after)
  await expect(inside).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("auth-checking").filter({ visible: true })).toHaveCount(0);
  await expect(page.getByTestId("sync-status").filter({ visible: true }).first()).toHaveAttribute("data-state", "synced", { timeout: 30_000 });
}

/** First login of a new account: the encryption setup screen → one-time recovery code → app. */
export async function setupEncryption(page: Page, passphrase = E2E_PASSPHRASE): Promise<string> {
  const keys = page.getByRole("form", { name: "Protegé tus datos con una frase de cifrado" });
  await expect(keys).toBeVisible({ timeout: 30_000 });
  await keys.getByLabel("Frase de cifrado", { exact: true }).fill(passphrase);
  await keys.getByLabel("Repetir la frase").fill(passphrase);
  await keys.getByRole("button", { name: "Crear claves y continuar" }).click();
  const code = (await page.getByTestId("recovery-code").textContent({ timeout: 30_000 }))!;
  expect(code).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
  await page.getByLabel(/último grupo/).fill(code.split("-").at(-1)!);
  await page.getByRole("button", { name: "Lo guardé, continuar" }).click();
  await expect(page.getByTestId("recovery-code")).toHaveCount(0, { timeout: 30_000 });
  return code;
}

export const test = base.extend<{ cleanAccount: void }>({
  cleanAccount: [
    async ({ request }, use) => {
      const r = await request.post(`${FAKE_SUPABASE}/__test/reset-data`);
      if (!r.ok()) throw new Error(`reset-data failed: ${r.status()}`);
      await use();
    },
    { auto: true },
  ],
  page: async ({ page, context }, provide) => {
    if ((await context.cookies()).length > 0) {
      await page.goto("/");
      await unlockIfAsked(page);
    }
    await provide(page);
  },
});
export { expect };
