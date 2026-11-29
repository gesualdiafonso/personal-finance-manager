import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SyncStatus } from "@/components/layout/sync-status";
import type * as AuthState from "@/features/auth/auth-state";
import { LocalDataPanel } from "@/features/settings/local-data-panel";
import { mutate } from "@/hooks/use-local-data";
import { getSyncEngine } from "@/services/cloud/data-session";
import type { Input } from "@/services/repositories/repositories";
import { testCloud, TEST_USER_ID } from "../helpers/fake-cloud";

/**
 * Step 17 — synchronization in the interface: the discreet status indicator and the
 * Configuración panel (manual sync, failed changes, conflicts). Fictitious data.
 */
vi.mock("@/features/auth/auth-state", async (importOriginal) => ({
  ...(await importOriginal<typeof AuthState>()),
  useAuth: () => ({ identity: { userId: TEST_USER_ID, email: "e@ejemplo-ficticio.test", emailConfirmed: true } }),
}));

const account: Input<"accounts"> = { name: "EJEMPLO-FICTICIO Caja", institution: null, accountType: "cash", currency: "ARS", initialBalance: 100_00, openingDate: null, status: "active" };
const engine = () => getSyncEngine()!;

describe("status indicator", () => {
  it("shows synced, then offline with pending changes, then synced again after 'Sincronizar ahora'", async () => {
    render(<SyncStatus />);
    const status = await screen.findByTestId("sync-status");
    await waitFor(() => expect(status).toHaveAttribute("data-state", "synced"));
    expect(screen.getByTestId("sync-label")).toHaveTextContent("Sincronizado");

    testCloud().offline = true;
    await mutate((r) => r.accounts.create(account));
    await waitFor(() => expect(screen.getByTestId("sync-label")).toHaveTextContent("Sin conexión · 1 cambio pendiente"));
    expect(status).toHaveAttribute("data-state", "offline");

    testCloud().offline = false;
    await userEvent.click(screen.getByRole("button", { name: "Sincronizar ahora" }));
    await waitFor(() => expect(status).toHaveAttribute("data-state", "synced"));
    expect(testCloud().records(TEST_USER_ID, "accounts")).toHaveLength(1);
  });

  it("the compact variant (phones) is a single labelled button that syncs", async () => {
    render(<SyncStatus compact />);
    const button = await screen.findByRole("button", { name: /Sincronizado\. Sincronizar ahora/ });
    await userEvent.click(button);
    await waitFor(() => expect(testCloud().calls.some((c) => c.op === "pull")).toBe(true));
  });
});

describe("Configuración → Datos en la nube", () => {
  it("shows the encryption note, pending count and failed changes with retry", async () => {
    testCloud().offline = true;
    await mutate((r) => r.accounts.create(account));
    testCloud().offline = false;
    testCloud().failNext = { code: "rejected", on: "push" };
    await engine().sync("manual");
    render(<LocalDataPanel />);
    expect(screen.getByTestId("sync-encryption-note")).toHaveTextContent("no contra alguien que use este navegador con tu sesión abierta");
    const failed = await screen.findByTestId("sync-failed");
    expect(failed).toHaveTextContent("Un cambio no se pudo guardar en la nube");
    await userEvent.click(within(failed).getByRole("button", { name: "Reintentar" }));
    await waitFor(() => expect(screen.queryByTestId("sync-failed")).not.toBeInTheDocument());
    await waitFor(() => expect(testCloud().records(TEST_USER_ID, "accounts")).toHaveLength(1));
  });

  it("a conflict shows both versions; 'Conservar mi versión' applies mine on top of the cloud's", async () => {
    const created = await mutate((r) => r.accounts.create(account));
    testCloud().offline = true;
    await mutate((r) => r.accounts.update(created.id, { name: "EJEMPLO-FICTICIO Mía" }, created.rev));
    testCloud().offline = false;
    await testCloud().remoteUpdate(TEST_USER_ID, "accounts", created.id, { name: "EJEMPLO-FICTICIO Del teléfono" });
    await engine().sync("manual");
    render(<LocalDataPanel />);
    const conflict = await screen.findByTestId("sync-conflict");
    expect(conflict).toHaveTextContent("Tu versión");
    expect(conflict).toHaveTextContent("EJEMPLO-FICTICIO Mía");
    expect(conflict).toHaveTextContent("EJEMPLO-FICTICIO Del teléfono");
    await userEvent.click(within(conflict).getByRole("button", { name: "Conservar mi versión" }));
    await waitFor(() => expect(screen.queryByTestId("sync-conflict")).not.toBeInTheDocument());
    await waitFor(() => expect(testCloud().records(TEST_USER_ID, "accounts")[0]).toMatchObject({ name: "EJEMPLO-FICTICIO Mía", rev: 3 }));
  });

  it("'Usar la de la nube' keeps the cloud's version", async () => {
    const created = await mutate((r) => r.accounts.create(account));
    testCloud().offline = true;
    await mutate((r) => r.accounts.update(created.id, { name: "EJEMPLO-FICTICIO Mía" }, created.rev));
    testCloud().offline = false;
    await testCloud().remoteUpdate(TEST_USER_ID, "accounts", created.id, { name: "EJEMPLO-FICTICIO Nube" });
    await engine().sync("manual");
    render(<LocalDataPanel />);
    const conflict = await screen.findByTestId("sync-conflict");
    await userEvent.click(within(conflict).getByRole("button", { name: "Usar la de la nube" }));
    await waitFor(() => expect(screen.queryByTestId("sync-conflict")).not.toBeInTheDocument());
    expect(testCloud().records(TEST_USER_ID, "accounts")[0]).toMatchObject({ name: "EJEMPLO-FICTICIO Nube", rev: 2 });
  });
});
