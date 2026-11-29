import { expect, FAKE_SUPABASE, setupEncryption, test } from "./fixtures";
import { indexedDbState } from "./storage-inspect";

/**
 * Supabase Auth (fake server, Step 16) and the global profile, on the production build, from an
 * EMPTY browser (no saved state). Data are saved in the cloud account and come back after a new
 * login. The user and the password are FICTITIOUS.
 */
test.use({ storageState: { cookies: [], origins: [] } });

const isPhone = (name: string) => name === "iphone";

test("register → verify → profile → data → logout → login → data from the cloud → profile propagates", async ({ page, request }, info) => {
  const USER = { email: `ana.${info.project.name}@ejemplo-ficticio.test`, password: "EJEMPLO-ficticio-nube-2026" };
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  // 1. Open AUREON: a protected route goes to the login screen first; nothing financial shows.
  await page.goto("/cuentas");
  await expect(page).toHaveURL(/\/entrar\?next=%2Fcuentas$/);
  await expect(page.getByRole("form", { name: "Ingresar" })).toBeVisible();
  await expect(page.getByTestId("sync-status")).toHaveCount(0);
  await page.getByRole("link", { name: "Crear una cuenta" }).click();
  await expect(page).toHaveURL(/\/registro$/);

  // 2. Create the account and verify the email.
  const reg = page.getByRole("form", { name: "Crear tu cuenta" });
  await reg.getByLabel("Nombre completo").fill("Ana Ejemplo");
  await reg.getByLabel("Correo electrónico").fill(USER.email);
  await reg.getByLabel("Contraseña", { exact: true }).fill(USER.password);
  await reg.getByLabel("Repetir contraseña").fill(USER.password);
  await reg.getByRole("button", { name: "Crear cuenta" }).click();
  await expect(page).toHaveURL(/\/verificar$/);
  const outbox = (await (await request.get(`${FAKE_SUPABASE}/__test/outbox`)).json()) as { to: string; type: string; tokenHash: string }[];
  const mail = outbox.findLast((m) => m.to === USER.email && m.type === "signup")!;
  await page.goto(`/auth/confirm?token_hash=${mail.tokenHash}&type=email`);
  await expect(page).toHaveURL(/\/\?verificado=1$/);

  // Step 18: no data before the encryption keys exist; the passphrase is NOT the login password.
  await expect(page.getByTestId("sync-status")).toHaveCount(0);
  const recoveryCode = await setupEncryption(page, "EJEMPLO frase de cifrado de Ana");

  // 3. Configure the personal profile.
  await page.goto("/perfil");
  const profile = page.getByRole("form", { name: "Mi perfil" });
  await profile.getByLabel("Teléfono").fill("+54 11 0000-0000");
  await profile.getByLabel("País").selectOption("AR");
  await profile.getByLabel("Provincia o región").fill("CABA");
  await profile.getByRole("button", { name: "Guardar perfil" }).click();
  await expect(page.getByText("Perfil guardado")).toBeVisible();

  // Some financial data, to find again after logging back in.
  await page.goto("/cuentas");
  await page.getByRole("button", { name: "Crear la primera cuenta" }).click();
  const acc = page.getByRole("form", { name: "Nueva cuenta" });
  await acc.getByLabel("Nombre").fill("EJEMPLO-FICTICIO Caja");
  await acc.getByLabel("Saldo inicial").fill("12.345");
  await acc.getByRole("button", { name: "Crear cuenta" }).click();
  await expect(acc).toBeHidden();

  // A reload reads the data back from the cloud.
  await page.reload();
  await expect(page.getByText("EJEMPLO-FICTICIO Caja").filter({ visible: true }).first()).toBeVisible();

  // 4. Log out (profile menu).
  await page.getByTestId("profile-menu").filter({ visible: true }).first().click();
  await page.getByTestId("profile-menu-panel").getByRole("button", { name: "Cerrar sesión" }).click();
  await expect(page).toHaveURL(/\/entrar(\?next=%2Fcuentas)?$/);
  await page.goto("/presupuesto");
  await expect(page).toHaveURL(/\/entrar\?next=%2Fpresupuesto$/); // protected after logout

  // Wrong password refused, without revealing which part was wrong.
  const login = page.getByRole("form", { name: "Ingresar" });
  await login.getByLabel("Correo electrónico").fill(USER.email);
  await login.getByLabel("Contraseña", { exact: true }).fill("incorrecta-123");
  await login.getByRole("button", { name: "Ingresar" }).click();
  await expect(login.getByRole("alert")).toHaveText("Correo o contraseña incorrectos.");

  // 5. Log back in (show/hide password works) → back to the page asked for.
  await login.getByLabel("Contraseña", { exact: true }).fill(USER.password);
  await login.getByRole("button", { name: "Mostrar contraseña" }).click();
  await expect(login.getByLabel("Contraseña", { exact: true })).toHaveAttribute("type", "text");
  await login.getByRole("button", { name: "Ingresar" }).click();
  await expect(page).toHaveURL(/\/presupuesto$/);

  // 6. Existing financial information comes back from the cloud.
  await page.goto("/cuentas");
  await expect(page.getByText("EJEMPLO-FICTICIO Caja").filter({ visible: true }).first()).toBeVisible();

  // 7. Edit the profile once → reflected across modules.
  await page.goto("/perfil");
  await page.getByRole("form", { name: "Mi perfil" }).getByLabel("Nombre completo").fill("Ana María Ejemplo");
  await page.getByRole("form", { name: "Mi perfil" }).getByLabel("Moneda secundaria").selectOption("USD");
  await page.getByRole("form", { name: "Mi perfil" }).getByLabel("Formato de fecha").selectOption("yyyy-MM-dd");
  await page.getByRole("form", { name: "Mi perfil" }).getByRole("button", { name: "Guardar perfil" }).click();
  await expect(page.getByText("Perfil guardado")).toBeVisible();
  if (!isPhone(info.project.name)) await expect(page.locator("aside").getByTestId("profile-menu-name")).toHaveText("Ana María Ejemplo");
  await page.goto("/");
  await expect(page.getByTestId("auth-checking").filter({ visible: true })).toHaveCount(0);
  await expect(page.getByTestId("dashboard-loading")).toHaveCount(0);
  await expect(page.locator("main")).toContainText("Ana · ");
  await page.goto("/configuracion");
  await expect(page.getByTestId("profile-summary")).toContainText("Ana María Ejemplo");
  await page.goto("/informes");
  await expect(page.getByTestId("profile-summary")).toContainText("Ana María Ejemplo");

  // No credential, token or financial record in the browser's storage (Step 16).
  const local = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(local).not.toContain(USER.password);
  expect(local).not.toMatch(/access_token|refresh_token|verifier|salt/i);
  expect(local).not.toContain("EJEMPLO-FICTICIO");
  expect(local).not.toContain(recoveryCode);
  expect(local).not.toContain("EJEMPLO frase de cifrado de Ana");
  // Step 18: the "database" has only envelopes for names, phone and region — no keys in clear.
  const raw = JSON.stringify(await (await request.get(`${FAKE_SUPABASE}/__test/raw`)).json());
  expect(raw).not.toContain("EJEMPLO-FICTICIO Caja");
  expect(raw).not.toContain("Ana María Ejemplo");
  expect(raw).not.toContain("+54 11 0000-0000");
  expect(raw).not.toContain(recoveryCode);
  expect(raw).toMatch(/"full_name":"enc:v1:A256GCM:k1:/);
  // Step 17: only the encrypted sync layer is in IndexedDB; nothing financial is readable.
  const idb = await indexedDbState(page);
  expect(idb.names.every((n) => n === "aureon-sync")).toBe(true);
  expect(idb.raw).not.toContain("EJEMPLO-FICTICIO");

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  expect(errors).toEqual([]);
});

test("PWA: the login screen is available offline once the app was installed", async ({ page, context }) => {
  await page.goto("/entrar");
  await expect(page.getByRole("form", { name: "Ingresar" })).toBeVisible();
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    return Boolean(reg.active);
  });
  // Wait for the shell precache to include the account screens.
  await expect
    .poll(async () => page.evaluate(async () => Boolean(await caches.match("/entrar"))), { timeout: 15_000 })
    .toBe(true);
  await context.setOffline(true);
  await page.goto("/entrar");
  await expect(page.getByRole("form", { name: "Ingresar" })).toBeVisible();
  await context.setOffline(false);
});
