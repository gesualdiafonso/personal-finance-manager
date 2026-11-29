"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ObligationsSwitcher } from "@/components/layout/obligations-switcher";
import { PageHeader } from "@/components/layout/page-header";
import { Money } from "@/components/shared/money";
import { LocalOnlyMark } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FeedbackProvider } from "@/components/ui/feedback";
import { Skeleton } from "@/components/ui/skeleton";
import { mutate, useLocalQuery } from "@/hooks/use-local-data";
import { AREAS } from "@/lib/config/navigation";
import { formatDate, type LocalDate } from "@/lib/formatting/date";
import { es } from "@/lib/i18n/es";
import { cn } from "@/lib/utils/cn";
import { ensureDefaultCategories } from "@/services/repositories/repositories";
import { categoryLabel, daysUntil, loadRecurrencesView, type RecurrenceRow, type RecurrencesView } from "./data";
import { NewRecurrenceSheet, RecurrenceDetailSheet, RecurrenceStatusBadge, type RecurrenceFormContext } from "./recurrence-detail";

const t = es.recurrences;
const UPCOMING_SHOWN = 8;

/**
 * Recurrencias (Obligaciones): monthly estimate per currency and the next 30 days, then the
 * recurrences grouped by status (activas · pausadas · finalizadas y canceladas). A click opens
 * the detail in the side sheet. Reads with useLocalQuery, writes only through `mutate`.
 */
export function RecurrencesPage() {
  return (
    <FeedbackProvider>
      <RecurrencesContent />
    </FeedbackProvider>
  );
}

function RecurrencesContent() {
  const query = useLocalQuery((db) => loadRecurrencesView(db), []);
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const data = query.status === "ready" ? query.data : null;

  // Initial categories, once per account with none (D4-09).
  useEffect(() => {
    void mutate((_r, db) => ensureDefaultCategories({ db })).catch(() => undefined);
  }, []);

  const context: RecurrenceFormContext | null = data && {
    accounts: data.accounts,
    allAccounts: data.allAccounts,
    categories: data.categories,
    allCategories: data.allCategories,
    today: data.today,
    baseCurrency: data.settings.baseCurrency,
  };
  const selected = data && selectedId ? (data.rows.find((r) => r.recurrence.id === selectedId) ?? null) : null;
  const canCreate = data !== null && data.accounts.length > 0;

  return (
    <>
      <PageHeader
        label={es.nav.groups.obligations}
        title={AREAS.recurrences.label}
        actions={
          canCreate &&
          data.rows.length > 0 && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              {t.newRecurrence}
            </Button>
          )
        }
      />
      <ObligationsSwitcher current="recurrences" />
      <p className="-mt-4 mb-8 max-w-[60ch] type-body text-ink-2 desktop:-mt-8 desktop:mb-10">{t.description}</p>

      {query.status === "loading" && (
        <div data-testid="recurrences-loading" aria-busy="true">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="mt-4 h-12 w-64" />
          <div className="mt-10 grid gap-3">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        </div>
      )}
      {query.status === "error" && (
        <section role="alert" className="max-w-[60ch]" data-testid="recurrences-error">
          <p className="type-body text-alert-text">{query.error.code === "STORAGE_UNAVAILABLE" ? es.accounts.storageUnavailable : t.loadError}</p>
          <Button className="mt-4" onClick={query.reload}>
            {es.common.retry}
          </Button>
        </section>
      )}
      {data && context && (
        <>
          {data.invalid > 0 && (
            <p role="alert" className="mb-6 type-body-sm text-alert-text">
              {t.invalidRecords(data.invalid)}
            </p>
          )}
          {data.rows.length === 0 ? (
            <section aria-labelledby="sin-recurrencias" className="max-w-[60ch]" data-testid="recurrences-empty">
              <h2 id="sin-recurrencias" className="type-heading">
                {t.empty.title}
              </h2>
              <p className="mt-2 mb-5 type-body text-ink-2">{canCreate ? t.empty.body : t.noAccounts}</p>
              {canCreate ? (
                <Button variant="primary" onClick={() => setCreating(true)}>
                  {t.empty.action}
                </Button>
              ) : (
                <Link href={AREAS.accounts.href} className="type-body-sm font-medium text-forest underline underline-offset-4">
                  {t.goToAccounts}
                </Link>
              )}
            </section>
          ) : (
            <RecurrencesBody view={data} onOpen={(row) => setSelectedId(row.recurrence.id)} />
          )}
          <NewRecurrenceSheet open={creating} context={context} onClose={() => setCreating(false)} />
          <RecurrenceDetailSheet row={selected} context={context} onClose={() => setSelectedId(null)} />
        </>
      )}
    </>
  );
}

