"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useAuth } from "@/features/auth/auth-state";
import { ENTITY_NAMES } from "@/domain/schemas";
import { getSessionDb } from "@/services/cloud/data-session";
import {
  applyRestore,
  BackupError,
  backupFileName,
  createBackup,
  inspectBackup,
  planRestore,
  readRestoreStatus,
  type RestorePlan,
  type RestoreProgress,
  type RestoreReport,
} from "@/services/backup/backup";
import { buildCsv, CSV_EXPORTS, type CsvExport } from "@/services/backup/csv";
import { es } from "@/lib/i18n/es";
import { cn } from "@/lib/utils/cn";

const b = es.backup;
const CONFLICTS_SHOWN = 20;

/** Hands a file to the browser (nothing leaves the device). */
export function downloadText(fileName: string, content: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function problemMessage(error: unknown): string {
  if (error instanceof BackupError) return b.problems[error.problem] ?? b.problems.unknown;
  return b.problems.unknown;
}

const formatWhen = (iso: string) =>
  new Intl.DateTimeFormat("es-AR", { dateStyle: "long", timeStyle: "short", timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(iso));

/**
 * Configuración → Respaldo y exportación (Step 19): JSON backup (encrypted with the account's
 * own keys), CSV exports for spreadsheets, and the restore flow — choose a file, verify it,
 * preview what would happen (new, identical, conflicting, blocked), confirm, restore through
 * the sync engine with progress, and the verified report. Only for a signed-in cloud session.
 */
export function BackupPanel() {
  const { status, identity } = useAuth();
  if (status !== "signed-in" || !identity) return null;
  return <BackupPanelContent userId={identity.userId} />;
}

type RestoreView =
  | { step: "idle" }
  | { step: "validating" }
  | { step: "preview"; plan: RestorePlan }
  | { step: "running"; plan: RestorePlan; progress: RestoreProgress | null }
  | { step: "report"; report: RestoreReport };

function BackupPanelContent({ userId }: { userId: string }) {
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"json" | CsvExport | null>(null);
  const [view, setView] = useState<RestoreView>({ step: "idle" });
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [replace, setReplace] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const interrupted = readRestoreStatus(userId);

  async function exportJson() {
    setBusy("json");
    setError(null);
    setMessage(null);
    try {
      const backup = await createBackup(userId);
      downloadText(backupFileName(backup), JSON.stringify(backup, null, 2), "application/json");
      const n = ENTITY_NAMES.reduce((sum, e) => sum + backup.data.records[e].length, 0);
      setMessage([b.json.created(n), backup.pendingChanges > 0 ? b.json.pendingNote : null].filter(Boolean).join(" "));
    } catch (err) {
      setError(err instanceof BackupError ? problemMessage(err) : b.json.failed);
    } finally {
      setBusy(null);
    }
  }

  async function exportCsv(which: CsvExport) {
    setBusy(which);
    setError(null);
    setMessage(null);
    try {
      const file = await buildCsv(await getSessionDb(), which);
      downloadText(file.fileName, file.content, "text/csv;charset=utf-8");
      setMessage(b.csv.downloaded(b.csv.files[which], file.rows));
    } catch {
      setError(b.csv.failed);
    } finally {
      setBusy(null);
    }
  }

  async function chooseFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setRestoreError(null);
    setReplace(false);
    setView({ step: "validating" });
    try {
      const opened = await inspectBackup(await file.text(), userId);
      setView({ step: "preview", plan: await planRestore(opened, userId) });
    } catch (err) {
      setRestoreError(problemMessage(err));
      setView({ step: "idle" });
    }
  }

  async function restore(plan: RestorePlan) {
    setConfirming(false);
    setRestoreError(null);
    setView({ step: "running", plan, progress: null });
    try {
      const report = await applyRestore(plan, { replaceConflicts: replace, onProgress: (progress) => setView({ step: "running", plan, progress }) });
      setView({ step: "report", report });
    } catch (err) {
      setRestoreError(problemMessage(err));
      setView({ step: "preview", plan });
    }
  }

  return (
    <section id="respaldo" aria-labelledby="respaldo-title" className="grid gap-4 border-t border-line py-6 desktop:grid-cols-12 desktop:gap-6" data-testid="backup-panel">
      <div className="desktop:col-span-4">
        <h2 id="respaldo-title" className="type-heading">
          {b.panelTitle}
        </h2>
        <p className="type-body-sm text-ink-2">{b.panelHint}</p>
      </div>
      <div className="grid min-w-0 content-start gap-8 desktop:col-span-6">
        {/* JSON backup */}
        <div className="grid gap-3">
          <h3 className="type-subheading">{b.json.title}</h3>
          <p className="type-body-sm text-ink-2">{b.json.body}</p>
          <div>
            <Button variant="primary" onClick={() => void exportJson()} disabled={busy !== null} aria-busy={busy === "json"}>
              {busy === "json" ? b.json.creating : b.json.download}
            </Button>
          </div>
        </div>

        {/* CSV */}
        <div className="grid gap-3">
          <h3 className="type-subheading">{b.csv.title}</h3>
          <p className="type-body-sm text-ink-2">{b.csv.body}</p>
          <p className="type-caption text-alert-text">{b.csv.warning}</p>
          <div className="flex flex-wrap gap-2" data-testid="csv-exports">
            {CSV_EXPORTS.map((which) => (
              <Button key={which} variant="secondary" onClick={() => void exportCsv(which)} disabled={busy !== null} aria-busy={busy === which}>
                {b.csv.files[which]}
              </Button>
            ))}
          </div>
        </div>
        {(message || error) && (
          <p role={error ? "alert" : "status"} className={cn("type-body-sm", error ? "text-alert-text" : "text-ink")} data-testid="backup-message">
            {error ?? message}
          </p>
        )}

        {/* Restore */}
        <div className="grid gap-3" data-testid="restore">
          <h3 className="type-subheading">{b.restore.title}</h3>
          <p className="type-body-sm text-ink-2">{b.restore.body}</p>
          {interrupted && interrupted.state !== "done" && view.step === "idle" && (
            <p role="status" className="type-body-sm text-alert-text" data-testid="restore-interrupted">
              {b.restore.interrupted}
            </p>
          )}
          <input ref={fileInput} type="file" accept="application/json,.json" className="sr-only" aria-label={b.restore.choose} onChange={(e) => void chooseFile(e)} data-testid="restore-file" tabIndex={-1} />
          {(view.step === "idle" || view.step === "validating") && (
            <div>
              <Button variant="secondary" onClick={() => fileInput.current?.click()} disabled={view.step === "validating"} aria-busy={view.step === "validating"}>
                {view.step === "validating" ? b.restore.validating : b.restore.choose}
              </Button>
            </div>
          )}
          {restoreError && (
            <p role="alert" className="type-body-sm text-alert-text" data-testid="restore-error">
              {restoreError}
            </p>
          )}
          {(view.step === "preview" || view.step === "running") && (
            <Preview
              plan={view.plan}
              replace={replace}
              onReplace={setReplace}
              running={view.step === "running"}
              progress={view.step === "running" ? view.progress : null}
              onRestore={() => setConfirming(true)}
              onCancel={() => {
                setRestoreError(null);
                setView({ step: "idle" });
              }}
            />
          )}
          {view.step === "report" && <Report report={view.report} onAgain={() => setView({ step: "idle" })} />}
        </div>
      </div>
      {view.step === "preview" && (
        <ConfirmDialog
          open={confirming}
          title={b.restore.confirmTitle}
          confirmLabel={b.restore.confirm}
          onConfirm={() => void restore(view.plan)}
          onCancel={() => setConfirming(false)}
        >
          {b.restore.confirmBody(view.plan.totals.insert, replace ? view.plan.totals.conflicts : 0)}
        </ConfirmDialog>
      )}
    </section>
  );
}

function Preview({
  plan,
  replace,
  onReplace,
  running,
  progress,
  onRestore,
  onCancel,
}: {
  plan: RestorePlan;
  replace: boolean;
  onReplace: (v: boolean) => void;
  running: boolean;
  progress: RestoreProgress | null;
  onRestore: () => void;
  onCancel: () => void;
}) {
  const r = b.restore;
  const conflicts = ENTITY_NAMES.flatMap((e) => plan.entities[e].conflicts);
  const blocked = ENTITY_NAMES.flatMap((e) => plan.entities[e].blocked);
  const rows = ENTITY_NAMES.filter((e) => {
    const p = plan.entities[e];
    return p.insert.length + p.identical + p.conflicts.length + p.blocked.length > 0;
  });
  const work = plan.totals.insert + (replace ? plan.totals.conflicts : 0);
  return (
    <div className="grid gap-4" data-testid="restore-preview">
      <p role="status" className="type-body-sm text-forest" data-testid="restore-valid">
        {r.valid(formatWhen(plan.createdAt))}
      </p>
      <h4 className="type-label text-ink-2">{r.previewTitle}</h4>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[34rem] type-body-sm" data-testid="restore-summary">
          <thead>
            <tr className="border-b border-line text-left text-ink-2">
              <th scope="col" className="py-2 pr-3 font-normal">{r.columns.entity}</th>
              <th scope="col" className="py-2 pr-3 text-right font-normal">{r.columns.inBackup}</th>
              <th scope="col" className="py-2 pr-3 text-right font-normal">{r.columns.insert}</th>
              <th scope="col" className="py-2 pr-3 text-right font-normal">{r.columns.identical}</th>
              <th scope="col" className="py-2 pr-3 text-right font-normal">{r.columns.conflicts}</th>
              <th scope="col" className="py-2 text-right font-normal">{r.columns.blocked}</th>
            </tr>
          </thead>
          <tbody className="num">
            {rows.map((e) => {
              const p = plan.entities[e];
              return (
                <tr key={e} className="border-b border-line">
                  <th scope="row" className="py-2 pr-3 text-left font-normal">{b.entities[e]}</th>
                  <td className="py-2 pr-3 text-right">{p.insert.length + p.identical + p.conflicts.length + p.blocked.length}</td>
                  <td className="py-2 pr-3 text-right">{p.insert.length}</td>
                  <td className="py-2 pr-3 text-right">{p.identical}</td>
                  <td className={cn("py-2 pr-3 text-right", p.conflicts.length > 0 && "text-alert-text")}>{p.conflicts.length}</td>
                  <td className={cn("py-2 text-right", p.blocked.length > 0 && "text-alert-text")}>{p.blocked.length}</td>
                </tr>
              );
            })}
            <tr className="font-medium">
              <th scope="row" className="py-2 pr-3 text-left">{r.totals}</th>
              <td className="py-2 pr-3 text-right">{plan.totals.inBackup}</td>
              <td className="py-2 pr-3 text-right" data-testid="restore-total-insert">{plan.totals.insert}</td>
              <td className="py-2 pr-3 text-right">{plan.totals.identical}</td>
              <td className="py-2 pr-3 text-right" data-testid="restore-total-conflicts">{plan.totals.conflicts}</td>
              <td className="py-2 text-right">{plan.totals.blocked}</td>
            </tr>
          </tbody>
        </table>
      </div>

      {conflicts.length > 0 && (
        <div className="grid gap-2" data-testid="restore-conflicts">
          <h4 className="type-label text-ink-2">{r.conflictsTitle}</h4>
          <p className="type-caption text-ink-2">{r.conflictsHelp}</p>
          <ul className="grid gap-1 type-body-sm">
            {conflicts.slice(0, CONFLICTS_SHOWN).map((c) => (
              <li key={`${c.entity}:${c.id}`}>
                <span className="text-ink-2">{b.entities[c.entity]}:</span> {c.label} <span className="type-caption text-ink-2">({r.conflictNewer[c.newer]})</span>
              </li>
            ))}
            {conflicts.length > CONFLICTS_SHOWN && <li className="type-caption text-ink-2">{r.moreConflicts(conflicts.length - CONFLICTS_SHOWN)}</li>}
          </ul>
          <label className="flex items-start gap-2.5 type-body-sm">
            <input type="checkbox" className="mt-0.5 size-4 accent-forest" checked={replace} onChange={(e) => onReplace(e.target.checked)} disabled={running} />
            <span>
              {r.replace(conflicts.length)}
              <span className="block type-caption text-ink-2">{r.replaceHelp}</span>
            </span>
          </label>
        </div>
      )}
      {blocked.length > 0 && (
        <div className="grid gap-2" data-testid="restore-blocked">
          <h4 className="type-label text-ink-2">{r.blockedTitle}</h4>
          <ul className="grid gap-1 type-body-sm">
            {blocked.slice(0, CONFLICTS_SHOWN).map((x) => (
              <li key={`${x.entity}:${x.id}`}>
                <span className="text-ink-2">{b.entities[x.entity]}:</span> {x.label} — <span className="type-caption">{r.blockedReasons[x.reason]}</span>
              </li>
            ))}
            {blocked.length > CONFLICTS_SHOWN && <li className="type-caption text-ink-2">{r.moreConflicts(blocked.length - CONFLICTS_SHOWN)}</li>}
          </ul>
        </div>
      )}
      <p className="type-caption text-ink-2">{r.preferences}</p>
      {work === 0 && <p className="type-body-sm">{r.nothing}</p>}
      {running ? (
        <p role="status" className="type-body-sm text-ink-2" data-testid="restore-progress">
          {r.stages[progress?.stage ?? "writing"]}
          {progress && progress.total > 0 ? ` (${progress.done}/${progress.total})` : "…"}
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" onClick={onRestore} disabled={work === 0}>
            {r.confirm}
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            {r.cancel}
          </Button>
        </div>
      )}
    </div>
  );
}

function Report({ report, onAgain }: { report: RestoreReport; onAgain: () => void }) {
  const r = b.restore;
  const keys = ["imported", "replaced", "identical", "conflictsKept", "blocked", "rejected", "pending", "changedMeanwhile", "verified"] as const;
  return (
    <div className="grid gap-3" data-testid="restore-report">
      <p role="status" className={cn("type-subheading", report.state === "done" ? "text-forest" : "text-alert-text")}>
        {report.state === "done" ? r.doneTitle : r.partialTitle}
      </p>
      <dl className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 type-body-sm">
        {keys
          .filter((k) => report[k] > 0 || k === "imported" || k === "verified")
          .map((k) => (
            <div key={k} className="contents">
              <dt className="text-ink-2">{r.report[k]}</dt>
              <dd className="num text-right" data-testid={`restore-report-${k}`}>
                {report[k]}
              </dd>
            </div>
          ))}
      </dl>
      {report.pending > 0 && <p className="type-caption text-ink-2">{r.pendingNote}</p>}
      {report.rejected > 0 && <p className="type-caption text-ink-2">{r.rejectedNote}</p>}
      <div>
        <Button variant="secondary" onClick={onAgain}>
          {r.again}
        </Button>
      </div>
    </div>
  );
}
