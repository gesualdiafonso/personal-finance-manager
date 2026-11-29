"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { syncLabel } from "@/components/layout/sync-status";
import { useAuth } from "@/features/auth/auth-state";
import { useLocalQuery } from "@/hooks/use-local-data";
import { useSyncStatus } from "@/hooks/use-sync-status";
import { formatDate, isLocalDate, toLocalDate } from "@/lib/formatting/date";
import { formatMoney } from "@/lib/formatting/money";
import { es } from "@/lib/i18n/es";
import { ENTITY_WRITE_ORDER } from "@/services/cloud/row-mapping";
import { currentSessionInfo, refreshDataSession } from "@/services/cloud/data-session";
import { readMigrationStatus } from "@/services/legacy/legacy-migration";
import type { ConflictView } from "@/services/sync/sync-engine";

/**
 * Settings → Data & synchronization (Steps 16–17): the data live in the user's Supabase
 * account. Shows the source, the sync state, pending changes, failed changes (retry / discard)
 * and conflicts (keep mine / keep the cloud's), and what the browser keeps (encrypted).
 */
export function LocalDataPanel() {
  const { identity } = useAuth();
  const d = es.cloudData;
  const s = es.sync;
  const { status, engine } = useSyncStatus();
  const counts = useLocalQuery(async (db) => {
    let total = 0;
    for (const store of ENTITY_WRITE_ORDER) total += await db.count(store);
    return total;
  }, []);
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<ConflictView[]>([]);
  const migration = identity ? readMigrationStatus(identity.userId) : null;
  const info = currentSessionInfo();

  const conflictCount = status?.conflicts ?? 0;
  const loadConflicts = useCallback(() => {
    if (!engine) return;
    void engine.conflicts().then(setConflicts).catch(() => setConflicts([]));
  }, [engine]);
  useEffect(() => {
    loadConflicts();
  }, [loadConflicts, conflictCount]);

  const run = (work: () => Promise<unknown>) => {
    setBusy(true);
    void work()
      .catch(() => undefined)
      .finally(() => {
        setBusy(false);
        loadConflicts();
      });
  };

  return (
    <section id="sincronizacion" aria-labelledby="datos-nube" className="grid gap-4 border-t border-line py-6 desktop:grid-cols-12 desktop:gap-6">
      <div className="desktop:col-span-4">
        <h2 id="datos-nube" className="type-heading">
          {d.panelTitle}
        </h2>
        <p className="type-body-sm text-ink-2">{d.panelHint}</p>
      </div>
      <div className="grid gap-4 desktop:col-span-6">
        <dl data-testid="local-data-panel">
          <Row term={d.source}>
            <span data-testid="data-source">{info?.source === "cache" ? d.sourceCache : d.sourceValue}</span>
          </Row>
          <Row term={s.status}>
            <span data-testid="sync-panel-state">{status ? syncLabel(status.state, status.pending) : "…"}</span>
          </Row>
          <Row term={s.pending}>
            <span className="num" data-testid="sync-pending">
              {status?.pending ?? 0}
            </span>
          </Row>
          <Row term={s.lastSync}>
            {status?.lastSyncAt ? new Intl.DateTimeFormat("es-AR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(status.lastSyncAt)) : s.never}
          </Row>
          <Row term={d.records}>{counts.status === "ready" ? <span className="num" data-testid="cloud-record-count">{counts.data}</span> : "…"}</Row>
          <Row term={d.migration}>
            <span data-testid="migration-status">{migration ? d.migrationDone(formatDate(toLocalDate(new Date(migration.completedAt)), "short")) : d.migrationNone}</span>
          </Row>
        </dl>
        {status?.state === "offline" && <p className="type-body-sm text-ink-2">{s.offlineSaved}</p>}
        {status?.state === "paused" && <p className="type-body-sm text-alert-text">{s.pausedHint}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={busy || !engine || status?.state === "paused"} aria-busy={busy} onClick={() => engine && run(() => engine.syncNow("manual"))}>
            {s.syncNow}
          </Button>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => run(() => refreshDataSession())}>
            {s.reloadAll}
          </Button>
        </div>

        {(status?.failed ?? 0) > 0 && engine && (
          <div className="grid gap-2 rounded-md border border-line p-4" data-testid="sync-failed">
            <p className="type-body">{s.failedTitle(status!.failed)}</p>
            <p className="type-body-sm text-ink-2">{s.failedHint}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" disabled={busy} onClick={() => run(() => engine.retryFailed())}>
                {s.retry}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(s.discardConfirm)) run(() => engine.discardFailed());
                }}
              >
                {s.discard}
              </Button>
            </div>
          </div>
        )}

        {conflicts.length > 0 && engine && (
          <div className="grid gap-3" data-testid="sync-conflicts">
            <h3 className="type-subheading">{s.conflictsTitle}</h3>
            <p className="type-body-sm text-ink-2">{s.conflictsHint}</p>
            {conflicts.map((c) => (
              <div key={c.groupId} className="grid gap-3 rounded-md border border-line p-4" data-testid="sync-conflict">
                {c.items.map((item) => (
                  <div key={`${item.entity}:${item.entityId}`} className="grid gap-2">
                    <p className="type-label text-ink-2">{s.entities[item.entity] ?? item.entity}</p>
                    <div className="grid gap-2 tablet:grid-cols-2">
                      <Version title={s.mine} record={item.mine} />
                      <Version title={s.server} record={item.server} />
                    </div>
                  </div>
                ))}
                <div className="flex flex-wrap gap-2">
                  <Button type="button" disabled={busy} onClick={() => run(() => engine.resolveConflict(c.groupId, "mine"))}>
                    {s.keepMine}
                  </Button>
                  <Button type="button" variant="secondary" disabled={busy} onClick={() => run(() => engine.resolveConflict(c.groupId, "server"))}>
                    {s.keepServer}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
        <p className="type-caption text-ink-2" data-testid="sync-encryption-note">
          {s.encryption}
        </p>
      </div>
    </section>
  );
}

/** A short, recognisable summary of one version (name/description, amount, date, state). */
function Version({ title, record }: { title: string; record: Record<string, unknown> | null }) {
  const s = es.sync;
  const lines: string[] = [];
  if (!record) lines.push(s.absent);
  else {
    const name = record.description ?? record.name;
    if (typeof name === "string") lines.push(name);
    if (typeof record.amount === "number" && typeof record.currency === "string") lines.push(formatMoney(record.amount, { currency: record.currency as never }));
    if (typeof record.date === "string" && isLocalDate(record.date)) lines.push(formatDate(record.date, "short"));
    if (record.deletedAt) lines.push(s.deleted);
  }
  return (
    <div className="rounded-sm bg-paper-2 p-3">
      <p className="type-caption text-ink-2">{title}</p>
      {lines.map((l, i) => (
        <p key={i} className="type-body-sm">
          {l}
        </p>
      ))}
    </div>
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
