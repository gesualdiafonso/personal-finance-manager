import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { Recurrence } from "@/domain/schemas";
import { addDays, monthlyEquivalent, recurrenceStatus } from "@/features/recurrences/data";
import { parseRecurrenceForm } from "@/features/recurrences/recurrence-form";
import { RecurrencesPage } from "@/features/recurrences/recurrences-page";
import { getLocalDb, mutate } from "@/hooks/use-local-data";
import { toLocalDate, type LocalDate } from "@/lib/formatting/date";
import { getSyncEngine } from "@/services/cloud/data-session";
import { isSealed } from "@/services/crypto/field-envelope";
import type { Input } from "@/services/repositories/repositories";
import { TEST_USER_ID, type FakeCloud } from "../helpers/fake-cloud";

/** Recurrencias through the real interface, repositories and data layer (FakeCloud). Fictitious data only. */
const user = () => userEvent.setup();
const today = () => toLocalDate(new Date());
const shift = (days: number) => addDays(today(), days) as LocalDate;
const cloud = () => (globalThis as { __cloud?: FakeCloud }).__cloud!;

async function openPage() {
  const view = render(<RecurrencesPage />);
  await waitFor(() => expect(screen.queryByTestId("recurrences-loading")).not.toBeInTheDocument());
  return view;
}
async function addAccount(name: string, currency: "ARS" | "USD" = "ARS") {
  return mutate((r) => r.accounts.create({ name, institution: null, accountType: "checking", currency, initialBalance: 0, openingDate: null, status: "active" }));
}
async function addRecurrence(accountId: string, over: Partial<Input<"recurrences">> = {}) {
  return mutate((r) =>
    r.recurrences.create({
      description: "EJEMPLO-FICTICIO Alquiler",
      amount: 30_000_000,
      currency: "ARS",
      type: "expense",
      frequency: "monthly",
      startDate: today(),
      endDate: null,
      categoryId: null,
      accountId,
      isActive: true,
      cancelledAt: null,
      notes: null,
      ...over,
    }),
  );
}
const rowFor = (text: string) => screen.getAllByTestId("recurrence-row").find((r) => within(r).queryByText(text))!;
const stored = async () => (await (await getLocalDb()).getAll("recurrences")) as Recurrence[];

