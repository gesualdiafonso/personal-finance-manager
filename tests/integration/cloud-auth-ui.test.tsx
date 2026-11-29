import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Steps 14 + 16 — Supabase Auth and the cloud data layer on the client: CloudAuthProvider,
 * cloud screens, gate, legacy migration and profile. The auth Server Actions are replaced by a
 * fake of the SERVER (they run on the server with HttpOnly cookies); GET /api/auth/session is
 * a stubbed fetch; the data Server Actions are FakeCloud (per-user tables, as RLS). Everything
 * on the client is the real code. Users, passwords and data are FICTITIOUS (EJEMPLO-FICTICIO).
 */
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

import { ThemeProvider } from "@/components/shared/theme-provider";
import { AuthGate } from "@/features/auth/auth-gate";
import { useAuth } from "@/features/auth/auth-state";
import { CloudAuthProvider, OFFLINE_GRACE_MS, OFFLINE_IDENTITY_KEY } from "@/features/auth/cloud-auth-provider";
import { getSyncEngine, suspendDataSession } from "@/services/cloud/data-session";
import { CloudLoginScreen, CloudRegisterScreen, PENDING_EMAIL_KEY, RecoverScreen } from "@/features/auth/cloud-screens";
import { ProfilePage } from "@/features/auth/profile-page";
import { getLocalDb, mutate, resetLocalDb } from "@/hooks/use-local-data";
import { createPasswordVerifier } from "@/services/auth/password";
import { readMigrationStatus } from "@/services/legacy/legacy-migration";
import { importPublication, LOCAL_DB_NAME, openLocalStore } from "@/services/storage/local-store";
import { FakeCloud } from "../helpers/fake-cloud";
import { provisionTestKeys } from "../helpers/test-keys";
import { rawIndexedDbText, SYNC_DB_NAME } from "../helpers/sync-inspect";
import { samplePublication } from "../helpers/sample-data";

const CLOUD_PASSWORD = "frase-ficticia-nube-1";
const LOCAL_PASSWORD = "EJEMPLO-ficticio-local-2026";
const ANA_ID = "0193b000-0000-4000-8000-00000000000a";
const BRUNO_ID = "0193b000-0000-4000-8000-00000000000b";

