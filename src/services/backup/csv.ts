import { minorDigitsOf, type CurrencyCode } from "@/domain/currency";
import { nextOccurrence } from "@/domain/rules/recurrence";
import type { Account, Bill, Budget, Card, Category, EntityName, Goal, GoalContribution, Recurrence, Transaction } from "@/domain/schemas";
import { toLocalDate } from "@/lib/formatting/date";
import type { MemoryDb } from "@/services/storage/memory-db";

/**
 * Step 19 — CSV exports for reporting and portability (NOT a restorable backup).
 *
 * Spreadsheet conventions (es-AR): UTF-8 with BOM (Excel detects the encoding), ";" as the
 * separator and "," as the decimal mark, no thousands separator, dates as ISO YYYY-MM-DD,
 * CRLF line ends, RFC 4180 quoting. Column names are lowercase snake_case without accents and
 * the same across files (id, moneda, importe, categoria, cuenta…). Amounts are in major units
 * with the currency's own decimals. Text cells that a spreadsheet would run as a formula
 * (starting with = + - @, tab or CR) get a leading apostrophe (CSV injection).
 *
 * CSV files are PLAINTEXT: the decrypted texts of the user's own data, for the user. The
 * interface says so before downloading. Soft-deleted rows are left out.
 */
export const CSV_SEPARATOR = ";";
const BOM = "﻿";
const FORMULA_START = /^[=+\-@\t\r]/;

export type CsvValue = string | number | boolean | null | undefined;

/** One cell: text is protected against formulas and quoted when needed; numbers are not. */
export function csvCell(value: CsvValue, kind: "text" | "raw" = "text"): string {
  if (value === null || value === undefined) return "";
  let s = typeof value === "boolean" ? (value ? "si" : "no") : String(value);
  if (kind === "text" && FORMULA_START.test(s)) s = `'${s}`;
  return /[";\r\n]/.test(s) || s !== s.trim() ? `"${s.replaceAll('"', '""')}"` : s;
}

/** Minor units → "1234,56" (decimal comma, no grouping, currency decimals). */
export function csvAmount(minor: number | null | undefined, currency: CurrencyCode): string {
  if (minor === null || minor === undefined) return "";
  const digits = minorDigitsOf(currency);
  const negative = minor < 0;
  const abs = Math.abs(minor);
  const units = Math.floor(abs / 10 ** digits);
  const cents = digits > 0 ? `,${String(abs % 10 ** digits).padStart(digits, "0")}` : "";
  return `${negative ? "-" : ""}${units}${cents}`;
}

export interface CsvColumn<T> {
  name: string;
  value: (row: T) => CsvValue;
  kind?: "text" | "raw";
}

export function toCsv<T>(columns: CsvColumn<T>[], rows: readonly T[]): string {
  const lines = [columns.map((c) => csvCell(c.name)).join(CSV_SEPARATOR)];
  for (const row of rows) lines.push(columns.map((c) => csvCell(c.value(row), c.kind ?? "text")).join(CSV_SEPARATOR));
  return BOM + lines.join("\r\n") + "\r\n";
}

export const CSV_EXPORTS = ["transacciones", "cuentas", "categorias", "recurrencias", "cuentas_domesticas", "presupuestos", "metas", "aportes_metas"] as const;
export type CsvExport = (typeof CSV_EXPORTS)[number];

export interface CsvFile {
  name: CsvExport;
  fileName: string;
  content: string;
  rows: number;
}

type Lookups = { accounts: Map<string, Account>; categories: Map<string, Category>; cards: Map<string, Card>; goals: Map<string, Goal> };
const live = <T extends { deletedAt: string | null }>(rows: T[]) => rows.filter((r) => r.deletedAt === null);
const date = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : null);
const raw = "raw" as const;

function categoryName(id: string | null, l: Lookups): string | null {
  if (!id) return null;
  const c = l.categories.get(id);
  if (!c) return null;
  const parent = c.parentId ? l.categories.get(c.parentId) : undefined;
  return parent ? `${parent.name} > ${c.name}` : c.name;
}
const accountName = (id: string | null, l: Lookups) => (id ? (l.accounts.get(id)?.name ?? null) : null);

async function readAll(db: MemoryDb) {
  const get = async <T,>(e: EntityName) => (await db.getAll(e)) as T[];
  const [accounts, categories, cards, recurrences, bills, transactions, budgets, goals, goalContributions] = await Promise.all([
    get<Account>("accounts"),
    get<Category>("categories"),
    get<Card>("cards"),
    get<Recurrence>("recurrences"),
    get<Bill>("bills"),
    get<Transaction>("transactions"),
    get<Budget>("budgets"),
    get<Goal>("goals"),
    get<GoalContribution>("goalContributions"),
  ]);
  const lookups: Lookups = {
    accounts: new Map(accounts.map((a) => [a.id, a])),
    categories: new Map(categories.map((c) => [c.id, c])),
    cards: new Map(cards.map((c) => [c.id, c])),
    goals: new Map(goals.map((g) => [g.id, g])),
  };
  return { accounts, categories, recurrences, bills, transactions, budgets, goals, goalContributions, lookups };
}

