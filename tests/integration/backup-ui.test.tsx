import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as AuthState from "@/features/auth/auth-state";
import { ENTITY_NAMES } from "@/domain/schemas";
import { BackupPanel } from "@/features/settings/backup-panel";
import { mutate } from "@/hooks/use-local-data";
import { getSyncEngine, refreshDataSession } from "@/services/cloud/data-session";
import type { Input } from "@/services/repositories/repositories";
import { testCloud, TEST_USER_ID } from "../helpers/fake-cloud";

/**
 * Step 19 — Configuración → Respaldo y exportación: download, CSV, and the restore flow with
 * validation feedback, preview, conflicts, confirmation, progress and the report. Fictitious data.
 */
vi.mock("@/features/auth/auth-state", async (importOriginal) => ({
  ...(await importOriginal<typeof AuthState>()),
  useAuth: () => ({ status: "signed-in", identity: { userId: TEST_USER_ID, email: "e@ejemplo-ficticio.test", emailConfirmed: true } }),
}));

const account = (name: string): Input<"accounts"> => ({ name, institution: null, accountType: "cash", currency: "ARS", initialBalance: 100_00, openingDate: null, status: "active" });
let downloads: { name: string; blob: Blob }[] = [];
beforeEach(() => {
  downloads = [];
  let lastBlob: Blob | null = null;
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (blob: Blob) => ((lastBlob = blob), "blob:ejemplo"), revokeObjectURL: () => undefined }));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ name: this.download, blob: lastBlob! });
  });
});
afterEach(() => vi.restoreAllMocks());

async function wipeServer() {
  const u = testCloud().user(TEST_USER_ID);
  const owners = (testCloud() as unknown as { owners: Map<string, string> }).owners;
  for (const e of ENTITY_NAMES) {
    for (const id of u.tables[e].keys()) owners.delete(id);
    u.tables[e].clear();
    u.plain[e].clear();
  }
  await refreshDataSession();
}
async function downloadBackup(u: ReturnType<typeof userEvent.setup>) {
  await u.click(screen.getByRole("button", { name: "Descargar respaldo" }));
  await waitFor(() => expect(screen.getByTestId("backup-message")).toHaveTextContent("Respaldo descargado"));
  const file = downloads.at(-1)!;
  return { name: file.name, text: await file.blob.text() };
}
const upload = (u: ReturnType<typeof userEvent.setup>, text: string, name = "aureon-respaldo.json") =>
  u.upload(screen.getByTestId("restore-file"), new File([text], name, { type: "application/json" }));