function Indicators({ view }: { view: RecurrencesView }) {
  const i = t.indicators;
  const [hero, ...others] = view.monthly;
  return (
    <section aria-label={i.label} className="mb-12 grid gap-8 desktop:grid-cols-12" data-testid="recurrences-indicators">
      <div className="desktop:col-span-7">
        <h2 className="type-label text-ink-2">{i.monthlyExpense}</h2>
        <p className="mt-3 type-display-hero-mobile desktop:type-display-hero" data-testid="recurrences-monthly-expense">
          {hero ? <Money amount={hero.expense} currency={hero.currency} cents="auto" /> : <span className="text-ink-2">$ 0</span>}
        </p>
        {others
          .filter((m) => m.expense > 0)
          .map((m) => (
            <p key={m.currency} className="mt-2 type-amount-lg">
              <Money amount={m.expense} currency={m.currency} cents="auto" />
            </p>
          ))}
        {view.monthly.some((m) => m.income > 0) && (
          <div className="mt-6" data-testid="recurrences-monthly-income">
            <h3 className="type-label text-ink-2">{i.monthlyIncome}</h3>
            <p className="mt-1 inline-flex flex-wrap gap-x-3 type-amount-lg text-forest">
              {view.monthly
                .filter((m) => m.income > 0)
                .map((m) => (
                  <Money key={m.currency} amount={m.income} currency={m.currency} cents="auto" />
                ))}
            </p>
          </div>
        )}
        <p className="mt-4 type-body-sm text-ink-2" data-testid="recurrences-counts">
          {i.counts(view.activeCount, view.pausedCount)}
        </p>
        <p className="mt-1 type-caption text-ink-2">{i.monthlyHelp}</p>
      </div>
      <div className="desktop:col-span-5 desktop:border-l desktop:border-line desktop:pl-8" data-testid="recurrences-upcoming">
        <h3 className="type-label text-ink-2">{i.upcoming}</h3>
        {view.upcoming.length === 0 ? (
          <p className="mt-2 type-body-sm text-ink-2">{i.upcomingNone}</p>
        ) : (
          <ul className="mt-2 grid gap-2">
            {view.upcoming.slice(0, UPCOMING_SHOWN).map(({ date, row }) => (
              <li key={`${row.recurrence.id}-${date}`} className="flex items-baseline justify-between gap-3 type-body-sm">
                <span className="min-w-0 truncate">
                  <span className="num text-ink-2">{formatDate(date as LocalDate)}</span> {row.recurrence.description}
                </span>
                <span className={cn("type-amount", row.recurrence.type === "income" && "text-forest")}>
                  <Money amount={row.recurrence.amount} currency={row.recurrence.currency} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function RecurrencesBody({ view, onOpen }: { view: RecurrencesView; onOpen: (row: RecurrenceRow) => void }) {
  const active = view.rows.filter((r) => r.status === "active");
  const paused = view.rows.filter((r) => r.status === "paused");
  const closed = view.rows.filter((r) => r.status === "ended" || r.status === "cancelled");
  return (
    <>
      <Indicators view={view} />
      <Section id="recurrences-active" title={t.groups.active} rows={active} view={view} onOpen={onOpen} />
      <Section id="recurrences-paused" title={t.groups.paused} rows={paused} view={view} onOpen={onOpen} />
      <Section id="recurrences-closed" title={t.groups.closed(closed.length)} rows={closed} view={view} onOpen={onOpen} muted />
    </>
  );
}

function Section({
  id,
  title,
  rows,
  view,
  onOpen,
  muted = false,
}: {
  id: string;
  title: string;
  rows: RecurrenceRow[];
  view: RecurrencesView;
  onOpen: (row: RecurrenceRow) => void;
  muted?: boolean;
}) {
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby={`${id}-title`} className="mb-10" data-testid={id}>
      <h2 id={`${id}-title`} className={cn("mb-3 type-subheading", muted && "text-ink-2")}>
        {title}
      </h2>
      <ul className="rounded-md bg-surface">
        {rows.map((row) => (
          <li key={row.recurrence.id} className="border-b border-line last:border-b-0">
            <Line row={row} view={view} onOpen={onOpen} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function Line({ row, view, onOpen }: { row: RecurrenceRow; view: RecurrencesView; onOpen: (row: RecurrenceRow) => void }) {
  const { recurrence: r } = row;
  const closed = row.status === "ended" || row.status === "cancelled";
  const category = categoryLabel(row.category, view.allCategories);
  return (
    <button
      type="button"
      onClick={() => onOpen(row)}
      className="grid w-full grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 px-4 py-3 text-left hover:bg-paper-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring tablet:grid-cols-[8rem_1fr_auto_9rem]"
      data-testid="recurrence-row"
    >
      <span className="order-3 type-body-sm text-ink-2 tablet:order-none" data-testid="recurrence-next">
        {row.next ? (
          <>
            <span className="num">{formatDate(row.next as LocalDate)}</span>
            <span className="block type-caption">{t.nextIn(daysUntil(row.next, view.today))}</span>
          </>
        ) : (
          <span className="type-caption">{t.noNext}</span>
        )}
      </span>
      <span className="min-w-0">
        <span className={cn("block truncate type-body", row.status === "cancelled" && "text-ink-2 line-through")}>{r.description}</span>
        <span className="block truncate type-caption text-ink-2">{[t.frequencies[r.frequency], category, row.account?.name].filter(Boolean).join(" · ")}</span>
        {row.localOnly && <LocalOnlyMark label={es.common.localOnly} />}
      </span>
      <span className="order-4 justify-self-end tablet:order-none tablet:justify-self-start">
        <RecurrenceStatusBadge status={row.status} />
      </span>
      <span className={cn("text-right type-amount", closed ? "text-ink-2" : r.type === "income" && "text-forest")}>
        {r.type === "income" ? "+" : "−"}
        <Money amount={r.amount} currency={r.currency} />
      </span>
    </button>
  );
}
