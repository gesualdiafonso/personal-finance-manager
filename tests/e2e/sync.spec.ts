import type { Page } from "@playwright/test";
import { expect, FAKE_SUPABASE, test, unlockIfAsked } from "./fixtures";
import { indexedDbState } from "./storage-inspect";

/**
 * Step 17 — synchronization on the production build (data in the FAKE Supabase server of the
 * tests). Offline work is queued (encrypted), survives a reload, is sent when the connection
 * comes back, and another device sees it. Every value is fictitious.
 */
async function createAccount(page: Page, name: string, balance: string) {
  await expect(page.getByTestId("auth-checking").filter({ visible: true })).toHaveCount(0);
  await expect(page.getByTestId("accounts-loading")).toHaveCount(0);
  const first = page.getByRole("button", { name: "Crear la primera cuenta" });
  if (await first.isVisible()) await first.click();
  else await page.getByRole("button", { name: "Nueva cuenta" }).click();
  const form = page.getByRole("form", { name: "Nueva cuenta" });
  await form.getByLabel("Nombre").fill(name);
  await form.getByLabel("Saldo inicial").fill(balance);
  await form.getByRole("button", { name: "Crear cuenta" }).click();
  await expect(form).toBeHidden();
}
const AUTH_STATE = "tests/e2e/.auth/state.json"; // written by auth.setup.ts
const syncState = (page: Page) => page.getByTestId("sync-status").filter({ visible: true }).first();
const visibleText = (page: Page, text: string) => page.getByText(text).filter({ visible: true }).first();

test("offline: changes are queued (encrypted), survive a reload, sync when back, and reach another device", async ({ page, context, browser }) => {
  await page.goto("/cuentas");
  // The service worker controls the page from the next load on (pages opened before work offline).
  await page.evaluate(async () => void (await navigator.serviceWorker.ready));
  await page.reload();
  await createAccount(page, "EJEMPLO-FICTICIO En línea", "1.000");
  await expect(syncState(page)).toHaveAttribute("data-state", "synced");

  // Connection lost: the app keeps working; the change waits in the queue.
  await context.setOffline(true);
  await createAccount(page, "EJEMPLO-FICTICIO Sin conexión", "2.000");
  await expect(visibleText(page, "EJEMPLO-FICTICIO Sin conexión")).toBeVisible();
  await expect(syncState(page)).toHaveAttribute("data-state", "offline");
  const idb = await indexedDbState(page);
  expect(idb.raw).not.toContain("EJEMPLO-FICTICIO"); // queued and cached, but encrypted

  // Reload while offline: the app opens from the encrypted copy, with the pending change.
  await page.reload();
  await expect(visibleText(page, "EJEMPLO-FICTICIO En línea")).toBeVisible();
  await expect(visibleText(page, "EJEMPLO-FICTICIO Sin conexión")).toBeVisible();
  await expect(syncState(page)).toHaveAttribute("data-state", "offline");

  // Back online: sent automatically.
  await context.setOffline(false);
  await expect(syncState(page)).toHaveAttribute("data-state", "synced", { timeout: 15_000 });

  // Another device of the same user (its own session) sees both accounts.
  const other = await browser.newContext({ storageState: AUTH_STATE });
  const phone = await other.newPage();
  await phone.goto("/cuentas");
  await unlockIfAsked(phone); // Step 18: a new device asks for the encryption passphrase
  await expect(visibleText(phone, "EJEMPLO-FICTICIO En línea")).toBeVisible();
  await expect(visibleText(phone, "EJEMPLO-FICTICIO Sin conexión")).toBeVisible();

  // A change made on the other device reaches the first one when it comes back to the foreground.
  await createAccount(phone, "EJEMPLO-FICTICIO Desde otro dispositivo", "3.000");
  await expect(syncState(phone)).toHaveAttribute("data-state", "synced");
  await page.getByRole("button", { name: "Sincronizar ahora" }).filter({ visible: true }).first().click().catch(async () => {
    await page.getByTestId("sync-status").filter({ visible: true }).first().click();
  });
  await expect(visibleText(page, "EJEMPLO-FICTICIO Desde otro dispositivo")).toBeVisible({ timeout: 15_000 });
  await other.close();

  // Step 18: the "database" holds only envelopes for the names; no key, passphrase or name in clear.
  const raw = JSON.stringify(await (await page.request.get(`${FAKE_SUPABASE}/__test/raw`)).json());
  expect(raw).not.toContain("EJEMPLO-FICTICIO");
  expect(raw).not.toContain("EJEMPLO frase de cifrado");
  expect(raw).toMatch(/"name":"enc:v1:A256GCM:k1:/);
});
