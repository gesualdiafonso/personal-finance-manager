import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { createPasswordVerifier } from "../../src/services/auth/password";
import { indexedDbState } from "../e2e/storage-inspect";
import { setupEncryption, unlockIfAsked } from "../e2e/fixtures";

/**
 * Step 14 — Supabase Auth on the production build (Supabase configured), against the FAKE Auth
 * server (fictitious users, EJEMPLO-FICTICIO). Server-side route protection, register →
 * verify → session, HttpOnly cookies, login/logout, expired session, recovery → reset, and
 * (Step 16) migration of legacy IndexedDB data to the cloud. Each test starts from an empty
 * browser and an empty fake server.
 */
const AUTH = "http://127.0.0.1:54329";
const PASSWORD = "frase-ficticia-nube-2026";
const LOCAL_PASSWORD = "EJEMPLO-ficticio-local-2026";
/** Step 18: the encryption passphrase (not the login password). */
const PASSPHRASE = "EJEMPLO frase de cifrado e2e";

async function resetAuth(request: APIRequestContext) {
  await request.post(`${AUTH}/__test/reset`);
}
async function lastMail(request: APIRequestContext, type: "signup" | "recovery") {
  const outbox = (await (await request.get(`${AUTH}/__test/outbox`)).json()) as { type: string; tokenHash: string; redirectTo: string }[];
  const mail = outbox.findLast((m) => m.type === type);
  expect(mail, `no ${type} email`).toBeTruthy();
  return mail!;
}
// Visible splash only: with cacheComponents, Next keeps the previous route mounted but hidden.
const settled = (page: Page) => expect(page.getByTestId("auth-checking").filter({ visible: true })).toHaveCount(0);

async function registerAndVerify(page: Page, request: APIRequestContext, email: string, keys = true) {
  await page.goto("/registro");
  const form = page.getByRole("form", { name: "Crear tu cuenta" });
  await form.getByLabel("Nombre completo").fill("Ana Ejemplo");
  await form.getByLabel("Correo electrónico").fill(email);
  await form.getByLabel("Contraseña", { exact: true }).fill(PASSWORD);
  await form.getByLabel("Repetir contraseña").fill(PASSWORD);
  await form.getByRole("button", { name: "Crear cuenta" }).click();
  await expect(page).toHaveURL(/\/verificar$/);
  await expect(page.getByTestId("verify-email").getByLabel("Correo electrónico")).toHaveValue(email);
  const mail = await lastMail(request, "signup");
  expect(mail.redirectTo).toMatch(/\/auth\/confirm$/);
  await page.goto(`/auth/confirm?token_hash=${mail.tokenHash}&type=email`);
  await expect(page).toHaveURL(/\/\?verificado=1$/);
  if (keys) await setupEncryption(page, PASSPHRASE); // Step 18: first login creates the keys
  await settled(page);
}

async function logout(page: Page) {
  await page.getByTestId("profile-menu").filter({ visible: true }).first().click();
  await page.getByTestId("profile-menu-panel").getByRole("button", { name: "Cerrar sesión" }).click();
  await expect(page).toHaveURL(/\/entrar/);
}

async function login(page: Page, email: string, password: string) {
  const form = page.getByRole("form", { name: "Ingresar" });
  await form.getByLabel("Correo electrónico").fill(email);
  await form.getByLabel("Contraseña", { exact: true }).fill(password);
  await form.getByRole("button", { name: "Ingresar" }).click();
}

test.beforeEach(async ({ request }) => resetAuth(request));

test("the server refuses private pages without a session (no app HTML is served)", async ({ page, request }) => {
  const response = await request.get("/cuentas", { maxRedirects: 0 });
  expect(response.status()).toBe(307);
  expect(response.headers().location).toBe("/entrar?next=%2Fcuentas");
  expect(response.headers()["cache-control"]).toContain("no-store");
  await page.goto("/presupuesto");
  await expect(page).toHaveURL(/\/entrar\?next=%2Fpresupuesto$/);
  await expect(page.getByRole("form", { name: "Ingresar" })).toBeVisible();
  // The session endpoint answers who is signed in — nobody.
  expect((await request.get("/api/auth/session")).status()).toBe(401);
});

test("register → verify email → signed in; cookies are HttpOnly and invisible to scripts", async ({ page, request, context }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await registerAndVerify(page, request, "ana.e2e@ejemplo-ficticio.test");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  const cookies = (await context.cookies()).filter((c) => c.name.startsWith("sb-"));
  expect(cookies.length).toBeGreaterThan(0);
  for (const c of cookies) {
    expect(c.httpOnly).toBe(true);
    expect(c.sameSite).toBe("Lax");
  }
  expect(await page.evaluate(() => document.cookie)).not.toContain("sb-");
  const storage = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(storage).not.toContain(PASSWORD);
  expect(storage).not.toMatch(/access_token|refresh_token/);

  const session = await page.evaluate(async () => (await fetch("/api/auth/session")).text());
  expect(JSON.parse(session)).toMatchObject({ state: "authenticated", user: { email: "ana.e2e@ejemplo-ficticio.test", emailConfirmed: true } });
  expect(session).not.toMatch(/token|eyJ/);

  await page.goto("/perfil");
  await expect(page.getByTestId("profile-account-email")).toHaveValue("ana.e2e@ejemplo-ficticio.test");
  expect(errors).toEqual([]);
});

