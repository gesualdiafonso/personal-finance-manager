import { defineConfig, devices } from "@playwright/test";

/**
 * E2E tests run against a PRODUCTION build made in Supabase mode (`npm run build:e2e:supabase`
 * first, output in .next-e2e-supabase): the service worker, fonts and manifest only behave as
 * shipped in production. Since Step 16 Supabase is the source of truth, so the app talks to the
 * FAKE Supabase server of the tests (tests/helpers/fake-supabase-server.mjs: Auth + the PostgREST
 * subset the data layer uses; fictitious data). No real Supabase project is ever used.
 * Chromium: installed with `npx playwright install --with-deps chromium` (CI), or an existing
 * Chrome via PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.
 */
const PORT = Number(process.env.E2E_PORT ?? 3200);
const AUTH_PORT = 54329;
const env = {
  NEXT_TELEMETRY_DISABLED: "1",
  NEXT_DIST_DIR: ".next-e2e-supabase",
  NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${AUTH_PORT}`,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: ["sb", "publishable", "EJEMPLOficticioNoValido0123456789"].join("_"),
};
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: "es-AR",
    // Far from Buenos Aires on purpose: dates must still be Buenos Aires dates.
    timezoneId: "Asia/Tokyo",
    trace: "retain-on-failure",
    launchOptions: { executablePath },
  },
  projects: [
    // Registers the fictitious user once with the fake Supabase Auth; the other projects start
    // signed in with its session cookies (tests/e2e/auth.setup.ts) and an emptied cloud account
    // (tests/e2e/fixtures.ts). tests/e2e/auth.spec.ts opts out and starts from an empty browser.
    { name: "setup", testMatch: /auth\.setup\.ts/, use: { ...devices["Desktop Chrome"], launchOptions: { executablePath } } },
    {
      name: "desktop",
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 }, storageState: "tests/e2e/.auth/state.json", launchOptions: { executablePath } },
    },
    {
      name: "iphone",
      dependencies: ["setup"],
      use: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, storageState: "tests/e2e/.auth/state.json", launchOptions: { executablePath } },
    },
  ],
  webServer: [
    { command: `node tests/helpers/fake-supabase-server.mjs ${AUTH_PORT}`, url: `http://127.0.0.1:${AUTH_PORT}/auth/v1/health`, reuseExistingServer: false, timeout: 20_000 },
    { command: `npx next start -p ${PORT}`, url: `http://localhost:${PORT}/entrar`, reuseExistingServer: false, timeout: 60_000, env },
  ],
});
