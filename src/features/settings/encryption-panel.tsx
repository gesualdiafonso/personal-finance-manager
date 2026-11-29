"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { isAppError } from "@/lib/errors/app-error";
import { es } from "@/lib/i18n/es";
import { MIN_PASSPHRASE_LENGTH } from "@/services/crypto/keys";
import { useAuth, type EncryptionInfo } from "@/features/auth/auth-state";
import { PasswordInput } from "@/features/auth/auth-ui";
import { cloudErrorMessage } from "@/features/auth/cloud-screens";

const e = es.encryption;
type Action = "change" | "code" | "root" | null;

/**
 * Configuración → Cifrado (Step 18): state of the keys and the key operations. Every operation
 * that replaces a secret asks for the current passphrase; a new recovery code is shown once.
 * Hidden when the app is not signed in to the cloud.
 */
export function EncryptionPanel() {
  const { status, keys } = useAuth();
  const [info, setInfo] = useState<EncryptionInfo | null>(null);
  const [action, setAction] = useState<Action>(null);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);

  const refresh = useCallback(() => void keys.info().then(setInfo).catch(() => setInfo(null)), [keys]);
  useEffect(() => {
    if (status === "signed-in") refresh();
  }, [status, refresh]);
  if (status !== "signed-in" || !info) return null;

  const run = async (work: () => Promise<string | void>) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await work();
      if (typeof result === "string") setCode(result);
      setMessage(e.done);
      setAction(null);
    } catch (err) {
      setError(isAppError(err) && err.code === "AUTH_FAILED" ? e.wrong : cloudErrorMessage(err));
    } finally {
      setBusy(false);
      setCurrent("");
      setNext("");
      refresh();
    }
  };

  return (
    <section aria-labelledby="cifrado" className="grid gap-4 border-t border-line py-6 desktop:grid-cols-12 desktop:gap-6" data-testid="encryption-panel">
      <div className="desktop:col-span-4">
        <h2 id="cifrado" className="type-heading">
          {e.panelTitle}
        </h2>
        <p className="type-body-sm text-ink-2">{e.panelHint}</p>
        <p className="mt-2 type-caption text-ink-2">{e.setupNote}</p>
      </div>
      <div className="grid min-w-0 content-start gap-3 desktop:col-span-8">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 type-body-sm">
          <dt className="text-ink-2">{e.status}</dt>
          <dd>
            <Badge tone="positive">{e.statusOn}</Badge>
          </dd>
          <dt className="text-ink-2">{e.keyVersion}</dt>
          <dd data-testid="encryption-key-version">k{info.activeKeyVersion}</dd>
          <dt className="text-ink-2">{e.rootVersion}</dt>
          <dd>{info.rootVersion}</dd>
          <dt className="text-ink-2">{e.deviceRemembered}</dt>
          <dd>{info.deviceRemembered ? e.deviceYes : e.deviceNo}</dd>
          <dt className="text-ink-2">{e.migration}</dt>
          <dd>{info.plaintextLeft ? e.migrationPending : e.migrationDone}</dd>
        </dl>

        {code && (
          <div className="grid gap-2 rounded-md border border-line bg-paper-2 p-4" data-testid="encryption-new-code">
            <p className="type-body-sm">{e.codeLead}</p>
            <p className="text-center font-mono text-lg tracking-wider select-all">{code}</p>
            <p className="type-caption text-alert-text">{e.codeWarning}</p>
            <Button type="button" variant="secondary" onClick={() => setCode(null)}>
              {e.codeSaved}
            </Button>
          </div>
        )}

        {action ? (
          <form
            className="grid gap-3"
            aria-label={action === "change" ? e.changePassphrase : action === "code" ? e.newCode : e.rotateRoot}
            noValidate
            onSubmit={(ev) => {
              ev.preventDefault();
              if (action === "change") {
                if (next.length < MIN_PASSPHRASE_LENGTH) return setError(e.passphraseShort);
                const [c, n] = [current, next];
                return void run(() => keys.changePassphrase(c, n));
              }
              const c = current;
              void run(() => (action === "code" ? keys.newRecoveryCode(c) : keys.rotateRootKey(c)));
            }}
          >
            {action === "root" && <p className="type-caption text-ink-2">{e.rotateRootHint}</p>}
            <Field label={e.currentPassphrase} error={error}>
              {(p) => <PasswordInput fieldProps={p} name="currentPassphrase" autoComplete="current-password" value={current} onChange={setCurrent} />}
            </Field>
            {action === "change" && (
              <Field label={e.newPassphrase} help={e.passphraseHelp}>
                {(p) => <PasswordInput fieldProps={p} name="newPassphrase" autoComplete="new-password" value={next} onChange={setNext} />}
              </Field>
            )}
            <div className="flex flex-wrap gap-3">
              <Button type="submit" variant="primary" disabled={busy} aria-busy={busy}>
                {e.confirm}
              </Button>
              <Button type="button" variant="ghost" onClick={() => (setAction(null), setError(null))}>
                {e.cancel}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap gap-3">
            <Button type="button" variant="secondary" onClick={() => setAction("change")}>
              {e.changePassphrase}
            </Button>
            <Button type="button" variant="secondary" onClick={() => setAction("code")}>
              {e.newCode}
            </Button>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void run(() => keys.rotateDataKey())} title={e.rotateDataHint}>
              {e.rotateData}
            </Button>
            <Button type="button" variant="secondary" onClick={() => setAction("root")}>
              {e.rotateRoot}
            </Button>
            {info.deviceRemembered && (
              <Button type="button" variant="ghost" disabled={busy} onClick={() => void run(() => keys.forgetDevice())}>
                {e.forget}
              </Button>
            )}
          </div>
        )}
        {!action && error && (
          <p role="alert" className="type-body-sm text-alert-text">
            {error}
          </p>
        )}
        {message && (
          <p role="status" className="type-body-sm text-ink">
            {message}
          </p>
        )}
      </div>
    </section>
  );
}
