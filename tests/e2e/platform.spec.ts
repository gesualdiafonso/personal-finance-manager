import { expect, test } from "./fixtures";
import { indexedDbState } from "./storage-inspect";

test.describe("theme preference", () => {
  test("persists across reloads and is applied before hydration", async ({ page }) => {
    await page.goto("/configuracion");
    await page.getByRole("radio", { name: "Oscuro" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    expect(await page.evaluate(() => localStorage.getItem("pfm.theme"))).toBe("dark");

    // The attribute must already be "dark" in the very first parsed document.
    await page.reload({ waitUntil: "commit" });
    await page.waitForFunction(() => document.documentElement !== null);
    expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBe("dark");
    await expect(page.getByRole("radio", { name: "Oscuro" })).toHaveAttribute("aria-checked", "true");
    const bg = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
    expect(bg).toBe("rgb(14, 22, 18)"); // #0E1612 Deep Forest
  });
});

test.describe("local fonts", () => {
  test("load from the app itself, with no request to Google Fonts or any other host", async ({ page, baseURL }) => {
    const external: string[] = [];
    const fontRequests: string[] = [];
    page.on("request", (r) => {
      const url = new URL(r.url());
      if (url.origin !== new URL(baseURL!).origin && !url.protocol.startsWith("data")) external.push(r.url());
      if (r.resourceType() === "font") fontRequests.push(url.pathname);
    });
    await page.goto("/");
    // The Panel's serif title only renders once the session check is done.
    await expect(page.getByTestId("auth-checking")).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const loaded = await page.evaluate(() => [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family));
    expect(loaded.some((f) => /manrope/i.test(f))).toBe(true);
    expect(loaded.some((f) => /cormorant/i.test(f))).toBe(true);
    expect(fontRequests.length).toBeGreaterThanOrEqual(2);
    expect(fontRequests.every((p) => p.startsWith("/_next/static/media/") && p.endsWith(".woff2"))).toBe(true);
    expect(external).toEqual([]);
  });
});

test.describe("Data in the cloud (Steps 16–17)", () => {
  test("Configuración shows the cloud as the source and the sync state; IndexedDB holds only the encrypted sync layer", async ({ page }) => {
    await page.goto("/configuracion");
    await expect(page.getByTestId("data-source")).toHaveText("Supabase (tu cuenta)");
    await expect(page.getByTestId("cloud-record-count")).toHaveText("0");
    await expect(page.getByTestId("migration-status")).toHaveText("No había datos locales");
    await expect(page.getByTestId("sync-panel-state")).toHaveText("Sincronizado");
    await expect(page.getByTestId("sync-encryption-note")).toBeVisible();
    const idb = await indexedDbState(page);
    expect(idb.names.every((n) => n === "aureon-sync")).toBe(true);
    expect(idb.raw).not.toMatch(/EJEMPLO-FICTICIO|initialBalance|"amount"/);
    expect(idb.raw).not.toContain("[CryptoKey extractable=true]"); // the device key never leaves the browser's key store
  });
});

test.describe("PWA groundwork", () => {
  test("serves a valid web app manifest", async ({ request }) => {
    const res = await request.get("/manifest.webmanifest");
    expect(res.ok()).toBe(true);
    const m = await res.json();
    expect(m).toMatchObject({ name: "AUREON — Personal Financial Intelligence", short_name: "AUREON", start_url: "/", display: "standalone", lang: "es-AR" });
    const sizes = (m.icons as { sizes: string; purpose: string }[]).map((i) => `${i.sizes}:${i.purpose}`);
    expect(sizes).toEqual(expect.arrayContaining(["192x192:any", "512x512:any", "512x512:maskable"]));
    for (const icon of m.icons as { src: string }[]) expect((await request.get(icon.src)).ok()).toBe(true);
  });

  test("service worker installs, precaches the shell and fonts, and serves it offline", async ({ page, context }) => {
    await page.goto("/");
    const version = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      return reg.active?.scriptURL;
    });
    expect(version).toMatch(/\/sw\.js$/);
    await page.waitForFunction(async () => (await caches.keys()).some((k) => k.startsWith("pfm-static-")));
    const cached = await page.evaluate(async () => {
      const urls: string[] = [];
      for (const key of await caches.keys()) for (const req of await (await caches.open(key)).keys()) urls.push(new URL(req.url).pathname);
      return urls;
    });
    expect(cached).toEqual(expect.arrayContaining(["/", "/offline", "/manifest.webmanifest"]));
    expect(cached.filter((u) => u.endsWith(".woff2")).length).toBeGreaterThanOrEqual(2);

    await context.setOffline(true);
    await page.reload();
    // The shell and fonts come from the cache; the data from the encrypted copy of the last
    // sync (Step 17), with the sync indicator saying "offline".
    await expect(page.locator("h1").filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByTestId("hero-balance")).toBeVisible();
    await expect(page.getByTestId("sync-status").filter({ visible: true }).first()).toHaveAttribute("data-state", "offline");
    expect(await page.evaluate(() => [...document.fonts].some((f) => /cormorant/i.test(f.family) && f.status === "loaded"))).toBe(true);

    // A page never visited falls back to the offline page.
    await page.goto("/informes").catch(() => undefined);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sin conexión");
    await context.setOffline(false);
  });

  test("cache names are versioned and /sw.js is never cached by the browser", async ({ request }) => {
    const res = await request.get("/sw.js");
    expect(res.headers()["cache-control"]).toContain("no-cache");
    const body = await res.text();
    expect(body).toMatch(/const VERSION = "\d+\.\d+\.\d+\+[0-9a-z]+";/);
    expect(body).not.toContain("__PFM_SW_VERSION__");
  });
});

test.describe("Supabase configuration (Step 16: required)", () => {
  test("pages carry the CSP with the Supabase origin; the health route answers a controlled status", async ({ page, request }) => {
    const res = await request.get("/entrar");
    const csp = res.headers()["content-security-policy"] ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toMatch(/connect-src 'self'[^;]*http:\/\/127\.0\.0\.1:54329/);

    const health = await request.get("/api/health/supabase");
    expect(health.status()).toBe(200);
    expect(health.headers()["cache-control"]).toContain("no-store");
    expect(await health.json()).toMatchObject({ status: "ok" });

    const errors: string[] = [];
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    await page.goto("/configuracion");
    await expect(page.getByTestId("auth-checking").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByTestId("cloud-config-status")).toHaveText("Configurada");
    await page.getByRole("button", { name: "Comprobar conexión" }).click();
    await expect(page.getByTestId("cloud-health-result")).toContainText("Conexión correcta");
    expect(errors).toEqual([]); // CSP violations included
  });
});
