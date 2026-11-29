import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const router = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  prefetch: vi.fn(),
  back: vi.fn(),
  refresh: vi.fn(),
  forward: vi.fn(),
}));
const search = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/",
  useSearchParams: () => search.params,
}));

/** The "server": one session at a time, verified users, what each action received. */
const server = vi.hoisted(() => ({
  user: null as null | {
    id: string;
    email: string;
    emailConfirmed: boolean;
    fullName: string;
  },
  down: false,
  calls: [] as { action: string; input: unknown }[],
}));
vi.mock("@/features/auth/cloud-actions", () => {
  const record = (action: string, input: unknown) =>
    server.calls.push({ action, input });
  return {
    cloudSignIn: async (input: { email: string; password: string }) => {
      record("signIn", input);
      if (
        input.email !== "ana@ejemplo-ficticio.test" ||
        input.password !== "frase-ficticia-nube-1"
      )
        return { ok: false, code: "invalid-credentials" };
      server.user = {
        id: "0193b000-0000-4000-8000-00000000000a",
        email: input.email,
        emailConfirmed: true,
        fullName: "Ana Ejemplo",
      };
      return { ok: true, user: server.user };
    },
    cloudSignUp: async (input: unknown) => (
      record("signUp", input),
      { ok: true, needsVerification: true }
    ),
    cloudSignOut: async (scope: unknown) => (
      record("signOut", scope),
      (server.user = null),
      { ok: true }
    ),
    cloudRequestReset: async (input: unknown) => (
      record("requestReset", input),
      { ok: true }
    ),
    cloudResendVerification: async (input: unknown) => (
      record("resend", input),
      { ok: true }
    ),
    cloudChangePassword: async (input: unknown) => (
      record("changePassword", input),
      { ok: true }
    ),
  };
});

/**
 * Step 18 — key screens on the client: first setup with the one-time recovery code, unlock on
 * a device that does not remember the keys, recovery with the code, encryption of the data the
 * server still holds in clear, and Configuración → Cifrado. Real provider, real Web Crypto;
 * the data Server Actions are FakeCloud. All users, passphrases and data FICTITIOUS.
 */
import { ThemeProvider } from "@/components/shared/theme-provider";
import { AuthGate } from "@/features/auth/auth-gate";
import { useAuth } from "@/features/auth/auth-state";
import { CloudAuthProvider } from "@/features/auth/cloud-auth-provider";
import { EncryptionPanel } from "@/features/settings/encryption-panel";
import { resetLocalDb } from "@/hooks/use-local-data";
import { isSealed } from "@/services/crypto/field-envelope";
import { fetchKeyMaterial } from "@/services/crypto/key-service";
import { lockKeyring } from "@/services/crypto/keyring";
import { closeSyncDb } from "@/services/sync/sync-store";
import { forgetKeys } from "@/services/sync/sync-crypto";
import { suspendDataSession } from "@/services/cloud/data-session";
import { FakeCloud } from "../helpers/fake-cloud";

const ANA_ID = "0193b000-0000-4000-8000-00000000000a";
const PASS = "EJEMPLO frase ficticia de prueba";
const PASS2 = "EJEMPLO otra frase ficticia nueva";

let cloud: FakeCloud;
const realFetch = globalThis.fetch;
beforeEach(async () => {
  server.user = { id: ANA_ID, email: "ana@ejemplo-ficticio.test", emailConfirmed: true, fullName: "Ana Ejemplo" };
  server.calls.length = 0;
  await resetLocalDb();
  cloud = new FakeCloud();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) !== "/api/auth/session") throw new Error(`unexpected fetch ${String(input)}`);
    return Response.json({ state: "authenticated", user: server.user });
  }) as typeof fetch;
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  await suspendDataSession();
});

function Probe() {
  const { status } = useAuth();
  return <span data-testid="probe">{status}</span>;
}
function app(extra: React.ReactNode = null) {
  return render(
    <ThemeProvider>
      <CloudAuthProvider transport={cloud.transport(ANA_ID)}>
        <Probe />
        <AuthGate>
          <p>CONTENIDO-FINANCIERO</p>
          {extra}
        </AuthGate>
      </CloudAuthProvider>
    </ThemeProvider>,
  );
}
/** Another browser: no vault, nothing in memory. */
async function newDevice() {
  lockKeyring();
  await suspendDataSession();
  await closeSyncDb();
  forgetKeys();
  indexedDB.deleteDatabase("aureon-sync");
}
const probe = () => screen.getByTestId("probe");
const SLOW = 90_000;

async function setupThroughUi(remember = true): Promise<string> {
  app();
  await screen.findByRole("form", { name: "Protegé tus datos con una frase de cifrado" });
  expect(screen.queryByText("CONTENIDO-FINANCIERO")).not.toBeInTheDocument();
  await userEvent.type(screen.getByLabelText("Frase de cifrado"), PASS);
  await userEvent.type(screen.getByLabelText("Repetir la frase"), PASS);
  if (!remember) await userEvent.click(screen.getByLabelText(/Recordar en este dispositivo/));
  await userEvent.click(screen.getByRole("button", { name: "Crear claves y continuar" }));
  const code = (await screen.findByTestId("recovery-code", {}, { timeout: 20_000 })).textContent!;
  expect(code).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
  await userEvent.type(screen.getByLabelText(/último grupo/), "ZZZZ");
  await userEvent.click(screen.getByRole("button", { name: "Lo guardé, continuar" }));
  expect(await screen.findByText("No coincide con el último grupo.")).toBeInTheDocument();
  await userEvent.clear(screen.getByLabelText(/último grupo/));
  await userEvent.type(screen.getByLabelText(/último grupo/), code.split("-").at(-1)!.toLowerCase());
  await userEvent.click(screen.getByRole("button", { name: "Lo guardé, continuar" }));
  await waitFor(() => expect(probe()).toHaveTextContent("signed-in"), { timeout: 20_000 });
  return code;
}

