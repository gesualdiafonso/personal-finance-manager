"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { isAppError } from "@/lib/errors/app-error";
import { es } from "@/lib/i18n/es";
import { MIN_PASSPHRASE_LENGTH } from "@/services/crypto/keys";
import { useAuth } from "./auth-state";
import { AuthFrame, PasswordInput } from "./auth-ui";
import { cloudErrorMessage } from "./cloud-screens";

/**
 * Step 18 — key screens: first setup (passphrase + one-time recovery code), unlock on a device
 * that does not remember the keys, recovery with the code, and the encryption of the data the
 * server still holds in clear. The passphrase and the code never leave this browser in clear.
 */
const e = es.encryption;

function keyError(error: unknown): string {
  if (isAppError(error) && error.code === "AUTH_FAILED") return e.wrong;
  return cloudErrorMessage(error);
}

function Remember({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-start gap-2.5 type-body-sm">
      <input type="checkbox" name="remember" className="mt-0.5 size-4 accent-forest" checked={value} onChange={(ev) => onChange(ev.target.checked)} />
      <span>
        {e.remember}
        <span className="block type-caption text-ink-2">{e.rememberHelp}</span>
      </span>
    </label>
  );
}

/** Shown once after setup or recovery; continues only when the last group is typed back. */
export function RecoveryCodePanel({ code, onSaved }: { code: string; onSaved: () => Promise<void> }) {
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const last = code.split("-").at(-1)!;
  return (
    <div className="grid gap-4" data-testid="recovery-code-panel">
      <p className="rounded-md border border-line bg-paper-2 p-4 text-center font-mono text-lg tracking-wider select-all" data-testid="recovery-code">
        {code}
      </p>
      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          void navigator.clipboard?.writeText(code).then(() => setCopied(true)).catch(() => undefined);
        }}
      >
        {copied ? e.codeCopied : e.codeCopy}
      </Button>
      <p className="type-body-sm text-alert-text">{e.codeWarning}</p>
      <form
        className="grid gap-3"
        aria-label={e.codeTitle}
        noValidate
        onSubmit={(ev) => {
          ev.preventDefault();
          if (typed.trim().toUpperCase() !== last) {
            setError(e.codeConfirmWrong);
            return;
          }
          setBusy(true);
          void onSaved().finally(() => setBusy(false));
        }}
      >
        <Field label={e.codeConfirmLabel} error={error ?? undefined}>
          {(p) => <Input {...p} name="lastGroup" autoComplete="off" autoCapitalize="characters" spellCheck={false} value={typed} onChange={(ev) => setTyped(ev.target.value)} />}
        </Field>
        <Button type="submit" variant="primary" disabled={busy} aria-busy={busy}>
          {e.codeSaved}
        </Button>
      </form>
    </div>
  );
}

export function KeySetupScreen() {
  const { keys, recoveryCode, signOut } = useAuth();
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (recoveryCode) {
    return (
      <AuthFrame title={e.codeTitle} lead={e.codeLead} note={e.setupNote} footer={null}>
        <RecoveryCodePanel code={recoveryCode} onSaved={() => keys.acknowledgeRecoveryCode()} />
      </AuthFrame>
    );
  }
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (passphrase.length < MIN_PASSPHRASE_LENGTH) return setError(e.passphraseShort);
    if (passphrase !== confirmation) return setError(e.passphraseMismatch);
    setError(null);
    setBusy(true);
    void keys
      .setup(passphrase, remember)
      .catch((err: unknown) => setError(keyError(err)))
      .finally(() => {
        setBusy(false);
        setPassphrase("");
        setConfirmation("");
      });
  };
  return (
    <AuthFrame
      title={e.setupTitle}
      lead={e.setupLead}
      note={e.setupNote}
      footer={
        <Button type="button" variant="ghost" onClick={() => void signOut()}>
          {es.profile.logout}
        </Button>
      }
    >
      <form aria-label={e.setupTitle} className="grid gap-5" onSubmit={submit} noValidate data-testid="key-setup">
        <Field label={e.passphrase} help={e.passphraseHelp} error={error ?? undefined}>
          {(p) => <PasswordInput fieldProps={p} name="passphrase" autoComplete="new-password" value={passphrase} onChange={setPassphrase} />}
        </Field>
        <Field label={e.passphraseConfirm}>{(p) => <PasswordInput fieldProps={p} name="passphraseConfirm" autoComplete="new-password" value={confirmation} onChange={setConfirmation} />}</Field>
        <Remember value={remember} onChange={setRemember} />
        <Button type="submit" variant="primary" disabled={busy} aria-busy={busy}>
          {busy ? e.creating : e.create}
        </Button>
      </form>
    </AuthFrame>
  );
}

