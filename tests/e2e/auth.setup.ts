import { expect, test as setup } from "@playwright/test";
import { FAKE_SUPABASE, setupEncryption } from "./fixtures";

/**
 * Registers the FICTITIOUS E2E user with Supabase Auth (the FAKE server of the tests: register →
 * verification email → /auth/confirm) and saves the browser state — the HttpOnly session
 * cookies — so every spec starts signed in. No financial data is stored in the browser (Step 16):
 * each test gets an emptied cloud account (tests/e2e/fixtures.ts). The auth spec starts empty.
 */
export const AUTH_STATE = "tests/e2e/.auth/state.json";
export const E2E_USER = { email: "e2e@ejemplo-ficticio.test", password: "EJEMPLO-e2e-ficticio-2026", fullName: "Usuario Ejemplo E2E" };


setup("register and verify the E2E user", async ({ page, request }) => {
  await request.post(`${FAKE_SUPABASE}/__test/reset`);
  await page.goto("/");
  await expect(page).toHaveURL(/\/entrar$/); // login always comes first
  await page.getByRole("link", { name: "Crear una cuenta" }).click();
  await expect(page).toHaveURL(/\/registro$/);
  const form = page.getByRole("form", { name: "Crear tu cuenta" });
  await form.getByLabel("Nombre completo").fill(E2E_USER.fullName);
  await form.getByLabel("Correo electrónico").fill(E2E_USER.email);
  await form.getByLabel("Contraseña", { exact: true }).fill(E2E_USER.password);
  await form.getByLabel("Repetir contraseña").fill(E2E_USER.password);
  await form.getByRole("button", { name: "Crear cuenta" }).click();
  await expect(page).toHaveURL(/\/verificar$/);
  const outbox = (await (await request.get(`${FAKE_SUPABASE}/__test/outbox`)).json()) as { type: string; tokenHash: string }[];
  const mail = outbox.findLast((m) => m.type === "signup")!;
  await page.goto(`/auth/confirm?token_hash=${mail.tokenHash}&type=email`);
  await expect(page).toHaveURL(/\/\?verificado=1$/);
  // Step 18: first login → encryption keys (passphrase + one-time recovery code) before any data
  await setupEncryption(page);
  await expect(page.getByTestId("auth-checking").filter({ visible: true })).toHaveCount(0);
  await page.goto("/perfil");
  await expect(page.getByTestId("profile-name")).toHaveText(E2E_USER.fullName);
  await page.context().storageState({ path: AUTH_STATE });
});