test("logout → private pages closed again; invalid then valid login; session persists on reload", async ({ page, request }) => {
  await registerAndVerify(page, request, "ana.e2e@ejemplo-ficticio.test");
  await logout(page);
  await page.goto("/cuentas");
  await expect(page).toHaveURL(/\/entrar\?next=%2Fcuentas$/);

  await login(page, "ana.e2e@ejemplo-ficticio.test", "incorrecta-ficticia");
  await expect(page.getByRole("form", { name: "Ingresar" }).getByRole("alert")).toHaveText("Correo o contraseña incorrectos.");
  await login(page, "ana.e2e@ejemplo-ficticio.test", PASSWORD);
  await expect(page).toHaveURL(/\/cuentas$/);
  await settled(page);
  await page.reload();
  await settled(page);
  await expect(page).toHaveURL(/\/cuentas$/);
});

test("an expired session sends the user to the login page with an explanation", async ({ page, request }) => {
  await registerAndVerify(page, request, "ana.e2e@ejemplo-ficticio.test");
  // Leave the app first: otherwise a background check of the open page (sync, key material)
  // may see the dead session and sign out in that page before the navigation below — a race
  // of the test, not of the behaviour under test (the proxy's redirect with the explanation).
  await page.goto("about:blank");
  await request.post(`${AUTH}/__test/expire-all`);
  await page.goto("/transacciones");
  // The proxy adds motivo=expired when it sees the dead cookie; if the client's session check
  // cleared that cookie first, the login page explains it from the provider state instead.
  await expect(page).toHaveURL(/\/entrar\?next=%2Ftransacciones(&motivo=expired)?$/);
  await expect(page.getByTestId("login-reason")).toContainText("Tu sesión terminó o expiró");
});

test("password recovery → reset → the new password works, the old one does not", async ({ page, request }) => {
  await registerAndVerify(page, request, "ana.e2e@ejemplo-ficticio.test");
  await logout(page);
  await page.getByRole("link", { name: "¿Olvidaste tu contraseña?" }).click();
  await expect(page).toHaveURL(/\/recuperar$/);
  const recover = page.getByRole("form", { name: "Recuperar contraseña" });
  await recover.getByLabel("Correo electrónico").fill("ana.e2e@ejemplo-ficticio.test");
  await recover.getByRole("button", { name: "Enviar enlace" }).click();
  await expect(page.getByTestId("recover-sent")).toBeVisible();
  const mail = await lastMail(request, "recovery");
  await page.goto(`/auth/confirm?token_hash=${mail.tokenHash}&type=recovery`);
  await expect(page).toHaveURL(/\/restablecer$/);
  const next = "otra-frase-ficticia-2026";
  const reset = page.getByRole("form", { name: "Nueva contraseña" });
  await reset.getByLabel("Nueva contraseña", { exact: true }).fill(next);
  await reset.getByLabel("Repetir nueva contraseña", { exact: true }).fill(next);
  await page.getByRole("button", { name: "Guardar contraseña" }).click();
  await expect(page).toHaveURL(/\/\?restablecida=1$/);
  await settled(page);
  await logout(page);
  await login(page, "ana.e2e@ejemplo-ficticio.test", PASSWORD);
  await expect(page.getByRole("form", { name: "Ingresar" }).getByRole("alert")).toHaveText("Correo o contraseña incorrectos.");
  await login(page, "ana.e2e@ejemplo-ficticio.test", next);
  await expect(page).not.toHaveURL(/\/entrar/);

  // Step 18: resetting the LOGIN password destroyed no key. On a new device, the new password
  // signs in and the unchanged encryption passphrase still opens the data.
  const other = await page.context().browser()!.newContext();
  const phone = await other.newPage();
  await phone.goto("/entrar");
  await login(phone, "ana.e2e@ejemplo-ficticio.test", next);
  await expect(phone.getByRole("form", { name: "Desbloqueá tus datos" })).toBeVisible({ timeout: 30_000 });
  await unlockIfAsked(phone);
  await other.close();
});

test("a reused or invalid email link is refused", async ({ page, request }) => {
  await registerAndVerify(page, request, "ana.e2e@ejemplo-ficticio.test");
  const mail = await lastMail(request, "signup");
  await logout(page);
  await page.goto(`/auth/confirm?token_hash=${mail.tokenHash}&type=email`);
  await expect(page).toHaveURL(/\/entrar\?motivo=enlace-invalido$/);
  await expect(page.getByTestId("login-reason")).toContainText("El enlace no es válido");
});

