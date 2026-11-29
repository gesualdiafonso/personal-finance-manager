"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/features/auth/auth-state";
import { useLocalQuery } from "@/hooks/use-local-data";
import { formatDate, toLocalDate } from "@/lib/formatting/date";
import { es } from "@/lib/i18n/es";
import { ENTITY_WRITE_ORDER } from "@/services/cloud/row-mapping";
import { currentSessionInfo, refreshDataSession } from "@/services/cloud/data-session";
import { readMigrationStatus } from "@/services/legacy/legacy-migration";

/**
 * Settings → Data (Step 16): the data live in the user's Supabase account. Shows the source,
 * how many records the account has, when they were loaded and whether data from the previous
 * (IndexedDB) version were migrated. Counts and dates only — never financial values.
 */
export function LocalDataPanel() {
  const { identity } = useAuth();
  const d = es.cloudData;
  const counts = useLocalQuery(async (db) => {
    let total = 0;
    for (const store of ENTITY_WRITE_ORDER) total += await db.count(store);
    return total;
  }, []);
  const [busy, setBusy] = useState(false);
  const migration = identity ? readMigrationStatus(identity.userId) : null;
  const loadedAt = currentSessionInfo()?.loadedAt ?? null;

  return (
    <section aria-labelledby="datos-nube" className="grid gap-4 border-t border-line py-6 desktop:grid-cols-12 desktop:gap-6">
      <div className="desktop:col-span-4">
        <h2 id="datos-nube" className="type-heading">
          {d.panelTitle}
        </h2>
        <p className="type-body-sm text-ink-2">{d.panelHint}</p>
      </div>
      <div className="grid gap-4 desktop:col-span-6">
        <dl data-testid="local-data-panel">
          <Row term={d.source}>
            <span data-testid="data-source">{d.sourceValue}</span>
          </Row>
          <Row term={d.records}>{counts.status === "ready" ? <span className="num" data-testid="cloud-record-count">{counts.data}</span> : "…"}</Row>
          <Row term={d.loadedAt}>{loadedAt ? new Intl.DateTimeFormat("es-AR", { dateStyle: "short", timeStyle: "short" }).format(new Date(loadedAt)) : "…"}</Row>
          <Row term={d.migration}>
            <span data-testid="migration-status">{migration ? d.migrationDone(formatDate(toLocalDate(new Date(migration.completedAt)), "short")) : d.migrationNone}</span>
          </Row>
        </dl>
        <div>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            aria-busy={busy}
            onClick={() => {
              setBusy(true);
              void refreshDataSession()
                .catch(() => undefined)
                .finally(() => setBusy(false));
            }}
          >
            {d.reload}
          </Button>
        </div>
      </div>
    </section>
  );
}

function Row({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line py-3">
      <dt className="type-body-sm text-ink-2">{term}</dt>
      <dd className="type-body text-right">{children}</dd>
    </div>
  );
}