describe("encryption key screens", () => {
  it("first login: no data before keys; setup validates the passphrase, shows the code once, then the app opens", async () => {
    app();
    await screen.findByRole("form", { name: "Protegé tus datos con una frase de cifrado" });
    expect(cloud.calls.filter((c) => c.op === "load")).toEqual([]); // nothing loaded without keys
    await userEvent.type(screen.getByLabelText("Frase de cifrado"), "corta");
    await userEvent.click(screen.getByRole("button", { name: "Crear claves y continuar" }));
    expect(await screen.findByText("Al menos 12 caracteres.")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Frase de cifrado"), PASS);
    await userEvent.type(screen.getByLabelText("Repetir la frase"), PASS + "x");
    await userEvent.click(screen.getByRole("button", { name: "Crear claves y continuar" }));
    expect(await screen.findByText("Las frases no coinciden.")).toBeInTheDocument();
    cleanup();
    const code = await setupThroughUi();
    expect(screen.getByText("CONTENIDO-FINANCIERO")).toBeInTheDocument();
    expect(screen.queryByText(code)).not.toBeInTheDocument(); // shown once, never again
    const { material } = await fetchKeyMaterial(cloud.transport(ANA_ID));
    expect(JSON.stringify(material)).not.toContain(PASS);
    expect(window.localStorage.getItem("aureon.offline-identity") ?? "").not.toContain(PASS);
  }, SLOW);

  it("another device: asks for the passphrase (wrong → neutral error), then opens", async () => {
    await setupThroughUi(false);
    cleanup();
    await newDevice();
    app();
    await screen.findByRole("form", { name: "Desbloqueá tus datos" });
    expect(screen.queryByText("CONTENIDO-FINANCIERO")).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Frase de cifrado"), "EJEMPLO frase equivocada");
    await userEvent.click(screen.getByRole("button", { name: "Desbloquear" }));
    expect(await screen.findByText("La frase o el código no son correctos.", {}, { timeout: 20_000 })).toBeInTheDocument();
    expect(screen.getByLabelText("Frase de cifrado")).toHaveValue(""); // cleared
    await userEvent.type(screen.getByLabelText("Frase de cifrado"), PASS);
    await userEvent.click(screen.getByRole("button", { name: "Desbloquear" }));
    await waitFor(() => expect(probe()).toHaveTextContent("signed-in"), { timeout: 20_000 });
  }, SLOW);

  it("forgotten passphrase: the recovery code sets a new passphrase and shows a new code", async () => {
    const code = await setupThroughUi(false);
    cleanup();
    await newDevice();
    app();
    await screen.findByRole("form", { name: "Desbloqueá tus datos" });
    await userEvent.click(screen.getByRole("button", { name: "Olvidé mi frase de cifrado" }));
    await userEvent.type(screen.getByLabelText("Código de recuperación"), code.toLowerCase());
    await userEvent.type(screen.getByLabelText("Frase de cifrado nueva"), PASS2);
    await userEvent.click(screen.getByRole("button", { name: "Recuperar y continuar" }));
    const fresh = (await screen.findByTestId("recovery-code", {}, { timeout: 30_000 })).textContent!;
    expect(fresh).not.toBe(code);
    await userEvent.type(screen.getByLabelText(/último grupo/), fresh.split("-").at(-1)!);
    await userEvent.click(screen.getByRole("button", { name: "Lo guardé, continuar" }));
    await waitFor(() => expect(probe()).toHaveTextContent("signed-in"), { timeout: 20_000 });
  }, SLOW);

  it("data still in clear on the server is encrypted after unlocking (status encrypting), then the app opens", async () => {
    await cloud.seedLegacy(ANA_ID, []);
    cloud.seedLegacyProfile(ANA_ID, { fullName: "EJEMPLO-FICTICIO Ana Legado" });
    await setupThroughUi();
    expect(isSealed(cloud.user(ANA_ID).rawProfile.fullName)).toBe(true);
    expect(cloud.calls.some((c) => c.op === "scrub-name")).toBe(true);
  }, SLOW);

  it("Configuración → Cifrado shows the key state and rotates the data key", async () => {
    await setupThroughUi();
    cleanup();
    app(<EncryptionPanel />);
    expect(await screen.findByTestId("encryption-key-version", {}, { timeout: 20_000 })).toHaveTextContent("k1");
    expect(screen.getByText("Recuerda tus claves")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Rotar la clave de datos" }));
    await waitFor(() => expect(screen.getByTestId("encryption-key-version")).toHaveTextContent("k2"));
    await userEvent.click(screen.getByRole("button", { name: "Generar un código de recuperación nuevo" }));
    await userEvent.type(screen.getByLabelText("Frase actual"), "EJEMPLO frase equivocada");
    await userEvent.click(screen.getByRole("button", { name: "Confirmar" }));
    expect(await screen.findByText("La frase o el código no son correctos.", {}, { timeout: 20_000 })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Frase actual"), PASS);
    await userEvent.click(screen.getByRole("button", { name: "Confirmar" }));
    expect(await screen.findByTestId("encryption-new-code", {}, { timeout: 30_000 })).toBeInTheDocument();
  }, SLOW);
});