test("legacy local data are migrated: local password proves ownership, data reach the cloud, then the local copy is removed", async ({ page, request }) => {
  // A Steps 1–15 local database on this browser (fictitious), with the v4 schema the old app created.
  await page.goto("/entrar");
  await expect(page.getByRole("form", { name: "Ingresar" })).toBeVisible();
  const verifier = await createPasswordVerifier(LOCAL_PASSWORD);
  await page.evaluate(
    async ({ verifier }) => {
      const now = "2026-11-28T10:00:00-03:00";
      const id = "0193b000-0000-7000-8000-0000000000aa";
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open("pfm-local", 4);
        r.onupgradeneeded = () => {
          const d = r.result;
          const store = (name: string, keyPath: string, indexes: string[] = [], auto = false) => {
            const s = d.createObjectStore(name, { keyPath, autoIncrement: auto });
            for (const i of indexes) s.createIndex(i, i, { unique: name === "profiles" });
          };
          store("accounts", "id", ["status"]);
          store("cards", "id", ["accountId"]);
          store("categories", "id", ["parentId", "type"]);
          store("bills", "id", ["dueDate", "accountId"]);
          store("recurrences", "id", ["accountId"]);
          store("budgets", "id", ["startDate", "categoryId"]);
          store("transactions", "id", ["date", "accountId", "destinationAccountId", "categoryId", "cardId", "status", "type"]);
          store("outbox", "seq", ["recordId", "exportedIn", "entity"], true);
          store("publications", "dataRevision");
          store("snapshot", "key");
          store("settings", "key");
          store("legacy_v1", "id", [], true);
          store("migration_log", "id", [], true);
          store("rollback", "key");
          store("goals", "id", ["status"]);
          store("goalContributions", "id", ["goalId", "transactionId"]);
          store("profiles", "id", ["username"]);
          store("credentials", "userId");
          store("sessions", "id", ["userId"]);
          store("device", "key");
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const tx = db.transaction(["profiles", "credentials", "accounts"], "readwrite");
      tx.objectStore("profiles").put({ id, username: "ana.local", fullName: "Ana Local", email: "", phone: "", country: "", region: "", secondaryCurrency: null, language: "es-AR", dateFormat: "dd/MM/yyyy", createdAt: now, updatedAt: now });
      tx.objectStore("credentials").put({ userId: id, verifier, updatedAt: now, failedAttempts: 0, lockedUntil: null });
      tx.objectStore("accounts").put({
        id: "0193c000-0000-7000-8000-0000000000a1", name: "EJEMPLO-FICTICIO Caja local", institution: null, accountType: "cash", currency: "ARS",
        initialBalance: 25_000_00, openingDate: null, status: "active", createdAt: now, updatedAt: now, deletedAt: null, rev: 1, deviceId: "dispositivo-ficticio",
      });
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    },
    { verifier },
  );
  await page.reload();
  await expect(page.getByTestId("local-account-hint")).toContainText("ana.local");

  await registerAndVerify(page, request, "ana.migra@ejemplo-ficticio.test");
  const screen = page.getByTestId("legacy-migration");
  await expect(screen).toBeVisible();
  await expect(page.getByTestId("sync-status")).toHaveCount(0); // nothing of the app before deciding
  await page.getByLabel("Contraseña local").fill(LOCAL_PASSWORD);
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Pasar mis datos a la nube" }).click();
  await expect(screen).toBeHidden();
  await page.goto("/cuentas");
  await expect(page.getByText("EJEMPLO-FICTICIO Caja local").filter({ visible: true }).first()).toBeVisible();
  await page.goto("/perfil");
  await expect(page.getByTestId("profile-name")).toHaveText("Ana Local");
  // Verified in the cloud → the legacy database is gone; nothing else is stored in IndexedDB.
  // Step 17: only the encrypted sync layer is in IndexedDB; nothing financial is readable.
  const idb = await indexedDbState(page);
  expect(idb.names.every((n) => n === "aureon-sync")).toBe(true);
  expect(idb.raw).not.toContain("EJEMPLO-FICTICIO");
  // A reload reads everything back from the server.
  await page.reload();
  await page.goto("/cuentas");
  await expect(page.getByText("EJEMPLO-FICTICIO Caja local").filter({ visible: true }).first()).toBeVisible();
});

test("the browser bundle has no Auth client and no privileged key: auth runs on the server only", async ({ page }) => {
  const scripts: string[] = [];
  page.on("response", async (response) => {
    if (response.request().resourceType() === "script") scripts.push(await response.text().catch(() => ""));
  });
  for (const path of ["/entrar", "/registro", "/recuperar", "/restablecer"]) {
    await page.goto(path);
    await expect(page.locator("main")).toBeVisible();
    await page.waitForTimeout(300);
  }
  expect(scripts.length).toBeGreaterThan(0);
  const all = scripts.join("\n");
  expect(all).not.toContain("grant_type=refresh_token"); // @supabase/auth-js token handling
  expect(all).not.toContain("signInWithPassword");
  expect(all).not.toMatch(/sb_secret_[A-Za-z0-9_-]{16,}/);
});