let cloud: FakeCloud;
const realFetch = globalThis.fetch;
beforeEach(async () => {
  Object.values(router).forEach((f) => f.mockReset());
  search.params = new URLSearchParams();
  server.user = null;
  server.down = false;
  server.calls.length = 0;
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  await resetLocalDb(); // the provider opens the session of whoever signs in
  cloud = new FakeCloud();
  // Step 18: both accounts have encryption set up and this browser remembers their keys
  // (the key screens themselves are tested in encryption-ui.test.tsx).
  await provisionTestKeys(cloud, ANA_ID, { remember: true, unlock: false });
  await provisionTestKeys(cloud, BRUNO_ID, { remember: true, unlock: false });
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) !== "/api/auth/session") throw new Error(`unexpected fetch ${String(input)}`);
    if (server.down) throw new TypeError("Failed to fetch");
    return server.user
      ? Response.json({ state: "authenticated", user: server.user })
      : Response.json({ state: "anonymous" }, { status: 401 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function Protected() {
  return <p>CONTENIDO-FINANCIERO</p>;
}
function Probe() {
  const { status, offline } = useAuth();
  return <span data-testid="probe">{`${status}${offline ? ":offline" : ""}`}</span>;
}
function Provider({ children, userId = ANA_ID }: { children: React.ReactNode; userId?: string }) {
  return (
    <ThemeProvider>
      <CloudAuthProvider transport={cloud.transport(userId)}>{children}</CloudAuthProvider>
    </ThemeProvider>
  );
}
function app(children = <Protected />, userId = ANA_ID) {
  return render(
    <Provider userId={userId}>
      <Probe />
      <AuthGate>{children}</AuthGate>
    </Provider>,
  );
}
const signIn = (id = ANA_ID, email = "ana@ejemplo-ficticio.test") => {
  server.user = { id, email, emailConfirmed: true, fullName: "Ana Ejemplo" };
};

/** A legacy (Steps 1–15) database in this browser, with a local account. */
async function legacyData(): Promise<number> {
  const db = await openLocalStore(undefined, LOCAL_DB_NAME);
  const { dataSet, files } = await samplePublication();
  await importPublication(db, dataSet, files);
  const now = "2026-11-01T09:00:00-03:00";
  const id = "0193b000-0000-4000-8000-0000000000c1";
  await db.put("profiles", { id, username: "ana.local", fullName: "", email: "", phone: "", country: "", region: "", secondaryCurrency: "USD", language: "es-AR", dateFormat: "dd/MM/yyyy", createdAt: now, updatedAt: now } as never);
  await db.put("credentials", { userId: id, verifier: await createPasswordVerifier(LOCAL_PASSWORD), updatedAt: now, failedAttempts: 0, lockedUntil: null });
  const n = await db.count("transactions");
  db.close();
  return n;
}
const dbNames = async () => (await indexedDB.databases()).map((d) => d.name);

describe("unauthenticated access and login", () => {
  it("without a session nothing financial renders and the gate sends to /entrar", async () => {
    window.history.replaceState(null, "", "/cuentas");
    app();
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/entrar?next=%2Fcuentas"));
    expect(screen.queryByText("CONTENIDO-FINANCIERO")).not.toBeInTheDocument();
    expect(cloud.calls).toEqual([]); // no data request without a session
  });

  it("valid login: Server Action, then the user's data load from the cloud and the app opens", async () => {
    render(
      <Provider>
        <Probe />
        <CloudLoginScreen />
      </Provider>,
    );
    await screen.findByRole("form", { name: "Ingresar" });
    await userEvent.type(screen.getByLabelText("Correo electrónico"), "ana@ejemplo-ficticio.test");
    await userEvent.type(screen.getByLabelText("Contraseña"), CLOUD_PASSWORD);
    await userEvent.click(screen.getByRole("button", { name: "Ingresar" }));
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveTextContent("signed-in"));
    expect(router.replace).toHaveBeenCalledWith("/");
    expect(server.calls[0]).toEqual({ action: "signIn", input: { email: "ana@ejemplo-ficticio.test", password: CLOUD_PASSWORD } });
    expect(cloud.calls.filter((c) => c.op === "load")).toEqual([{ op: "load", userId: ANA_ID }]);
    expect(cloud.calls[0]).toEqual({ op: "keys", userId: ANA_ID }); // Step 18: keys first, then data
  });

  it("invalid login: neutral message, password cleared, still signed out", async () => {
    render(
      <Provider>
        <Probe />
        <CloudLoginScreen />
      </Provider>,
    );
    await screen.findByRole("form", { name: "Ingresar" });
    await userEvent.type(screen.getByLabelText("Correo electrónico"), "ana@ejemplo-ficticio.test");
    await userEvent.type(screen.getByLabelText("Contraseña"), "incorrecta-ficticia");
    await userEvent.click(screen.getByRole("button", { name: "Ingresar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Correo o contraseña incorrectos.");
    expect(screen.getByLabelText("Contraseña")).toHaveValue("");
    expect(screen.getByTestId("probe")).toHaveTextContent("signed-out");
  });

  it("explains why the user is on the login page (expired session, verified email)", async () => {
    search.params = new URLSearchParams("motivo=expired&verificado=1");
    render(
      <Provider>
        <CloudLoginScreen />
      </Provider>,
    );
    expect(await screen.findByTestId("login-reason")).toHaveTextContent("Tu sesión terminó o expiró");
    expect(screen.getByTestId("email-verified")).toHaveTextContent("Correo verificado");
  });
});

describe("sessions, logout and the data cache", () => {
  it("a valid server session opens the app on load (persistence lives in the HttpOnly cookie)", async () => {
    signIn();
    app();
    expect(await screen.findByText("CONTENIDO-FINANCIERO")).toBeInTheDocument();
  });

  it("when the server says the session ended, the app closes, the data copy is dropped and the login explains it", async () => {
    signIn();
    window.history.replaceState(null, "", "/presupuesto");
    app();
    await screen.findByText("CONTENIDO-FINANCIERO");
    server.user = null; // expired / revoked on the server
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/entrar?next=%2Fpresupuesto&motivo=expired"));
    expect(screen.queryByText("CONTENIDO-FINANCIERO")).not.toBeInTheDocument();
    await expect(getLocalDb()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("logout ends the server session and clears the in-memory data; the data stay in the cloud", async () => {
    signIn();
    function LogoutButton() {
      const { signOut } = useAuth();
      return <button onClick={() => void signOut()}>Salir</button>;
    }
    app(<LogoutButton />);
    await screen.findByRole("button", { name: "Salir" });
    await mutate((r) => r.accounts.create({ name: "EJEMPLO-FICTICIO Caja", institution: null, accountType: "cash", currency: "ARS", initialBalance: 5_000_00, openingDate: null, status: "active" }));
    await userEvent.click(screen.getByRole("button", { name: "Salir" }));
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveTextContent("signed-out"));
    expect(server.calls.at(-1)).toEqual({ action: "signOut", input: "local" });
    await expect(getLocalDb()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(cloud.records(ANA_ID, "accounts")).toHaveLength(1);
  });

  it("a different user on the same browser never sees the previous user's data", async () => {
    signIn();
    const first = app();
    await screen.findByText("CONTENIDO-FINANCIERO");
    await mutate((r) => r.accounts.create({ name: "EJEMPLO-FICTICIO De Ana", institution: null, accountType: "cash", currency: "ARS", initialBalance: 0, openingDate: null, status: "active" }));
    first.unmount();
    await resetLocalDb();

    signIn(BRUNO_ID, "bruno@ejemplo-ficticio.test");
    app(<Protected />, BRUNO_ID);
    await screen.findByText("CONTENIDO-FINANCIERO");
    expect(await (await getLocalDb()).count("accounts")).toBe(0);
  });

  it("offline at load: a clear error with retry, no stale data shown", async () => {
    signIn();
    cloud.offline = true;
    app();
    expect(await screen.findByTestId("data-error")).toBeInTheDocument();
    expect(screen.getByText(/No se pudo contactar al servidor|Revisá tu conexión/)).toBeInTheDocument();
    expect(screen.queryByText("CONTENIDO-FINANCIERO")).not.toBeInTheDocument();
    cloud.offline = false;
    await userEvent.click(screen.getByRole("button", { name: "Volver a intentar" }));
    expect(await screen.findByText("CONTENIDO-FINANCIERO")).toBeInTheDocument();
  });
});

describe("offline use (Step 17)", () => {
  it("after a reload without connection the app opens from the encrypted cache, keeps working, and syncs when back", async () => {
    signIn();
    const first = app();
    await screen.findByText("CONTENIDO-FINANCIERO");
    await mutate((r) => r.accounts.create({ name: "EJEMPLO-FICTICIO Caja", institution: null, accountType: "cash", currency: "ARS", initialBalance: 0, openingDate: null, status: "active" }));
    await getSyncEngine()!.idle();
    first.unmount();
    await suspendDataSession(); // page reload: memory gone, encrypted queue and cache kept

    server.down = true; // the session check cannot reach the server
    cloud.offline = true;
    app();
    expect(await screen.findByText("CONTENIDO-FINANCIERO")).toBeInTheDocument();
    expect(screen.getByTestId("probe")).toHaveTextContent("signed-in:offline");
    expect(await (await getLocalDb()).count("accounts")).toBe(1);
    // Works offline: the change is queued.
    await mutate((r) => r.accounts.create({ name: "EJEMPLO-FICTICIO Offline", institution: null, accountType: "cash", currency: "ARS", initialBalance: 0, openingDate: null, status: "active" }));
    expect(cloud.records(ANA_ID, "accounts")).toHaveLength(1);

    // Connection back: the server confirms the session and the queue is sent.
    server.down = false;
    cloud.offline = false;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveTextContent(/^signed-in$/));
    await waitFor(() => expect(cloud.records(ANA_ID, "accounts")).toHaveLength(2));
  });

  it("offline, a session not confirmed for too long (or a browser that logged out) does not open", async () => {
    signIn();
    const first = app();
    await screen.findByText("CONTENIDO-FINANCIERO");
    await getSyncEngine()!.idle();
    first.unmount();
    await suspendDataSession();
    const stored = JSON.parse(window.localStorage.getItem(OFFLINE_IDENTITY_KEY)!);
    window.localStorage.setItem(OFFLINE_IDENTITY_KEY, JSON.stringify({ ...stored, verifiedAt: Date.now() - OFFLINE_GRACE_MS - 1 }));
    server.down = true;
    cloud.offline = true;
    app();
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveTextContent("signed-out:offline"));
    expect(screen.queryByText("CONTENIDO-FINANCIERO")).not.toBeInTheDocument();
  });
});

describe("legacy data migration (Step 16)", () => {
  it("detects the old local data, proves ownership, migrates, verifies and only then deletes the local copy", async () => {
    const txCount = await legacyData();
    signIn();
    app();
    expect(await screen.findByTestId("legacy-migration")).toBeInTheDocument();
    expect(cloud.calls.filter((c) => c.op !== "keys")).toEqual([]); // nothing loaded or sent before the user decides

    await userEvent.type(screen.getByLabelText("Contraseña local"), "frase-equivocada-ficticia");
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Pasar mis datos a la nube" }));
    expect(await screen.findByText("Usuario o contraseña incorrectos.")).toBeInTheDocument();
    expect(cloud.records(ANA_ID, "transactions")).toHaveLength(0);

    await userEvent.type(screen.getByLabelText("Contraseña local"), LOCAL_PASSWORD);
    await userEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("CONTENIDO-FINANCIERO")).toBeInTheDocument();
    expect(cloud.records(ANA_ID, "transactions")).toHaveLength(txCount);
    expect(await dbNames()).not.toContain(LOCAL_DB_NAME);
    expect(readMigrationStatus(ANA_ID)?.sources).toEqual([LOCAL_DB_NAME]);
    expect(await (await getLocalDb()).count("transactions")).toBe(txCount); // the app reads the cloud copy
  });

  it("a failed transfer keeps the local data, explains it, and the retry creates no duplicates", async () => {
    const txCount = await legacyData();
    signIn();
    app();
    await screen.findByTestId("legacy-migration");
    cloud.failNext = { code: "network", on: "fetch" }; // fails during verification, after the upload
    await userEvent.type(screen.getByLabelText("Contraseña local"), LOCAL_PASSWORD);
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Pasar mis datos a la nube" }));
    expect(await screen.findByText(/No se pudo contactar al servidor/)).toBeInTheDocument();
    expect(await dbNames()).toContain(LOCAL_DB_NAME);

    await userEvent.type(screen.getByLabelText("Contraseña local"), LOCAL_PASSWORD);
    await userEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("CONTENIDO-FINANCIERO")).toBeInTheDocument();
    expect(cloud.records(ANA_ID, "transactions")).toHaveLength(txCount);
  });

  it("'these data are not mine' leaves them untouched and continues with an empty account", async () => {
    await legacyData();
    signIn();
    app();
    await screen.findByTestId("legacy-migration");
    await userEvent.click(screen.getByRole("button", { name: "Estos datos no son míos" }));
    expect(await screen.findByText("CONTENIDO-FINANCIERO")).toBeInTheDocument();
    expect(await dbNames()).toContain(LOCAL_DB_NAME);
    expect(cloud.records(ANA_ID, "transactions")).toHaveLength(0);
  });
});

describe("registration and recovery screens", () => {
  it("register → 'check your inbox' (the address stays in this tab, not in the URL)", async () => {
    render(
      <Provider>
        <CloudRegisterScreen />
      </Provider>,
    );
    await screen.findByRole("form", { name: "Crear tu cuenta" });
    await userEvent.type(screen.getByLabelText("Correo electrónico"), "nueva@ejemplo-ficticio.test");
    await userEvent.type(screen.getByLabelText("Contraseña"), "corta");
    await userEvent.type(screen.getByLabelText("Repetir contraseña"), "corta");
    await userEvent.click(screen.getByRole("button", { name: "Crear cuenta" }));
    expect(await screen.findByText(/Al menos 10 caracteres/, { selector: "p.text-alert-text" })).toBeInTheDocument();
    expect(server.calls).toEqual([]); // validated before calling the server

    await userEvent.clear(screen.getByLabelText("Contraseña"));
    await userEvent.clear(screen.getByLabelText("Repetir contraseña"));
    await userEvent.type(screen.getByLabelText("Contraseña"), CLOUD_PASSWORD);
    await userEvent.type(screen.getByLabelText("Repetir contraseña"), CLOUD_PASSWORD);
    await userEvent.click(screen.getByRole("button", { name: "Crear cuenta" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/verificar"));
    expect(window.sessionStorage.getItem(PENDING_EMAIL_KEY)).toBe("nueva@ejemplo-ficticio.test");
  });

  it("recovery always shows the same confirmation", async () => {
    render(
      <Provider>
        <RecoverScreen />
      </Provider>,
    );
    await userEvent.type(await screen.findByLabelText("Correo electrónico"), "nadie@ejemplo-ficticio.test");
    await userEvent.click(screen.getByRole("button", { name: "Enviar enlace" }));
    expect(await screen.findByTestId("recover-sent")).toHaveTextContent("Si existe una cuenta con ese correo");
  });
});

describe("profile", () => {
  it("shows the account email read-only and saves the profile to the cloud", async () => {
    signIn();
    app(<ProfilePage />);
    expect(await screen.findByTestId("profile-account-email")).toHaveValue("ana@ejemplo-ficticio.test");
    expect(screen.getByTestId("profile-account-email")).toHaveAttribute("readonly");
    await userEvent.clear(screen.getByLabelText("Nombre completo"));
    await userEvent.type(screen.getByLabelText("Nombre completo"), "Ana Nube");
    await userEvent.click(screen.getByRole("button", { name: "Guardar perfil" }));
    await waitFor(() => expect(cloud.user(ANA_ID).profile.fullName).toBe("Ana Nube"));
  });
});

describe("no credentials or financial data on the device", () => {
  it("after login, migration and logout no password, token or financial record is in Web Storage or IndexedDB", async () => {
    await legacyData();
    signIn();
    function LogoutButton() {
      const { signOut } = useAuth();
      return <button onClick={() => void signOut()}>Salir</button>;
    }
    app(<LogoutButton />);
    await userEvent.type(await screen.findByLabelText("Contraseña local"), LOCAL_PASSWORD);
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Pasar mis datos a la nube" }));
    await userEvent.click(await screen.findByRole("button", { name: "Salir" }));
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveTextContent("signed-out"));
    const storages = JSON.stringify({ ...window.localStorage }) + JSON.stringify({ ...window.sessionStorage });
    for (const secret of [CLOUD_PASSWORD, LOCAL_PASSWORD]) expect(storages).not.toContain(secret);
    expect(storages).not.toMatch(/access_token|refresh_token|eyJhbGci|EJEMPLO-FICTICIO/);
    // The legacy database was removed after verification. Only the Step 17 sync layer remains,
    // and nothing in it is readable: no value, description or name in clear.
    expect(await dbNames()).toEqual([SYNC_DB_NAME]);
    const raw = await rawIndexedDbText();
    for (const secret of ["EJEMPLO-FICTICIO", CLOUD_PASSWORD, LOCAL_PASSWORD, "amount", "description"]) expect(raw).not.toContain(secret);
  });
});
