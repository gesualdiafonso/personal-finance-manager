import type { CurrencyCode } from "@/domain/currency";
import { daysBetween } from "@/domain/rules/cards";
import { isRecurrenceRunning, nextOccurrence, occurrencesBetween, upcomingOccurrences } from "@/domain/rules/recurrence";
import { ENTITY_SCHEMAS, type Account, type Category, type FinancialSettings, type Recurrence } from "@/domain/schemas";
import { DEFAULT_FINANCIAL_SETTINGS } from "@/domain/settings";
import { toLocalDate } from "@/lib/formatting/date";
import { countReferencesIn } from "@/services/repositories/repositories";
import { getFinancialSettings, type LocalDb } from "@/services/storage/local-store";

/**
 * Recurrencias (Obligaciones): one read-only transaction over the working copy, like Bills and
 * Planning. Next occurrences come from the calendar rules in src/domain/rules/recurrence.ts
 * (derived, never stored — D2-10); the status is derived from isActive / cancelledAt / endDate.
 */
export type RecurrenceStatus = "active" | "paused" | "ended" | "cancelled";

export interface RecurrenceRow {
  recurrence: Recurrence;
  status: RecurrenceStatus;
  /** First occurrence on or after today (null when paused, cancelled or past the end). */
  next: string | null;
  /** Next occurrences for the detail (running recurrences only). */
  upcoming: string[];
  account: Account | null;
  category: Category | null;
  /** Live transactions and bills generated from it: they block deletion (D2-06). */
  references: number;
  localOnly: boolean;
}

export interface MonthlyTotal {
  currency: CurrencyCode;
  income: number;
  expense: number;
}

export interface UpcomingItem {
  date: string;
  row: RecurrenceRow;
}

export interface RecurrencesView {
  rows: RecurrenceRow[];
  /** Monthly equivalent of the active recurrences, per currency (never converted). */
  monthly: MonthlyTotal[];
  /** Occurrences of running recurrences in the next 30 days, in date order. */
  upcoming: UpcomingItem[];
  activeCount: number;
  pausedCount: number;
  /** Active accounts (form choices). */
  accounts: Account[];
  allAccounts: Account[];
  /** Active categories (form choices; filtered by type in the form). */
  categories: Category[];
  allCategories: Category[];
  settings: FinancialSettings;
  today: string;
  invalid: number;
}

const UPCOMING_DAYS = 30;
const DETAIL_UPCOMING = 6;

/** How many times per month each frequency happens, on average (for the monthly estimate). */
const PER_MONTH: Record<Recurrence["frequency"], number> = {
  daily: 365 / 12,
  weekly: 52 / 12,
  biweekly: 26 / 12,
  monthly: 1,
  quarterly: 1 / 3,
  semiannual: 1 / 6,
  yearly: 1 / 12,
};

/** Monthly equivalent of one occurrence amount (minor units, rounded). */
export function monthlyEquivalent(amount: number, frequency: Recurrence["frequency"]): number {
  return Math.round(amount * PER_MONTH[frequency]);
}

export function recurrenceStatus(r: Recurrence, today: string): RecurrenceStatus {
  if ((r.cancelledAt ?? null) !== null) return "cancelled";
  if (r.endDate !== null && r.endDate < today) return "ended";
  if (!r.isActive) return "paused";
  return nextOccurrence(r, today) === null ? "ended" : "active";
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d) + days * 86_400_000).toISOString().slice(0, 10);
}

export const daysUntil = (date: string, today: string) => daysBetween(today, date);

const STATUS_ORDER: Record<RecurrenceStatus, number> = { active: 0, paused: 1, ended: 2, cancelled: 3 };

type LiveStore = "accounts" | "categories" | "recurrences" | "transactions" | "bills";
const live = <T>(name: LiveStore, rows: unknown[]) =>
  rows.filter((r) => ENTITY_SCHEMAS[name].safeParse(r).success && (r as { deletedAt: unknown }).deletedAt === null) as T[];