export function UnlockScreen() {
  const { keys, recoveryCode, signOut } = useAuth();
  const [mode, setMode] = useState<"unlock" | "recover">("unlock");
  const [passphrase, setPassphrase] = useState("");
  const [code, setCode] = useState("");
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (recoveryCode) {
    return (
      <AuthFrame title={e.codeTitle} lead={e.codeLead} note={e.setupNote} footer={null}>
        <RecoveryCodePanel code={recoveryCode} onSaved={() => keys.acknowledgeRecoveryCode()} />
      </AuthFrame>
    );
  }
  const run = (work: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    void work()
      .catch((err: unknown) => setError(keyError(err)))
      .finally(() => {
        setBusy(false);
        setPassphrase("");
      });
  };
  const footer = (
    <Button type="button" variant="ghost" onClick={() => void signOut()}>
      {es.profile.logout}
    </Button>
  );
  if (mode === "recover") {
    return (
      <AuthFrame title={e.recoverTitle} lead={e.recoverLead} note={e.setupNote} footer={footer}>
        <form
          aria-label={e.recoverTitle}
          className="grid gap-5"
          noValidate
          data-testid="key-recover"
          onSubmit={(ev) => {
            ev.preventDefault();
            if (passphrase.length < MIN_PASSPHRASE_LENGTH) return setError(e.passphraseShort);
            run(() => keys.recover(code, passphrase, remember));
          }}
        >
          <Field label={e.recoveryCode} error={error ?? undefined}>
            {(p) => <Input {...p} name="recoveryCode" autoComplete="off" autoCapitalize="characters" spellCheck={false} value={code} onChange={(ev) => setCode(ev.target.value)} />}
          </Field>
          <Field label={e.newPassphrase} help={e.passphraseHelp}>
            {(p) => <PasswordInput fieldProps={p} name="newPassphrase" autoComplete="new-password" value={passphrase} onChange={setPassphrase} />}
          </Field>
          <Remember value={remember} onChange={setRemember} />
          <Button type="submit" variant="primary" disabled={busy} aria-busy={busy}>
            {e.recover}
          </Button>
          <Button type="button" variant="ghost" onClick={() => setMode("unlock")}>
            {e.backToUnlock}
          </Button>
        </form>
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title={e.unlockTitle} lead={e.unlockLead} note={e.setupNote} footer={footer}>
      <form
        aria-label={e.unlockTitle}
        className="grid gap-5"
        noValidate
        data-testid="key-unlock"
        onSubmit={(ev) => {
          ev.preventDefault();
          run(() => keys.unlock(passphrase, remember));
        }}
      >
        <Field label={e.passphrase} error={error ?? undefined}>
          {(p) => <PasswordInput fieldProps={p} name="passphrase" autoComplete="current-password" value={passphrase} onChange={setPassphrase} />}
        </Field>
        <Remember value={remember} onChange={setRemember} />
        <Button type="submit" variant="primary" disabled={busy} aria-busy={busy}>
          {busy ? e.unlocking : e.unlock}
        </Button>
        <Button type="button" variant="ghost" onClick={() => setMode("recover")}>
          {e.forgot}
        </Button>
      </form>
    </AuthFrame>
  );
}

export function EncryptingScreen() {
  const { encryption, keys } = useAuth();
  const [busy, setBusy] = useState(false);
  return (
    <AuthFrame title={e.encryptingTitle} lead={e.encryptingLead} note={e.setupNote} footer={null}>
      <div className="grid gap-4" data-testid="encrypting">
        {encryption?.error ? (
          <>
            <p role="alert" className="type-body-sm text-alert-text">
              {e.encryptingFailed}
            </p>
            <Button
              type="button"
              variant="primary"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void keys.retryEncryption().finally(() => setBusy(false));
              }}
            >
              {e.retry}
            </Button>
            <Button type="button" variant="ghost" onClick={() => keys.skipEncryptionForNow()}>
              {e.later}
            </Button>
          </>
        ) : (
          <p role="status" className="type-body-sm text-ink-2">
            {e.stages[encryption?.stage ?? "encrypting"]}
            {encryption && encryption.total > 0 ? ` (${encryption.done}/${encryption.total})` : ""}
          </p>
        )}
      </div>
    </AuthFrame>
  );
}
