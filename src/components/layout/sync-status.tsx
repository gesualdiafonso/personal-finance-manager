"use client";

import Link from "next/link";
import { useSyncStatus } from "@/hooks/use-sync-status";
import { es } from "@/lib/i18n/es";
import { cn } from "@/lib/utils/cn";
import type { SyncState } from "@/services/sync/sync-engine";

/**
 * Step 17: the synchronization state, discreet, in the existing chrome (sidebar footer on
 * desktop, next to the profile on phones). Synced · Syncing · Offline · Pending · Error ·
 * Conflict · Session ended, with a manual "sync now". Counts only — never financial values.
 */
const DOT: Record<SyncState, string> = {
  synced: "bg-forest",
  syncing: "bg-gold animate-pulse",
  offline: "bg-ink-3",
  pending: "bg-gold",
  error: "bg-alert",
  conflict: "bg-alert",
  paused: "bg-alert",
};

export function syncLabel(state: SyncState, pending: number): string {
  const s = es.sync;
  if ((state === "pending" || state === "offline") && pending > 0) return `${s.states[state]} · ${s.pendingCount(pending)}`;
  return s.states[state]!;
}

export function SyncStatus({ className, compact = false }: { className?: string; compact?: boolean }) {
  const { status, engine } = useSyncStatus();
  if (!status || !engine) return null;
  const s = es.sync;
  const label = syncLabel(status.state, status.pending);
  const busy = status.state === "syncing";
  const needsAttention = status.state === "conflict" || status.state === "error";
  if (compact) {
    return (
      <button
        type="button"
        className={cn("flex size-9 items-center justify-center rounded-full hover:bg-surface-hover focus-visible:outline-2", className)}
        data-testid="sync-status"
        data-state={status.state}
        aria-label={`${label}. ${s.syncNow}`}
        title={label}
        disabled={busy}
        onClick={() => void engine.syncNow("manual")}
      >
        <span aria-hidden="true" className={cn("size-2 rounded-full", DOT[status.state])} />
      </button>
    );
  }
  return (
    <div className={cn("flex flex-col gap-0.5 px-2.5 pt-2 type-caption text-ink-2", className)} data-testid="sync-status" data-state={status.state}>
      <p className="flex items-center gap-1.5" role="status" aria-live="polite">
        <span aria-hidden="true" className={cn("size-1.5 rounded-full", DOT[status.state])} />
        <span data-testid="sync-label">{label}</span>
      </p>
      <p className="flex items-center justify-between gap-2 pl-3">
        <span>
          {status.lastSyncAt
            ? new Intl.DateTimeFormat("es-AR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(status.lastSyncAt))
            : s.never}
        </span>
        {needsAttention ? (
          <Link href="/configuracion#sincronizacion" className="underline underline-offset-2 hover:text-ink">
            {s.states[status.state]}
          </Link>
        ) : (
          <button type="button" className="underline underline-offset-2 hover:text-ink disabled:no-underline disabled:opacity-60" disabled={busy || status.state === "paused"} onClick={() => void engine.syncNow("manual")}>
            {s.syncNow}
          </button>
        )}
      </p>
    </div>
  );
}
