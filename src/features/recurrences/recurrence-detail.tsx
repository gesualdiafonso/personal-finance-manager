"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { RECURRENCE_FREQUENCIES, type Account, type Category, type Recurrence } from "@/domain/schemas";
import { Money } from "@/components/shared/money";
import { Badge, LocalOnlyMark } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useFeedback } from "@/components/ui/feedback";
import { Field, Input, MoneyInput, Select, inputClass } from "@/components/ui/field";
import { Sheet } from "@/components/ui/sheet";
import { CurrencyOptions } from "@/features/exchange/currency-options";
import { mutate } from "@/hooks/use-local-data";
import { isAppError } from "@/lib/errors/app-error";
import { formatDate, toIsoWithOffset, type LocalDate } from "@/lib/formatting/date";
import { es } from "@/lib/i18n/es";
import { cn } from "@/lib/utils/cn";
import { categoryLabel, daysUntil, type RecurrenceRow, type RecurrenceStatus } from "./data";
import {
  emptyRecurrenceForm,
  newRecurrenceInput,
  parseRecurrenceForm,
  recurrencePatch,
  recurrenceSaveErrorMessage,
  recurrenceToForm,
  type RecurrenceFieldErrors,
  type RecurrenceFormValues,
} from "./recurrence-form";

const t = es.recurrences;

export interface RecurrenceFormContext {
  /** Active accounts (choices). */
  accounts: Account[];
  /** Every live account, archived included (names of what a recurrence already uses). */
  allAccounts: Account[];
  /** Active categories (filtered by type in the form). */
  categories: Category[];
  allCategories: Category[];
  today: string;
  baseCurrency: string;
}

const TONE = { active: "positive", paused: "soon", ended: "neutral", cancelled: "neutral" } as const;

/** Derived status as dot + text, never colour alone. */
export function RecurrenceStatusBadge({ status }: { status: RecurrenceStatus }) {
  return (
    <span data-testid="recurrence-status">
      <Badge tone={TONE[status]}>{t.statuses[status]}</Badge>
    </span>
  );
}

/* ------------------------------------------------------------------ form */

export function NewRecurrenceSheet({ open, context, onClose }: { open: boolean; context: RecurrenceFormContext; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title={t.form.createTitle} description={t.form.createHint} testId="recurrence-sheet">
      {open && <RecurrenceForm recurrence={null} context={context} onDone={onClose} />}
    </Sheet>
  );
}

/**
 * Create or edit a recurrence. Writes only through the repositories (`mutate`); the form keeps
 * what was typed if saving fails; a second submit while saving is ignored (no duplicates).
 * The currency is locked once movements or bills were generated from it.
 */