describe("Recurrencias page", () => {
  it("asks for an account first when there is none", async () => {
    await openPage();
    expect(screen.getByTestId("recurrences-empty")).toHaveTextContent("Primero crea una cuenta");
    expect(screen.getByRole("link", { name: "Ir a Cuentas" })).toHaveAttribute("href", "/cuentas");
  });

  it("creates the first recurrence (frequency, dates, amount, currency, category) through the data layer", async () => {
    const u = user();
    const account = await addAccount("EJEMPLO-FICTICIO Banco");
    await openPage();
    expect(screen.getByTestId("recurrences-empty")).toHaveTextContent("Todavía no hay recurrencias");
    await u.click(screen.getByRole("button", { name: "Registrar la primera" }));
    const form = await screen.findByRole("form", { name: "Nueva recurrencia" });
    await u.click(within(form).getByRole("radio", { name: "Ingreso" }));
    await u.type(within(form).getByLabelText("Descripción"), "EJEMPLO-FICTICIO Sueldo");
    await u.type(within(form).getByLabelText("Importe"), "1.500.000");
    await u.selectOptions(within(form).getByLabelText("Frecuencia"), "Cada 2 semanas");
    await u.clear(within(form).getByLabelText("Primera fecha"));
    await u.type(within(form).getByLabelText("Primera fecha"), shift(2));
    await u.type(within(form).getByLabelText("Última fecha"), shift(200));
    await u.selectOptions(within(form).getByLabelText("Cuenta"), "EJEMPLO-FICTICIO Banco");
    await u.selectOptions(within(form).getByLabelText("Categoría"), await within(form).findByRole("option", { name: "Sueldo" }));
    expect(within(form).queryByRole("option", { name: "Alimentación" })).not.toBeInTheDocument(); // only income categories
    await u.click(within(form).getByRole("button", { name: "Guardar recurrencia" }));
    expect(await screen.findByTestId("feedback")).toHaveTextContent("Recurrencia registrada.");
    await waitFor(() => expect(screen.getByTestId("recurrences-active")).toHaveTextContent("EJEMPLO-FICTICIO Sueldo"));
    const row = rowFor("EJEMPLO-FICTICIO Sueldo");
    expect(row).toHaveTextContent("Activa");
    expect(row).toHaveTextContent("en 2 días");
    expect(row).toHaveTextContent("Cada 2 semanas");
    const [rec] = await stored();
    expect(rec).toMatchObject({ type: "income", amount: 150_000_000, currency: "ARS", frequency: "biweekly", startDate: shift(2), endDate: shift(200), accountId: account.id, isActive: true });
    expect(rec!.categoryId).not.toBeNull();
    // Persisted through the sync engine: the cloud holds it, encrypted (Step 18).
    await getSyncEngine()!.idle();
    const raw = cloud().rawRecords(TEST_USER_ID, "recurrences");
    expect(raw).toHaveLength(1);
    expect(isSealed(raw[0]!.description)).toBe(true);
    // Indicators: monthly income equivalent (26/12 per month) and the next 30 days
    expect(screen.getByTestId("recurrences-monthly-income")).toBeInTheDocument();
    expect(screen.getByTestId("recurrences-upcoming")).toHaveTextContent("EJEMPLO-FICTICIO Sueldo");
  });

  it("validates in Spanish and keeps what was typed (no record written)", async () => {
    const u = user();
    await addAccount("EJEMPLO-FICTICIO Banco");
    await openPage();
    await u.click(screen.getByRole("button", { name: "Registrar la primera" }));
    const form = await screen.findByRole("form", { name: "Nueva recurrencia" });
    await u.type(within(form).getByLabelText("Importe"), "0");
    await u.click(within(form).getByRole("button", { name: "Guardar recurrencia" }));
    expect(within(form).getByText("Escribe una descripción.")).toBeInTheDocument();
    expect(within(form).getByText("El importe tiene que ser mayor que 0.")).toBeInTheDocument();
    expect(within(form).getByText("Elige la cuenta.")).toBeInTheDocument();
    expect(within(form).getByLabelText("Importe")).toHaveValue("0");
    // Fields fixed, but the last date before the first one
    await u.type(within(form).getByLabelText("Descripción"), "EJEMPLO-FICTICIO Gimnasio");
    await u.clear(within(form).getByLabelText("Importe"));
    await u.type(within(form).getByLabelText("Importe"), "25.000");
    await u.selectOptions(within(form).getByLabelText("Cuenta"), "EJEMPLO-FICTICIO Banco");
    await u.type(within(form).getByLabelText("Última fecha"), shift(-10));
    await u.click(within(form).getByRole("button", { name: "Guardar recurrencia" }));
    expect(await within(form).findByText("La última fecha no puede ser anterior a la primera.")).toBeInTheDocument();
    expect(within(form).getByLabelText("Descripción")).toHaveValue("EJEMPLO-FICTICIO Gimnasio");
    expect(await stored()).toHaveLength(0);
  });

  it("shows details with the next occurrences, edits, pauses and resumes", async () => {
    const u = user();
    const account = await addAccount("EJEMPLO-FICTICIO Banco");
    await addRecurrence(account.id, { startDate: shift(-40), frequency: "monthly" });
    await openPage();
    await u.click(rowFor("EJEMPLO-FICTICIO Alquiler"));
    const detail = await screen.findByTestId("recurrence-detail-view");
    expect(within(detail).getByTestId("recurrence-detail-next")).not.toHaveTextContent("Sin próximas fechas");
    expect(within(detail).getByTestId("recurrence-upcoming").querySelectorAll("li")).toHaveLength(6);

    await u.click(within(detail).getByRole("button", { name: "Editar" }));
    const form = await screen.findByRole("form", { name: "Editar recurrencia" });
    await u.clear(within(form).getByLabelText("Descripción"));
    await u.type(within(form).getByLabelText("Descripción"), "EJEMPLO-FICTICIO Alquiler depto");
    await u.selectOptions(within(form).getByLabelText("Frecuencia"), "Cada 3 meses");
    await u.click(within(form).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(screen.getByTestId("recurrence-detail-view")).toHaveTextContent("EJEMPLO-FICTICIO Alquiler depto"));
    expect((await stored())[0]).toMatchObject({ description: "EJEMPLO-FICTICIO Alquiler depto", frequency: "quarterly", rev: 2 });

    await u.click(within(screen.getByTestId("recurrence-detail-view")).getByRole("button", { name: "Pausar" }));
    await waitFor(() => expect(screen.getByTestId("recurrence-detail-view")).toHaveTextContent("Pausada"));
    expect(screen.getByTestId("recurrence-detail-next")).toHaveTextContent("Sin próximas fechas");
    expect((await stored())[0]!.isActive).toBe(false);
    await waitFor(() => expect(screen.getByTestId("recurrences-paused")).toHaveTextContent("EJEMPLO-FICTICIO Alquiler depto"));

    await u.click(within(screen.getByTestId("recurrence-detail-view")).getByRole("button", { name: "Reanudar" }));
    await waitFor(() => expect(screen.getByTestId("recurrence-detail-view")).toHaveTextContent("Activa"));
    expect((await stored())[0]!.isActive).toBe(true);
  });

  it("deletes a recurrence that generated nothing", async () => {
    const u = user();
    const account = await addAccount("EJEMPLO-FICTICIO Banco");
    await addRecurrence(account.id);
    await openPage();
    await u.click(rowFor("EJEMPLO-FICTICIO Alquiler"));
    await u.click(within(await screen.findByTestId("recurrence-detail-view")).getByRole("button", { name: "Eliminar" }));
    const dialog = await screen.findByRole("alertdialog", { name: "¿Eliminar esta recurrencia?" });
    await u.click(within(dialog).getByRole("button", { name: "Eliminar" }));
    expect(await screen.findByTestId("feedback")).toHaveTextContent("Recurrencia eliminada.");
    await waitFor(() => expect(screen.getByTestId("recurrences-empty")).toBeInTheDocument());
    const all = (await (await getLocalDb()).getAll("recurrences", { includeDeleted: true } as never)) as Recurrence[];
    expect(all.every((r) => r.deletedAt !== null)).toBe(true); // a tombstone, never a removal
  });

  it("a recurrence with generated bills cannot be deleted, only cancelled (final)", async () => {
    const u = user();
    const account = await addAccount("EJEMPLO-FICTICIO Banco");
    const rec = await addRecurrence(account.id);
    await mutate((r) =>
      r.bills.create({ name: "EJEMPLO-FICTICIO Alquiler", description: null, categoryId: null, amount: 30_000_000, currency: "ARS", dueDate: today(), accountId: null, status: "pending", notes: null, recurrenceId: rec.id, occurrenceDate: today() }),
    );
    await openPage();
    await u.click(rowFor("EJEMPLO-FICTICIO Alquiler"));
    const detail = await screen.findByTestId("recurrence-detail-view");
    expect(within(detail).queryByRole("button", { name: "Eliminar" })).not.toBeInTheDocument();
    await u.click(within(detail).getByRole("button", { name: "Cancelar recurrencia" }));
    const dialog = await screen.findByRole("alertdialog", { name: "¿Cancelar esta recurrencia?" });
    await u.click(within(dialog).getByRole("button", { name: "Cancelar recurrencia" }));
    expect(await screen.findByTestId("feedback")).toHaveTextContent("Recurrencia cancelada.");
    await waitFor(() => expect(screen.getByTestId("recurrences-closed")).toHaveTextContent("Cancelada"));
    const [r] = await stored();
    expect(r).toMatchObject({ isActive: false });
    expect(r!.cancelledAt).not.toBeNull();
    await u.click(rowFor("EJEMPLO-FICTICIO Alquiler"));
    const after = await screen.findByTestId("recurrence-detail-view");
    expect(within(after).queryByRole("button", { name: "Reanudar" })).not.toBeInTheDocument();
    expect(within(after).queryByRole("button", { name: "Editar" })).not.toBeInTheDocument();
  });

  it("shows the error state with a retry when loading fails", async () => {
    const db = await getLocalDb();
    const original = db.transaction.bind(db);
    let fail = true;
    (db as { transaction: unknown }).transaction = ((...args: Parameters<typeof original>) => {
      if (fail) throw new Error("EJEMPLO fallo");
      return original(...args);
    }) as typeof original;
    render(<RecurrencesPage />);
    expect(await screen.findByTestId("recurrences-error")).toHaveTextContent("No se pudieron cargar las recurrencias");
    fail = false;
    await user().click(screen.getByRole("button", { name: "Reintentar" }));
    await waitFor(() => expect(screen.getByTestId("recurrences-empty")).toBeInTheDocument());
    (db as { transaction: unknown }).transaction = original;
  });
});