describe("Respaldo y exportación", () => {
  it("downloads an encrypted JSON backup and a CSV", async () => {
    const u = userEvent.setup();
    await mutate((r) => r.accounts.create(account("EJEMPLO-FICTICIO Caja")));
    render(<BackupPanel />);
    const backup = await downloadBackup(u);
    expect(backup.name).toMatch(/^aureon-respaldo-\d{4}-\d{2}-\d{2}\.json$/);
    expect(backup.text).toContain('"format": "aureon.backup"');
    expect(backup.text).not.toContain("EJEMPLO-FICTICIO Caja"); // sealed
    await u.click(within(screen.getByTestId("csv-exports")).getByRole("button", { name: "Cuentas" }));
    await waitFor(() => expect(screen.getByTestId("backup-message")).toHaveTextContent("Cuentas: 1 fila exportadas."));
    const csv = downloads.at(-1)!;
    expect(csv.name).toMatch(/^aureon-cuentas-.*\.csv$/);
    expect(await csv.blob.text()).toContain("EJEMPLO-FICTICIO Caja"); // CSV is plaintext (warned)
    expect(screen.getByText("Los archivos CSV no van cifrados: guardalos en un lugar seguro.")).toBeInTheDocument();
  });

  it("restores after data loss: verified file, preview, confirmation, progress and verified report", async () => {
    const u = userEvent.setup();
    await mutate((r) => r.accounts.create(account("EJEMPLO-FICTICIO Caja")));
    await mutate((r) => r.accounts.create(account("EJEMPLO-FICTICIO Banco")));
    await getSyncEngine()!.idle();
    render(<BackupPanel />);
    const { text } = await downloadBackup(u);
    await wipeServer();
    await upload(u, text);
    expect(await screen.findByTestId("restore-valid")).toHaveTextContent("Integridad y cifrado verificados");
    expect(screen.getByTestId("restore-total-insert")).toHaveTextContent("2");
    expect(screen.getByText("Tus preferencias y tu perfil no se modifican.")).toBeInTheDocument();
    await u.click(within(screen.getByTestId("restore-preview")).getByRole("button", { name: "Restaurar" }));
    const dialog = await screen.findByRole("alertdialog", { name: "¿Restaurar este respaldo?" });
    expect(dialog).toHaveTextContent("Se agregan 2 registros. No se borra nada.");
    await u.click(within(dialog).getByRole("button", { name: "Restaurar" }));
    const report = await screen.findByTestId("restore-report");
    expect(report).toHaveTextContent("Restauración completa");
    expect(screen.getByTestId("restore-report-imported")).toHaveTextContent("2");
    expect(screen.getByTestId("restore-report-verified")).toHaveTextContent("2");
    expect(testCloud().records(TEST_USER_ID, "accounts").map((a) => a.name).sort()).toEqual(["EJEMPLO-FICTICIO Banco", "EJEMPLO-FICTICIO Caja"]);
  });

  it("reports conflicts and keeps the current version unless the user chooses otherwise", async () => {
    const u = userEvent.setup();
    const created = await mutate((r) => r.accounts.create(account("EJEMPLO-FICTICIO Caja")));
    render(<BackupPanel />);
    const { text } = await downloadBackup(u);
    await mutate((r) => r.accounts.update(created.id, { name: "EJEMPLO-FICTICIO Caja chica" }, created.rev));
    await upload(u, text);
    const conflicts = await screen.findByTestId("restore-conflicts");
    expect(conflicts).toHaveTextContent("Cuentas: EJEMPLO-FICTICIO Caja chica (el actual es más reciente)");
    expect(screen.getByTestId("restore-total-conflicts")).toHaveTextContent("1");
    expect(within(screen.getByTestId("restore-preview")).getByRole("button", { name: "Restaurar" })).toBeDisabled(); // nothing to do by default
    await u.click(within(conflicts).getByRole("checkbox"));
    await u.click(within(screen.getByTestId("restore-preview")).getByRole("button", { name: "Restaurar" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("y se reemplazan 1");
    await u.click(within(dialog).getByRole("button", { name: "Restaurar" }));
    expect(await screen.findByTestId("restore-report-replaced")).toHaveTextContent("1");
    expect(testCloud().records(TEST_USER_ID, "accounts")[0]).toMatchObject({ name: "EJEMPLO-FICTICIO Caja" });
  });

  it("explains invalid, corrupted and foreign files and changes nothing", async () => {
    const u = userEvent.setup();
    await mutate((r) => r.accounts.create(account("EJEMPLO-FICTICIO Caja")));
    render(<BackupPanel />);
    const { text } = await downloadBackup(u);
    await upload(u, "esto no es json");
    expect(await screen.findByTestId("restore-error")).toHaveTextContent("no es un JSON válido");
    await upload(u, JSON.stringify({ format: "otra-app" }));
    await waitFor(() => expect(screen.getByTestId("restore-error")).toHaveTextContent("no es un respaldo de AUREON"));
    const corrupted = JSON.parse(text);
    corrupted.data.records.accounts[0].initialBalance = 1;
    await upload(u, JSON.stringify(corrupted));
    await waitFor(() => expect(screen.getByTestId("restore-error")).toHaveTextContent("El respaldo está dañado"));
    const foreign = JSON.parse(text);
    foreign.owner.userId = "0193b000-0000-4000-8000-0000000000ff";
    await upload(u, JSON.stringify(foreign));
    // An edited owner breaks the checksum first (an intact foreign backup: "otra cuenta", see backup-restore.test.ts).
    await waitFor(() => expect(screen.getByTestId("restore-error")).toHaveTextContent("El respaldo está dañado"));
    await upload(u, JSON.stringify({ ...JSON.parse(text), formatVersion: 9 }));
    await waitFor(() => expect(screen.getByTestId("restore-error")).toHaveTextContent("versión que esta app no puede leer"));
    expect(testCloud().records(TEST_USER_ID, "accounts")).toHaveLength(1);
  });
});