export async function loadRecurrencesView(db: LocalDb, now: Date = new Date()): Promise<RecurrencesView> {
  const tx = db.transaction(["recurrences", "accounts", "categories", "transactions", "bills", "outbox"], "readonly");
  const [rawRec, rawAccounts, rawCategories, rawTx, rawBills, outbox] = await Promise.all([
    tx.objectStore("recurrences").getAll(),
    tx.objectStore("accounts").getAll(),
    tx.objectStore("categories").getAll(),
    tx.objectStore("transactions").getAll(),
    tx.objectStore("bills").getAll(),
    tx.objectStore("outbox").getAll(),
  ]);
  await tx.done;

  const recurrences = live<Recurrence>("recurrences", rawRec);
  const invalid = rawRec.filter((r) => !ENTITY_SCHEMAS.recurrences.safeParse(r).success).length;
  const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, "es-AR");
  const allAccounts = live<Account>("accounts", rawAccounts).sort(byName);
  const allCategories = live<Category>("categories", rawCategories).sort(byName);
  const referrers = {
    transactions: rawTx.filter((t) => (t as { recurrenceId?: unknown }).recurrenceId),
    bills: rawBills.filter((b) => (b as { recurrenceId?: unknown }).recurrenceId),
  };
  const settings = (await getFinancialSettings(db)) ?? DEFAULT_FINANCIAL_SETTINGS;
  const today = toLocalDate(now);
  const localOnly = new Set(outbox.filter((o) => o.exportedIn === null && o.entity === "recurrences").map((o) => o.recordId));
  const accountById = new Map(allAccounts.map((a) => [a.id, a]));
  const categoryById = new Map(allCategories.map((c) => [c.id, c]));

  const rows: RecurrenceRow[] = recurrences
    .map((recurrence) => ({
      recurrence,
      status: recurrenceStatus(recurrence, today),
      next: nextOccurrence(recurrence, today),
      upcoming: upcomingOccurrences(recurrence, today, DETAIL_UPCOMING),
      account: accountById.get(recurrence.accountId) ?? null,
      category: recurrence.categoryId ? (categoryById.get(recurrence.categoryId) ?? null) : null,
      references: countReferencesIn(referrers, "recurrences", recurrence.id),
      localOnly: localOnly.has(recurrence.id),
    }))
    .sort(
      (a, b) =>
        STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
        (a.next ?? "9999-12-31").localeCompare(b.next ?? "9999-12-31") ||
        a.recurrence.description.localeCompare(b.recurrence.description, "es-AR"),
    );

  const monthlyBy = new Map<CurrencyCode, MonthlyTotal>();
  for (const row of rows) {
    if (row.status !== "active") continue;
    const { currency, amount, frequency, type } = row.recurrence;
    const total = monthlyBy.get(currency) ?? { currency, income: 0, expense: 0 };
    total[type] += monthlyEquivalent(amount, frequency);
    monthlyBy.set(currency, total);
  }
  const base = settings.baseCurrency;
  const monthly = [...monthlyBy.values()].sort((a, b) => (a.currency === base ? -1 : b.currency === base ? 1 : a.currency.localeCompare(b.currency)));

  const horizon = addDays(today, UPCOMING_DAYS - 1);
  const upcoming = rows
    .filter((row) => isRecurrenceRunning(row.recurrence))
    .flatMap((row) => occurrencesBetween(row.recurrence, today, horizon, 62).map((date) => ({ date, row })))
    .sort((a, b) => a.date.localeCompare(b.date) || a.row.recurrence.description.localeCompare(b.row.recurrence.description, "es-AR"));

  return {
    rows,
    monthly,
    upcoming,
    activeCount: rows.filter((r) => r.status === "active").length,
    pausedCount: rows.filter((r) => r.status === "paused").length,
    accounts: allAccounts.filter((a) => a.status === "active"),
    allAccounts,
    categories: allCategories.filter((c) => c.isActive),
    allCategories,
    settings,
    today,
    invalid,
  };
}

/** "Hogar › Luz" for a subcategory, the name otherwise. */
export function categoryLabel(category: Category | null, all: readonly Category[]): string | null {
  if (!category) return null;
  const parent = category.parentId ? all.find((c) => c.id === category.parentId) : undefined;
  return parent ? `${parent.name} › ${category.name}` : category.name;
}
