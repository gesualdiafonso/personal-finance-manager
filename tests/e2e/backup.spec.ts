import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect, FAKE_SUPABASE, test, unlockIfAsked } from "./fixtures";

/**
 * Step 19 — backup & recovery in the browser: download the encrypted JSON backup and a CSV,
 * lose the data on the server, and restore it from the file (preview → confirm → verified).
 * Fictitious data only.
 */
async function createAccount(page: Page, name: string) {
  await page.goto("/cuentas");
  await expect(page.getByTestId("auth-checking")).toHaveCount(0);
  await expect(page.getByTestId("accounts-loading")).toHaveCount(0);
  const first = page.getByRole("button", { name: "Crear la primera cuenta" });
  if (await first.isVisible()) await first.click();
  else await page.getByRole("button", { name: "Nueva cuenta" }).click();
  const form = page.getByRole("form", { name: "Nueva cuenta" });
  await form.getByLabel("Nombre").fill(name);
  await form.getByLabel("Saldo inicial").fill("1.234,50");
  await form.getByRole("button", { name: "Crear cuenta" }).click();
  await expect(form).toBeHidden();
}
async function settled(page: Page) {
  await expect(page.getByTestId("sync-status").filter({ visible: true }).first()).toHaveAttribute("data-state", "synced", { timeout: 30_000 });
}

test("backup, CSV export and restore after losing the data", async ({ page, request }) => {
  await createAccount(page, "EJEMPLO-FICTICIO Respaldo");
  await settled(page);
  await page.goto("/configuracion#respaldo");
  const panel = page.getByTestId("backup-panel");
  await expect(panel).toBeVisible();

  // 1. JSON backup: encrypted texts, no secrets
  const [download] = await Promise.all([page.waitForEvent("download"), panel.getByRole("button", { name: "Descargar respaldo" }).click()]);
  expect(download.suggestedFilename()).toMatch(/^aureon-respaldo-\d{4}-\d{2}-\d{2}\.json$/);
  const backupPath = await download.path();
  const text = await readFile(backupPath, "utf8");
  expect(text).toContain('"format": "aureon.backup"');
  expect(text).not.toContain("EJEMPLO-FICTICIO Respaldo");
  expect(text).toMatch(/enc:v1:A256GCM:k1:/);
  expect(text).not.toMatch(/wrapped_key|wrappedKey|access_token|password/i);

  // 2. CSV: plaintext, BOM, ";" and decimal comma
  const [csv] = await Promise.all([page.waitForEvent("download"), panel.getByTestId("csv-exports").getByRole("button", { name: "Cuentas", exact: true }).click()]);
  const csvText = await readFile(await csv.path(), "utf8");
  expect(csvText.charCodeAt(0)).toBe(0xfeff);
  expect(csvText.split("\r\n")[0]).toBe("\uFEFFid;nombre;institucion;tipo;moneda;saldo_inicial;fecha_apertura;estado");
  expect(csvText).toContain("EJEMPLO-FICTICIO Respaldo;");
  expect(csvText).toContain(";ARS;1234,50;");

  // 3. The data are lost on the server (simulated); the app reloads empty
  const reset = await request.post(`${FAKE_SUPABASE}/__test/reset-data`);
  expect(reset.ok()).toBe(true);
  await page.goto("/cuentas"); // a full load: the working copy comes from the (now empty) server
  await unlockIfAsked(page);
  await expect(page.getByTestId("accounts-empty")).toBeVisible();
  await page.goto("/configuracion#respaldo");

  // 4. Restore from the file: verified → preview → confirm → report
  await panel.getByTestId("restore-file").setInputFiles(backupPath);
  await expect(panel.getByTestId("restore-valid")).toContainText("Integridad y cifrado verificados");
  await expect(panel.getByTestId("restore-total-insert")).toHaveText("1");
  await panel.getByTestId("restore-preview").getByRole("button", { name: "Restaurar" }).click();
  const dialog = page.getByRole("alertdialog", { name: "¿Restaurar este respaldo?" });
  await dialog.getByRole("button", { name: "Restaurar" }).click();
  await expect(panel.getByTestId("restore-report")).toContainText("Restauración completa", { timeout: 30_000 });
  await expect(panel.getByTestId("restore-report-verified")).toHaveText("1");

  // 5. Back in the app and on the server (encrypted)
  await page.goto("/cuentas");
  await expect(page.getByText("EJEMPLO-FICTICIO Respaldo").filter({ visible: true }).first()).toBeVisible();
  const raw = JSON.stringify(await (await request.get(`${FAKE_SUPABASE}/__test/raw`)).json());
  expect(raw).not.toContain("EJEMPLO-FICTICIO Respaldo");
  expect(raw).toMatch(/"name":"enc:v1:A256GCM:k1:/);

  // 6. The same file again: nothing to add (idempotent)
  await page.goto("/configuracion#respaldo");
  await panel.getByTestId("restore-file").setInputFiles(backupPath);
  await expect(panel.getByTestId("restore-total-insert")).toHaveText("0");
  await expect(panel.getByText("No hay nada para agregar")).toBeVisible();
});

test("a file that is not a backup is explained and changes nothing", async ({ page }) => {
  await page.goto("/configuracion#respaldo");
  const panel = page.getByTestId("backup-panel");
  await panel.getByTestId("restore-file").setInputFiles({ name: "otra-cosa.json", mimeType: "application/json", buffer: Buffer.from('{"hola":1}') });
  await expect(panel.getByTestId("restore-error")).toContainText("no es un respaldo de AUREON");
});