/** Builds one CSV export from the working copy (decrypted, the user's own data). */
export async function buildCsv(db: MemoryDb, which: CsvExport, now: Date = new Date()): Promise<CsvFile> {
  const d = await readAll(db);
  const l = d.lookups;
  const today = toLocalDate(now);
  let content: string;
  let rows: number;
  switch (which) {
    case "transacciones": {
      const list = live(d.transactions).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
      rows = list.length;
      content = toCsv<Transaction>(
        [
          { name: "id", value: (t) => t.id, kind: raw },
          { name: "fecha", value: (t) => t.date, kind: raw },
          { name: "tipo", value: (t) => ({ income: "ingreso", expense: "gasto", transfer: "transferencia" })[t.type], kind: raw },
          { name: "estado", value: (t) => ({ pending: "pendiente", completed: "completada", cancelled: "cancelada" })[t.status], kind: raw },
          { name: "descripcion", value: (t) => t.description },
          { name: "importe", value: (t) => csvAmount(t.type === "expense" ? -t.amount : t.amount, t.currency), kind: raw },
          { name: "moneda", value: (t) => t.currency, kind: raw },
          { name: "categoria", value: (t) => categoryName(t.categoryId, l) },
          { name: "cuenta", value: (t) => accountName(t.accountId, l) },
          { name: "cuenta_destino", value: (t) => accountName(t.destinationAccountId, l) },
          { name: "tarjeta", value: (t) => (t.cardId ? (l.cards.get(t.cardId)?.name ?? null) : null) },
          { name: "notas", value: (t) => t.notes },
          { name: "creado", value: (t) => date(t.createdAt), kind: raw },
        ],
        list,
      );
      break;
    }
    case "cuentas": {
      const list = live(d.accounts).sort((a, b) => a.name.localeCompare(b.name, "es-AR"));
      rows = list.length;
      content = toCsv<Account>(
        [
          { name: "id", value: (a) => a.id, kind: raw },
          { name: "nombre", value: (a) => a.name },
          { name: "institucion", value: (a) => a.institution },
          { name: "tipo", value: (a) => ({ checking: "corriente", savings: "ahorro", cash: "efectivo", investment: "inversion", other: "otra" })[a.accountType], kind: raw },
          { name: "moneda", value: (a) => a.currency, kind: raw },
          { name: "saldo_inicial", value: (a) => csvAmount(a.initialBalance, a.currency), kind: raw },
          { name: "fecha_apertura", value: (a) => a.openingDate, kind: raw },
          { name: "estado", value: (a) => (a.status === "active" ? "activa" : "archivada"), kind: raw },
        ],
        list,
      );
      break;
    }
    case "categorias": {
      const list = live(d.categories).sort((a, b) => (categoryName(a.id, l) ?? "").localeCompare(categoryName(b.id, l) ?? "", "es-AR"));
      rows = list.length;
      content = toCsv<Category>(
        [
          { name: "id", value: (c) => c.id, kind: raw },
          { name: "nombre", value: (c) => c.name },
          { name: "tipo", value: (c) => (c.type === "income" ? "ingreso" : "gasto"), kind: raw },
          { name: "categoria_padre", value: (c) => categoryName(c.parentId, l) },
          { name: "activa", value: (c) => c.isActive, kind: raw },
        ],
        list,
      );
      break;
    }
    case "recurrencias": {
      const list = live(d.recurrences).sort((a, b) => a.description.localeCompare(b.description, "es-AR"));
      rows = list.length;
      const state = (r: Recurrence) => (r.cancelledAt ? "cancelada" : r.endDate !== null && r.endDate < today ? "finalizada" : r.isActive ? "activa" : "pausada");
      content = toCsv<Recurrence>(
        [
          { name: "id", value: (r) => r.id, kind: raw },
          { name: "descripcion", value: (r) => r.description },
          { name: "tipo", value: (r) => (r.type === "income" ? "ingreso" : "gasto"), kind: raw },
          { name: "importe", value: (r) => csvAmount(r.amount, r.currency), kind: raw },
          { name: "moneda", value: (r) => r.currency, kind: raw },
          { name: "frecuencia", value: (r) => ({ daily: "diaria", weekly: "semanal", biweekly: "quincenal", monthly: "mensual", quarterly: "trimestral", semiannual: "semestral", yearly: "anual" })[r.frequency], kind: raw },
          { name: "primera_fecha", value: (r) => r.startDate, kind: raw },
          { name: "ultima_fecha", value: (r) => r.endDate, kind: raw },
          { name: "proxima_fecha", value: (r) => nextOccurrence(r, today), kind: raw },
          { name: "estado", value: state, kind: raw },
          { name: "categoria", value: (r) => categoryName(r.categoryId, l) },
          { name: "cuenta", value: (r) => accountName(r.accountId, l) },
          { name: "notas", value: (r) => r.notes },
        ],
        list,
      );
      break;
    }
    case "cuentas_domesticas": {
      const list = live(d.bills).sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.id.localeCompare(b.id));
      rows = list.length;
      content = toCsv<Bill>(
        [
          { name: "id", value: (b) => b.id, kind: raw },
          { name: "nombre", value: (b) => b.name },
          { name: "descripcion", value: (b) => b.description },
          { name: "importe", value: (b) => csvAmount(b.amount, b.currency), kind: raw },
          { name: "moneda", value: (b) => b.currency, kind: raw },
          { name: "vencimiento", value: (b) => b.dueDate, kind: raw },
          { name: "estado", value: (b) => ({ pending: "pendiente", paid: "pagada", cancelled: "cancelada" })[b.status], kind: raw },
          { name: "categoria", value: (b) => categoryName(b.categoryId, l) },
          { name: "cuenta", value: (b) => accountName(b.accountId, l) },
          { name: "notas", value: (b) => b.notes },
        ],
        list,
      );
      break;
    }
    case "presupuestos": {
      const list = live(d.budgets).sort((a, b) => a.startDate.localeCompare(b.startDate) || a.name.localeCompare(b.name, "es-AR"));
      rows = list.length;
      content = toCsv<Budget>(
        [
          { name: "id", value: (b) => b.id, kind: raw },
          { name: "nombre", value: (b) => b.name },
          { name: "descripcion", value: (b) => b.description ?? null },
          { name: "categoria", value: (b) => categoryName(b.categoryId, l) },
          { name: "importe", value: (b) => csvAmount(b.amount, b.currency), kind: raw },
          { name: "moneda", value: (b) => b.currency, kind: raw },
          { name: "periodo", value: (b) => ({ weekly: "semanal", monthly: "mensual", quarterly: "trimestral", yearly: "anual", custom: "personalizado" })[b.period], kind: raw },
          { name: "fecha_inicio", value: (b) => b.startDate, kind: raw },
          { name: "fecha_fin", value: (b) => b.endDate, kind: raw },
          { name: "estado", value: (b) => (b.status === "archived" ? "archivado" : "activo"), kind: raw },
        ],
        list,
      );
      break;
    }
    case "metas": {
      const list = live(d.goals).sort((a, b) => a.name.localeCompare(b.name, "es-AR"));
      rows = list.length;
      content = toCsv<Goal>(
        [
          { name: "id", value: (g) => g.id, kind: raw },
          { name: "nombre", value: (g) => g.name },
          { name: "descripcion", value: (g) => g.description },
          { name: "importe_objetivo", value: (g) => csvAmount(g.amount, g.currency), kind: raw },
          { name: "importe_inicial", value: (g) => csvAmount(g.initialAmount, g.currency), kind: raw },
          { name: "moneda", value: (g) => g.currency, kind: raw },
          { name: "fecha_inicio", value: (g) => g.startDate, kind: raw },
          { name: "fecha_objetivo", value: (g) => g.targetDate, kind: raw },
          { name: "estado", value: (g) => ({ active: "activa", completed: "cumplida", cancelled: "cancelada" })[g.status], kind: raw },
        ],
        list,
      );
      break;
    }
    case "aportes_metas": {
      const list = live(d.goalContributions).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
      rows = list.length;
      content = toCsv<GoalContribution>(
        [
          { name: "id", value: (c) => c.id, kind: raw },
          { name: "meta", value: (c) => l.goals.get(c.goalId)?.name ?? null },
          { name: "fecha", value: (c) => c.date, kind: raw },
          { name: "importe", value: (c) => csvAmount(c.amount, c.currency), kind: raw },
          { name: "moneda", value: (c) => c.currency, kind: raw },
          { name: "descripcion", value: (c) => c.description },
          { name: "cuenta", value: (c) => accountName(c.accountId, l) },
          { name: "estado", value: (c) => (c.cancelledAt ? "cancelado" : "vigente"), kind: raw },
        ],
        list,
      );
      break;
    }
  }
  return { name: which, fileName: `aureon-${which.replaceAll("_", "-")}-${today}.csv`, content, rows };
}