export function RecurrenceForm({
  recurrence,
  hasReferences = false,
  context,
  onDone,
}: {
  recurrence: Recurrence | null;
  hasReferences?: boolean;
  context: RecurrenceFormContext;
  onDone: () => void;
}) {
  const feedback = useFeedback();
  const [values, setValues] = useState<RecurrenceFormValues>(() =>
    recurrence ? recurrenceToForm(recurrence) : emptyRecurrenceForm(context.today, context.baseCurrency),
  );
  const [errors, setErrors] = useState<RecurrenceFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);

  // An archived account or inactive category already on the recurrence stays selectable.
  const accounts = context.accounts.filter((a) => a.currency === values.currency);
  const keptAccount = recurrence && !accounts.some((a) => a.id === recurrence.accountId) && recurrence.currency === values.currency ? recurrence.accountId : null;
  const categories = context.categories.filter((c) => c.type === values.type);
  const keptCategory =
    recurrence?.categoryId && recurrence.type === values.type && !categories.some((c) => c.id === recurrence.categoryId)
      ? (context.allCategories.find((c) => c.id === recurrence.categoryId) ?? null)
      : null;

  const set = (key: keyof RecurrenceFormValues) => (e: { target: { value: string } }) => {
    const value = e.target.value;
    setValues((v) => ({
      ...v,
      [key]: value,
      // Changing the currency drops an account of the other currency; the type, a category of the other type.
      ...(key === "currency" && v.accountId && context.allAccounts.find((a) => a.id === v.accountId)?.currency !== value ? { accountId: "" } : {}),
      ...(key === "type" && v.categoryId && context.allCategories.find((c) => c.id === v.categoryId)?.type !== value ? { categoryId: "" } : {}),
    }));
    setErrors((er) => ({ ...er, [key]: undefined }));
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy.current) return;
    setFormError(null);
    const parsed = parseRecurrenceForm(values, context.allAccounts, context.allCategories);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      return;
    }
    if (recurrence) {
      const patch = recurrencePatch(recurrence, parsed.fields);
      if (Object.keys(patch).length === 0) return onDone();
      await save(() => mutate((r) => r.recurrences.update(recurrence.id, patch, recurrence.rev)));
    } else {
      await save(() => mutate((r) => r.recurrences.create(newRecurrenceInput(parsed.fields))));
    }
  }

  async function save(work: () => Promise<unknown>) {
    busy.current = true;
    setSaving(true);
    try {
      await work();
      feedback(recurrence ? t.form.updated : t.form.created);
      onDone();
    } catch (err) {
      setFormError(recurrenceSaveErrorMessage(err));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  const f = t.form;
  return (
    <form onSubmit={submit} noValidate className="grid gap-5" aria-label={recurrence ? f.editTitle : f.createTitle} data-testid="recurrence-form">
      <fieldset className="grid gap-2">
        <legend className="mb-2 type-label text-ink-2">{f.type}</legend>
        <div className="flex gap-2" role="radiogroup" aria-label={f.type}>
          {(["expense", "income"] as const).map((type) => (
            <label
              key={type}
              className={cn(
                "inline-flex h-10 cursor-pointer items-center rounded-sm border px-4 type-body-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-focus-ring",
                values.type === type ? "border-ink bg-ink text-paper" : "border-line bg-surface text-ink",
              )}
            >
              <input type="radio" name="type" value={type} checked={values.type === type} onChange={set("type")} className="sr-only" />
              {t.types[type]}
            </label>
          ))}
        </div>
        {errors.type && <p className="type-caption text-alert-text">{errors.type}</p>}
      </fieldset>
      <Field label={f.description} error={errors.description}>
        {(p) => (
          <Input {...p} name="description" value={values.description} onChange={set("description")} placeholder={f.descriptionPlaceholder} maxLength={120} autoComplete="off" data-autofocus />
        )}
      </Field>
      <div className="grid gap-5 tablet:grid-cols-2">
        <Field label={f.amount} error={errors.amount}>
          {(p) => <MoneyInput {...p} name="amount" value={values.amount} onChange={set("amount")} placeholder="0,00" />}
        </Field>
        <Field label={f.currency} error={errors.currency} help={hasReferences ? es.bills.form.currencyLocked : undefined}>
          {(p) => (
            <Select {...p} name="currency" value={values.currency} onChange={set("currency")} disabled={hasReferences}>
              <CurrencyOptions value={values.currency} />
            </Select>
          )}
        </Field>
      </div>
      <Field label={f.frequency} help={f.frequencyHelp} error={errors.frequency}>
        {(p) => (
          <Select {...p} name="frequency" value={values.frequency} onChange={set("frequency")}>
            {RECURRENCE_FREQUENCIES.map((fr) => (
              <option key={fr} value={fr}>
                {t.frequencies[fr]}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <div className="grid gap-5 tablet:grid-cols-2">
        <Field label={f.startDate} error={errors.startDate}>
          {(p) => <input {...p} type="date" name="startDate" value={values.startDate} onChange={set("startDate")} className={inputClass} required />}
        </Field>
        <Field label={f.endDate} help={f.endDateHelp} error={errors.endDate}>
          {(p) => <input {...p} type="date" name="endDate" value={values.endDate} min={values.startDate || undefined} onChange={set("endDate")} className={inputClass} />}
        </Field>
      </div>
      <Field label={f.account} help={f.accountHelp} error={errors.accountId}>
        {(p) => (
          <Select {...p} name="accountId" value={values.accountId} onChange={set("accountId")}>
            <option value="">{f.chooseAccount}</option>
            {keptAccount && <option value={keptAccount}>{context.allAccounts.find((a) => a.id === keptAccount)?.name ?? t.detail.none}</option>}
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field label={f.category} error={errors.categoryId}>
        {(p) => (
          <Select {...p} name="categoryId" value={values.categoryId} onChange={set("categoryId")}>
            <option value="">{f.noCategory}</option>
            {keptCategory && <option value={keptCategory.id}>{categoryLabel(keptCategory, context.allCategories)}</option>}
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {categoryLabel(c, context.allCategories)}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field label={f.notes} error={errors.notes}>
        {(p) => (
          <textarea {...p} name="notes" value={values.notes} onChange={set("notes")} maxLength={500} rows={3} className={`${inputClass} h-auto py-2 desktop:h-auto`} />
        )}
      </Field>

      {formError && (
        <p role="alert" className="type-body-sm text-alert-text">
          {formError}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
        <Button type="button" variant="secondary" onClick={onDone} disabled={saving}>
          {es.common.cancel}
        </Button>
        <Button type="submit" variant="primary" disabled={saving} aria-busy={saving}>
          {saving ? es.common.saving : recurrence ? es.common.save : f.create}
        </Button>
      </div>
    </form>
  );
}

/* ---------------------------------------------------------------- detail */

/**
 * Recurrence detail in the side sheet: amount and frequency, derived status and next dates,
 * then the allowed actions — edit and pause/resume (not when cancelled), cancel (final, D5-10)
 * and delete (only when nothing was generated from it, D2-06).
 */
export function RecurrenceDetailSheet({ row, context, onClose }: { row: RecurrenceRow | null; context: RecurrenceFormContext; onClose: () => void }) {
  const [mode, setMode] = useState<"view" | "edit">("view");
  const close = () => {
    setMode("view");
    onClose();
  };
  return (
    <Sheet open={row !== null} onClose={close} title={mode === "edit" ? t.form.editTitle : t.detail.title} testId="recurrence-detail">
      {row &&
        (mode === "view" ? (
          <DetailView key={row.recurrence.id + row.recurrence.rev} row={row} context={context} onEdit={() => setMode("edit")} onDone={close} />
        ) : (
          <RecurrenceForm key={row.recurrence.id + row.recurrence.rev} recurrence={row.recurrence} hasReferences={row.references > 0} context={context} onDone={() => setMode("view")} />
        ))}
    </Sheet>
  );
}

function Row({ term, children, testId }: { term: string; children: ReactNode; testId?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line py-2.5" data-testid={testId}>
      <dt className="type-body-sm text-ink-2">{term}</dt>
      <dd className="text-right type-body">{children}</dd>
    </div>
  );
}

type Action = "pause" | "resume" | "cancel" | "delete";

function DetailView({ row, context, onEdit, onDone }: { row: RecurrenceRow; context: RecurrenceFormContext; onEdit: () => void; onDone: () => void }) {
  const { recurrence: r, status } = row;
  const d = t.detail;
  const feedback = useFeedback();
  const [confirm, setConfirm] = useState<"cancel" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const cancelled = status === "cancelled";

  async function run(action: Action) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      if (action === "pause") await mutate((repo) => repo.recurrences.update(r.id, { isActive: false }, r.rev));
      else if (action === "resume") await mutate((repo) => repo.recurrences.update(r.id, { isActive: true }, r.rev));
      else if (action === "cancel") await mutate((repo) => repo.recurrences.update(r.id, { isActive: false, cancelledAt: toIsoWithOffset(new Date()) }, r.rev));
      else await mutate((repo) => repo.recurrences.delete(r.id, r.rev));
      feedback({ pause: d.paused, resume: d.resumed, cancel: d.cancelled, delete: d.removed }[action]);
      setConfirm(null);
      if (action === "cancel" || action === "delete") onDone();
    } catch (err) {
      setConfirm(null);
      setError(
        isAppError(err) && err.code === "CONFLICT" ? d.conflict : isAppError(err) && err.code === "REFERENCE_CONSTRAINT" ? d.removeBlocked : d.actionFailed,
      );
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <div data-testid="recurrence-detail-view">
        <p className={cn("type-heading", cancelled && "text-ink-2 line-through")}>{r.description}</p>
        <p className={cn("mt-2 type-amount-xl", r.type === "income" && "text-forest")} data-testid="recurrence-detail-amount">
          <Money amount={r.amount} currency={r.currency} />
        </p>
        <p className="mt-1 type-body-sm text-ink-2">
          {t.types[r.type]} · {t.frequencies[r.frequency]}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <RecurrenceStatusBadge status={status} />
          {row.localOnly && <LocalOnlyMark label={es.common.localOnly} />}
        </div>
        {cancelled && <p className="mt-2 type-caption text-ink-2">{d.cancelledNote}</p>}

        <dl className="mt-5">
          <Row term={d.next} testId="recurrence-detail-next">
            {row.next ? (
              <>
                {formatDate(row.next as LocalDate, "long")} <span className="type-caption text-ink-2">({t.nextIn(daysUntil(row.next, context.today))})</span>
              </>
            ) : (
              t.noNext
            )}
          </Row>
          <Row term={d.startDate}>{formatDate(r.startDate as LocalDate, "long")}</Row>
          <Row term={d.endDate}>{r.endDate ? formatDate(r.endDate as LocalDate, "long") : d.noEnd}</Row>
          <Row term={d.account}>{row.account?.name ?? d.none}</Row>
          <Row term={d.category}>{categoryLabel(row.category, context.allCategories) ?? d.none}</Row>
          <Row term={d.currency}>{es.common.currencies[r.currency]}</Row>
          <Row term={d.notes}>{r.notes ?? d.none}</Row>
          {row.references > 0 && <Row term={d.linked}>{row.references}</Row>}
          <Row term={d.createdAt}>{formatDate(r.createdAt.slice(0, 10) as LocalDate, "form")}</Row>
          <Row term={d.updatedAt}>{formatDate(r.updatedAt.slice(0, 10) as LocalDate, "form")}</Row>
        </dl>

        {row.upcoming.length > 1 && (
          <section className="mt-6" aria-labelledby="recurrence-upcoming">
            <h3 id="recurrence-upcoming" className="type-label text-ink-2">
              {d.upcoming}
            </h3>
            <ol className="mt-2 grid gap-1 type-body-sm" data-testid="recurrence-upcoming">
              {row.upcoming.map((date) => (
                <li key={date} className="num">
                  {formatDate(date as LocalDate, "long")}
                </li>
              ))}
            </ol>
          </section>
        )}

        {error && (
          <p role="alert" className="mt-4 type-body-sm text-alert-text">
            {error}
          </p>
        )}

        <div className="mt-6 flex flex-wrap justify-between gap-2 border-t border-line pt-4">
          <div className="flex flex-wrap gap-2">
            {!cancelled && (
              <Button variant="ghost" className="text-alert-text" onClick={() => setConfirm("cancel")} disabled={busy}>
                {d.cancel}
              </Button>
            )}
            {row.references === 0 && (
              <Button variant="ghost" className="text-alert-text" onClick={() => setConfirm("delete")} disabled={busy}>
                {d.remove}
              </Button>
            )}
          </div>
          {!cancelled && (
            <div className="flex flex-wrap gap-2">
              {r.isActive ? (
                <Button variant="secondary" onClick={() => void run("pause")} disabled={busy}>
                  {d.pause}
                </Button>
              ) : (
                <Button variant="secondary" onClick={() => void run("resume")} disabled={busy}>
                  {d.resume}
                </Button>
              )}
              <Button variant="secondary" onClick={onEdit} disabled={busy}>
                {d.edit}
              </Button>
            </div>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={confirm === "cancel"}
        title={d.cancelTitle}
        confirmLabel={d.cancelConfirm}
        destructive
        busy={busy}
        onConfirm={() => void run("cancel")}
        onCancel={() => setConfirm(null)}
      >
        {d.cancelBody}
      </ConfirmDialog>
      <ConfirmDialog
        open={confirm === "delete"}
        title={d.removeTitle}
        confirmLabel={d.removeConfirm}
        destructive
        busy={busy}
        onConfirm={() => void run("delete")}
        onCancel={() => setConfirm(null)}
      >
        {d.removeBody}
      </ConfirmDialog>
    </>
  );
}
