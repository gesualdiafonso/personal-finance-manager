import { z } from "zod";
import { CURRENCY_CODES, type CurrencyCode } from "@/domain/currency";
import { RECURRENCE_FREQUENCIES, type Account, type Category, type Recurrence } from "@/domain/schemas";
import { formCurrency, MONEY_ERRORS } from "@/features/accounts/account-form";
import { isAppError } from "@/lib/errors/app-error";
import { isLocalDate } from "@/lib/formatting/date";
import { formatMoney, parseMoneyInput } from "@/lib/formatting/money";
import { es } from "@/lib/i18n/es";
import type { Input } from "@/services/repositories/repositories";

/**
 * The recurrence form's own schema (strings as typed) and its conversion to the domain input.
 * The repository validates the record again (recurrenceSchema) and checks the references: the
 * account exists and has the same currency, the category matches the type.
 */
const t = es.recurrences.form.errors;
const CARD_NUMBER = /\d(?:[ -]?\d){11,18}/;
const noCardNumber = (v: string) => !CARD_NUMBER.test(v);

export type RecurrenceFormValues = {
  type: string;
  description: string;
  amount: string;
  currency: string;
  frequency: string;
  startDate: string;
  endDate: string;
  categoryId: string;
  accountId: string;
  notes: string;
};
export type RecurrenceFieldErrors = Partial<Record<keyof RecurrenceFormValues, string>>;

export function recurrenceFormSchema(accounts: readonly Account[], categories: readonly Category[], currency: CurrencyCode = "ARS") {
  return z
    .object({
      type: z.enum(["income", "expense"], { error: t.type }),
      description: z.string().trim().min(1, t.descriptionRequired).max(120, t.descriptionTooLong).refine(noCardNumber, t.cardNumber),
      amount: z.string().transform((value, ctx) => {
        const parsed = parseMoneyInput(value, { currency });
        if (!parsed.ok) {
          ctx.addIssue({ code: "custom", message: parsed.error === "empty" ? es.transactions.form.errors.amountRequired : MONEY_ERRORS[parsed.error] });
          return z.NEVER;
        }
        if (parsed.value <= 0) {
          ctx.addIssue({ code: "custom", message: es.transactions.form.errors.amountZero });
          return z.NEVER;
        }
        return parsed.value;
      }),
      currency: z.enum(CURRENCY_CODES as [CurrencyCode, ...CurrencyCode[]], { error: t.currency }),
      frequency: z.enum(RECURRENCE_FREQUENCIES, { error: t.frequency }),
      startDate: z.string().refine(isLocalDate, t.startDate),
      endDate: z.string().refine((v) => v === "" || isLocalDate(v), t.endDateInvalid),
      categoryId: z.string(),
      accountId: z.string().min(1, t.account),
      notes: z.string().trim().max(500, t.notesTooLong).refine(noCardNumber, t.cardNumber),
    })
    .superRefine((v, ctx) => {
      if (v.endDate !== "" && isLocalDate(v.startDate) && v.endDate < v.startDate) ctx.addIssue({ code: "custom", path: ["endDate"], message: t.endDate });
      const account = accounts.find((a) => a.id === v.accountId);
      if (account && account.currency !== v.currency) ctx.addIssue({ code: "custom", path: ["accountId"], message: t.accountCurrency });
      const category = categories.find((c) => c.id === v.categoryId);
      if (v.categoryId && category && category.type !== v.type) ctx.addIssue({ code: "custom", path: ["categoryId"], message: t.category });
    });
}

export function emptyRecurrenceForm(today: string, currency: string): RecurrenceFormValues {
  return { type: "expense", description: "", amount: "", currency, frequency: "monthly", startDate: today, endDate: "", categoryId: "", accountId: "", notes: "" };
}

export function recurrenceToForm(r: Recurrence): RecurrenceFormValues {
  return {
    type: r.type,
    description: r.description,
    amount: formatMoney(r.amount, { currency: r.currency }),
    currency: r.currency,
    frequency: r.frequency,
    startDate: r.startDate,
    endDate: r.endDate ?? "",
    categoryId: r.categoryId ?? "",
    accountId: r.accountId,
    notes: r.notes ?? "",
  };
}

function fieldErrors(error: z.ZodError): RecurrenceFieldErrors {
  const out: RecurrenceFieldErrors = {};
  for (const issue of error.issues) {
    const key = issue.path[0] as keyof RecurrenceFormValues | undefined;
    if (key && !out[key]) out[key] = issue.message;
  }
  return out;
}

export type RecurrenceFields = Omit<Input<"recurrences">, "isActive" | "cancelledAt">;

export function parseRecurrenceForm(
  values: RecurrenceFormValues,
  accounts: readonly Account[],
  categories: readonly Category[],
): { ok: true; fields: RecurrenceFields } | { ok: false; errors: RecurrenceFieldErrors } {
  const r = recurrenceFormSchema(accounts, categories, formCurrency(values.currency)).safeParse(values);
  if (!r.success) return { ok: false, errors: fieldErrors(r.error) };
  const d = r.data;
  return {
    ok: true,
    fields: {
      type: d.type,
      description: d.description,
      amount: d.amount,
      currency: d.currency,
      frequency: d.frequency,
      startDate: d.startDate,
      endDate: d.endDate === "" ? null : d.endDate,
      categoryId: d.categoryId === "" ? null : d.categoryId,
      accountId: d.accountId,
      notes: d.notes === "" ? null : d.notes,
    },
  };
}

/** A new recurrence starts active and never cancelled. */
export const newRecurrenceInput = (fields: RecurrenceFields): Input<"recurrences"> => ({ ...fields, isActive: true, cancelledAt: null });

/** Only the fields that changed (keeps the operation small and the intent clear). */
export function recurrencePatch(before: Recurrence, fields: RecurrenceFields): Partial<Input<"recurrences">> {
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (JSON.stringify((before as Record<string, unknown>)[k] ?? null) !== JSON.stringify(v)) patch[k] = v;
  }
  return patch as Partial<Input<"recurrences">>;
}

/** Maps a repository error to a form message (never echoes values). */
export function recurrenceSaveErrorMessage(error: unknown): string {
  if (isAppError(error)) {
    if (error.code === "CONFLICT") return t.conflict;
    if (error.code === "CURRENCY_MISMATCH") return t.accountCurrency;
    if (error.code === "PROTECTED_OPERATION") return t.closed;
    if (error.code === "REFERENCE_CONSTRAINT") return t.inactive;
    if (error.code === "VALIDATION_FAILED") return t.category;
  }
  return t.saveFailed;
}