describe("recurrence rules used by the page", () => {
  const base = { startDate: "2026-01-31", endDate: null, isActive: true, cancelledAt: null, deletedAt: null, frequency: "monthly" } as unknown as Recurrence;
  it("derives the status from cancelledAt, endDate and isActive", () => {
    expect(recurrenceStatus(base, "2026-11-29")).toBe("active");
    expect(recurrenceStatus({ ...base, isActive: false }, "2026-11-29")).toBe("paused");
    expect(recurrenceStatus({ ...base, endDate: "2026-06-30" as LocalDate }, "2026-11-29")).toBe("ended");
    expect(recurrenceStatus({ ...base, isActive: false, cancelledAt: "2026-11-01T10:00:00-03:00" }, "2026-11-29")).toBe("cancelled");
  });
  it("monthly equivalent per frequency", () => {
    expect(monthlyEquivalent(1200, "monthly")).toBe(1200);
    expect(monthlyEquivalent(1200, "yearly")).toBe(100);
    expect(monthlyEquivalent(1200, "quarterly")).toBe(400);
    expect(monthlyEquivalent(1200, "weekly")).toBe(5200);
    expect(monthlyEquivalent(1200, "biweekly")).toBe(2600);
  });
  it("the form refuses an account of another currency and a category of the other type", () => {
    const usd = { id: "a-usd", currency: "USD" } as never;
    const cat = { id: "c-exp", type: "expense" } as never;
    const r = parseRecurrenceForm(
      { type: "income", description: "EJEMPLO", amount: "100", currency: "ARS", frequency: "monthly", startDate: "2026-11-29", endDate: "", categoryId: "c-exp", accountId: "a-usd", notes: "" },
      [usd],
      [cat],
    );
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors).toMatchObject({ accountId: "La cuenta elegida es de otra moneda.", categoryId: "La categoría no corresponde al tipo elegido." });
  });
});
