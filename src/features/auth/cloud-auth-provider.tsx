"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import { getLocalDb, notifyDataChanged } from "@/hooks/use-local-data";
import { AppError, toAppError } from "@/lib/errors/app-error";
import { setNumericDateFormat } from "@/lib/formatting/date";
import type { AuthResult } from "@/lib/supabase/auth-service";
import {
  closeDataSession,
  configureDataTransport,
  openDataSession,
  getSyncEngine,
  SESSION_EXPIRED_EVENT,
  type DataTransport,
} from "@/services/cloud/data-session";
import { exportData } from "@/services/exchange/exchange";
import {
  detectLegacy,
  migrateLegacySource,
  skipClaimableSource,
  verifyLegacyOwnership,
  type LegacySource,
  type MigrationProgress,
} from "@/services/legacy/legacy-migration";
import { loadSessionView, updateProfile, type ProfileView } from "@/services/profile/profile-service";
import { openLocalStore } from "@/services/storage/local-store";
import { AuthContext, CloudAuthError, type AuthContextValue, type AuthStatus, type CloudActions, type CloudIdentityView, type EncryptionProgressView, type KeyActions, type LegacyActions } from "./auth-state";
import { getKeyring, lockKeyring, peekKeyring } from "@/services/crypto/keyring";
import {
  changePassphrase,
  fetchKeyMaterial,
  forgetDevice,
  isDeviceRemembered,
  recoverWithCode,
  regenerateRecoveryCode,
  resumePendingPurge,
  rotateDataKey,
  rotateRootKey,
  setupKeys,
  unlockFromDevice,
  unlockWithPassphrase,
} from "@/services/crypto/key-service";
import type { KeyMaterial } from "@/services/crypto/keys";
import { migrateToEncryption, needsEncryptionMigration } from "@/services/crypto/encryption-migration";
import * as actions from "./cloud-actions";

/**
 * Supabase Auth + Supabase data on the client (Steps 14 and 16). It never sees a token: it asks
 * the server who is signed in (GET /api/auth/session) and calls Server Actions for every change.
 * After sign-in: (1) data left by the previous IndexedDB version is offered for migration;
 * (2) the user's data are loaded from Supabase into the session's working copy (memory only).
 */
const CHECK_MS = 5 * 60_000;
const AUTH_CHANNEL = "aureon-auth";

const userSchema = z.object({ id: z.uuid(), email: z.string().max(320), emailConfirmed: z.boolean(), fullName: z.string().max(200) });
const sessionSchema = z.object({ state: z.literal("authenticated"), user: userSchema });
type SessionUser = z.infer<typeof userSchema>;
type SessionAnswer = { state: "authenticated"; user: SessionUser } | { state: "anonymous" } | { state: "unavailable" };

export async function fetchSessionState(fetchImpl: typeof fetch = fetch): Promise<SessionAnswer> {
  try {
    const response = await fetchImpl("/api/auth/session", { cache: "no-store", credentials: "same-origin", headers: { accept: "application/json" } });
    if (response.status === 401) return { state: "anonymous" };
    if (response.status !== 200) return { state: "unavailable" };
    const parsed = sessionSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : { state: "unavailable" };
  } catch {
    return { state: "unavailable" };
  }
}

const openLegacy = (name: string) => openLocalStore(undefined, name);

function unwrap<T extends object>(result: AuthResult<T>): T {
  if (!result.ok) throw new CloudAuthError(result.code);
  return result;
}

/** Username of an unmigrated local account in the unowned legacy database (hint only). */
async function findLocalAccountHint(): Promise<string | null> {
  try {
    const factory = indexedDB as IDBFactory & { databases?: () => Promise<{ name?: string }[]> };
    if (factory.databases && !(await factory.databases()).some((d) => d.name === "pfm-local")) return null;
    const db = await openLegacy("pfm-local");
    try {
      const owner = await db.get("device", "owner");
      if (owner && owner.key === "owner") return null;
      for (const profile of await db.getAll("profiles")) if (await db.get("credentials", profile.id)) return profile.username;
      return null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

interface State {
  status: AuthStatus;
  identity: CloudIdentityView | null;
  view: ProfileView | null;
  legacySources: LegacySource[];
  dataError: AppError | null;
  endedReason: "expired" | null;
  offline: boolean;
}

const INITIAL: State = { status: "loading", identity: null, view: null, legacySources: [], dataError: null, endedReason: null, offline: false };

/**
 * "This browser had a session" (no identity, no token: just "1"), so a session that ended while
 * the app was closed is explained on the login page (motivo=expired). Cleared on logout.
 */
export const HAD_SESSION_KEY = "aureon.had-session";
function hadSession(): boolean {
  try {
    return window.localStorage.getItem(HAD_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}
function markSession(on: boolean): void {
  try {
    if (on) window.localStorage.setItem(HAD_SESSION_KEY, "1");
    else window.localStorage.removeItem(HAD_SESSION_KEY);
  } catch {
    // storage blocked: only the explanation is lost
  }
}

/**
 * Step 17 — offline opening. The last VERIFIED identity of this browser (id + email + when the
 * server last confirmed it; never a token) lets the app open from the encrypted cache when the
 * server cannot be reached, for at most OFFLINE_GRACE_MS. Removed on logout; when the server is
 * reachable again it decides (an ended session signs out and deletes the cache).
 */
export const OFFLINE_IDENTITY_KEY = "aureon.offline-identity";
export const OFFLINE_GRACE_MS = 72 * 60 * 60_000;
const offlineIdentitySchema = z.strictObject({ userId: z.uuid(), email: z.string().max(320), verifiedAt: z.number() });
function rememberIdentity(identity: CloudIdentityView | null): void {
  try {
    if (identity) window.localStorage.setItem(OFFLINE_IDENTITY_KEY, JSON.stringify({ userId: identity.userId, email: identity.email, verifiedAt: Date.now() }));
    else window.localStorage.removeItem(OFFLINE_IDENTITY_KEY);
  } catch {
    // storage blocked: no offline opening
  }
}
function offlineIdentity(): CloudIdentityView | null {
  try {
    const parsed = offlineIdentitySchema.safeParse(JSON.parse(window.localStorage.getItem(OFFLINE_IDENTITY_KEY) ?? "null"));
    if (!parsed.success || Date.now() - parsed.data.verifiedAt > OFFLINE_GRACE_MS) return null;
    return { userId: parsed.data.userId, email: parsed.data.email, emailConfirmed: true };
  } catch {
    return null;
  }
}

export function CloudAuthProvider({ children, transport }: { children: ReactNode; transport: DataTransport }) {
  const [state, setState] = useState<State>(INITIAL);
  const [localAccountHint, setLocalAccountHint] = useState<string | null>(null);
  const [migrationProgress, setMigrationProgress] = useState<MigrationProgress | null>(null);
  const stateRef = useRef<State>(INITIAL);
  const sequence = useRef(0);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const skippedOwned = useRef(new Set<string>());
  // Step 18: key material of the account being unlocked; the one-time recovery code (memory only).
  const materialRef = useRef<{ material: KeyMaterial | null; purgePending: boolean }>({ material: null, purgePending: false });
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [encryption, setEncryption] = useState<EncryptionProgressView | null>(null);

  useEffect(() => {
    configureDataTransport(transport);
    return () => configureDataTransport(null);
  }, [transport]);

  const commit = useCallback((next: State) => {
    stateRef.current = next;
    setState(next);
    if (next.view) setNumericDateFormat(next.view.profile.dateFormat);
  }, []);

  const signedOut = useCallback(
    async (reason: "expired" | null, offline = false) => {
      // The working copy and the encrypted cache go; pending queued changes stay (encrypted,
      // bound to this user) and are sent at the next login.
      await closeDataSession();
      lockKeyring(); // Step 18: the unlocked keys leave memory
      setRecoveryCode(null);
      markSession(false);
      rememberIdentity(null);
      setLocalAccountHint(await findLocalAccountHint());
      commit({ ...INITIAL, status: "signed-out", endedReason: reason, offline });
    },
    [commit],
  );

  /** Loads the user's data from Supabase into the session's working copy. */
  const loadData = useCallback(
    async (identity: CloudIdentityView, seq: number, offline = false) => {
      commit({ ...stateRef.current, status: "loading-data", identity, legacySources: [], dataError: null });
      try {
        configureDataTransport(transport);
        const db = await openDataSession(identity.userId);
        const view = await loadSessionView(db.asLocalDb(), identity.userId);
        if (seq !== sequence.current) return;
        if (!offline && needsEncryptionMigration()) {
          // Step 18: the server still holds some of this user's text in clear (written before
          // Step 18): encrypt it now, verified record by record. Nothing is deleted.
          commit({ ...INITIAL, status: "encrypting", identity, view, offline });
          setEncryption({ stage: "encrypting", done: 0, total: 0, error: null });
          try {
            await migrateToEncryption(identity.userId, transport, (p) => setEncryption({ ...p, error: null }));
            setEncryption(null);
          } catch (error) {
            if (seq === sequence.current) setEncryption({ stage: "encrypting", done: 0, total: 0, error: toAppError(error) });
            return;
          }
          if (seq !== sequence.current) return;
          const fresh = await loadSessionView((await getLocalDb()), identity.userId);
          commit({ ...INITIAL, status: "signed-in", identity, view: fresh, offline });
          return;
        }
        commit({ ...INITIAL, status: "signed-in", identity, view, offline });
      } catch (error) {
        if (seq !== sequence.current) return;
        commit({ ...INITIAL, status: "data-error", identity, dataError: toAppError(error) });
      }
    },
    [commit, transport],
  );

  /**
   * Step 18: the account's keys must be unlocked before any data is loaded. True = unlocked;
   * false = a key screen (setup / unlock) is now showing, or (offline) nothing can be opened.
   */
  const ensureKeys = useCallback(
    async (identity: CloudIdentityView, seq: number, offline = false): Promise<boolean> => {
      try {
        getKeyring(identity.userId);
        return true;
      } catch {
        // locked: continue
      }
      let fetched: { material: KeyMaterial | null; purgePending: boolean } | null = null;
      if (!offline) {
        try {
          configureDataTransport(transport);
          fetched = await fetchKeyMaterial(transport);
        } catch (error) {
          const e = toAppError(error);
          if (e.code !== "NETWORK_UNAVAILABLE") {
            if (seq === sequence.current) commit({ ...INITIAL, status: "data-error", identity, dataError: e });
            return false;
          }
        }
      }
      if (seq !== sequence.current) return false;
      if (fetched && !fetched.material) {
        commit({ ...INITIAL, status: "needs-key-setup", identity });
        return false;
      }
      const fromDevice = await unlockFromDevice(identity.userId, fetched?.material ?? null);
      if (fromDevice) {
        if (fetched?.purgePending) await resumePendingPurge(identity.userId, transport, true).catch(() => undefined);
        return true;
      }
      if (!fetched) {
        // Offline and this device does not remember the keys: nothing can be decrypted.
        commit({ ...INITIAL, status: "data-error", identity, dataError: new AppError("NETWORK_UNAVAILABLE", "Offline and the keys are not on this device") });
        return false;
      }
      materialRef.current = fetched;
      commit({ ...INITIAL, status: "needs-unlock", identity });
      return false;
    },
    [commit, transport],
  );

  /** After the keys: data left by the previous version (IndexedDB), then the cloud data. */
  const continueAfterKeys = useCallback(
    async (identity: CloudIdentityView, seq: number) => {
      const sources = (await detectLegacy(identity.userId, openLegacy).catch(() => [] as LegacySource[])).filter((s) => !skippedOwned.current.has(s.dbName));
      if (seq !== sequence.current) return;
      if (sources.length > 0) {
        commit({ ...INITIAL, status: "needs-migration", identity, legacySources: sources });
        return;
      }
      await loadData(identity, seq);
    },
    [commit, loadData],
  );

  const enter = useCallback(
    async (user: SessionUser, seq: number) => {
      const identity: CloudIdentityView = { userId: user.id, email: user.email, emailConfirmed: user.emailConfirmed };
      markSession(true);
      if (user.emailConfirmed) rememberIdentity(identity);
      if (!user.emailConfirmed) {
        if (seq === sequence.current) commit({ ...INITIAL, status: "needs-verification", identity });
        return;
      }
      if (!(await ensureKeys(identity, seq))) return;
      await continueAfterKeys(identity, seq);
    },
    [commit, ensureKeys, continueAfterKeys],
  );

  const resolve = useCallback(async () => {
    const seq = ++sequence.current;
    const answer = await fetchSessionState();
    if (seq !== sequence.current) return;
    const before = stateRef.current;
    const wasIn = before.status !== "loading" && before.status !== "signed-out";
    if (answer.state === "authenticated") {
      const same = before.identity?.userId === answer.user.id;
      if (same && (before.status === "signed-in" || before.status === "needs-migration" || before.status === "loading-data" || before.status === "needs-key-setup" || before.status === "needs-unlock" || before.status === "encrypting")) {
        // Still valid (the server confirmed it): refresh the offline grace, leave offline mode,
        // and let a sync paused by an expired session continue.
        rememberIdentity(before.identity);
        if (before.offline) commit({ ...stateRef.current, offline: false });
        if (getSyncEngine()?.getStatus().state === "paused") getSyncEngine()?.resume();
        return;
      }
      if (!same) await closeDataSession();
      await enter(answer.user, seq);
      return;
    }
    if (answer.state === "anonymous") {
      await signedOut(wasIn || hadSession() ? "expired" : null);
      return;
    }
    // Unreachable: keep what is on screen. On first load, open offline from the encrypted
    // cache if this browser's last verified user is recent enough; otherwise say so.
    if (wasIn) return;
    const remembered = offlineIdentity();
    if (remembered) {
      // Offline: only a device that remembers the keys can open the encrypted copy.
      if (await ensureKeys(remembered, seq, true)) await loadData(remembered, seq, true);
      return;
    }
    await signedOut(null, true);
  }, [enter, signedOut, ensureKeys, loadData, commit]);

  useEffect(() => {
    void resolve().catch(() => void signedOut(null));
    const recheck = () => void resolve().catch(() => undefined);
    const timer = window.setInterval(recheck, CHECK_MS);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      recheck(); // (the sync engine pulls other devices' changes on its own when back in front)
    };
    const onOnline = () => recheck();
    const onExpired = () => recheck();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    if (typeof BroadcastChannel !== "undefined") {
      channelRef.current = new BroadcastChannel(AUTH_CHANNEL);
      channelRef.current.onmessage = recheck;
    }
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
      channelRef.current?.close();
      channelRef.current = null;
    };
  }, [resolve, signedOut]);

  // Profile changes made through the data layer (this tab or a reload): refresh the view.
  useEffect(() => {
    const refresh = () => {
      const current = stateRef.current;
      if (current.status !== "signed-in" || !current.identity) return;
      void getLocalDb()
        .then((db) => loadSessionView(db, current.identity!.userId))
        .then((view) => stateRef.current.status === "signed-in" && commit({ ...stateRef.current, view }))
        .catch(() => undefined);
    };
    window.addEventListener("pfm:data-changed", refresh);
    window.addEventListener("aureon:data-reloaded", refresh);
    return () => {
      window.removeEventListener("pfm:data-changed", refresh);
      window.removeEventListener("aureon:data-reloaded", refresh);
    };
  }, [commit]);

  const broadcast = useCallback(() => channelRef.current?.postMessage("changed"), []);

  const cloud = useMemo<CloudActions>(
    () => ({
      async signIn(input) {
        unwrap(await actions.cloudSignIn(input));
        await resolve();
        broadcast();
      },
      async signUp(input) {
        const result = unwrap(await actions.cloudSignUp(input));
        if (!result.needsVerification) {
          await resolve();
          broadcast();
        }
        return { needsVerification: result.needsVerification };
      },
      async requestReset(email) {
        unwrap(await actions.cloudRequestReset({ email }));
      },
      async resendVerification(email) {
        unwrap(await actions.cloudResendVerification({ email }));
      },
      async completeReset(input) {
        unwrap(await actions.cloudChangePassword({ newPassword: input.newPassword, confirmation: input.confirmation }));
        await resolve();
        broadcast();
      },
      async signOutEverywhere() {
        await actions.cloudSignOut("global").catch(() => undefined);
        await signedOut(null);
        broadcast();
      },
    }),
    [resolve, broadcast, signedOut],
  );

  const legacy = useMemo<LegacyActions>(
    () => ({
      async migrate(source, proof) {
        const identity = stateRef.current.identity;
        if (!identity) throw new CloudAuthError("session-missing");
        if (source.access === "claimable" && source.localUsername !== null) {
          if (!proof) throw new AppError("AUTH_FAILED", "The local password is required");
          const db = await openLegacy(source.dbName);
          try {
            await verifyLegacyOwnership(db, proof);
          } finally {
            db.close();
          }
        }
        setMigrationProgress({ stage: "validating", done: 0, total: 0 });
        try {
          await migrateLegacySource(source, identity.userId, transport, openLegacy, { onProgress: setMigrationProgress });
        } finally {
          setMigrationProgress(null);
        }
        const seq = ++sequence.current;
        const remaining = await detectLegacy(identity.userId, openLegacy);
        if (remaining.length > 0) commit({ ...stateRef.current, legacySources: remaining });
        else await loadData(identity, seq);
      },
      async skip() {
        const current = stateRef.current;
        if (!current.identity) return;
        for (const s of current.legacySources) {
          if (s.access === "claimable") skipClaimableSource(current.identity.userId);
          else skippedOwned.current.add(s.dbName); // asked again at the next sign-in
        }
        await loadData(current.identity, ++sequence.current);
      },
      async downloadBackup(source) {
        const db = await openLegacy(source.dbName);
        try {
          const file = await exportData(db);
          const blob = new Blob([JSON.stringify(file, null, 2)], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = `aureon-copia-local-${file.exportedAt.slice(0, 10)}.json`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
        } finally {
          db.close();
        }
      },
    }),
    [transport, commit, loadData],
  );

  const keys = useMemo<KeyActions>(
    () => ({
      async setup(passphrase, remember) {
        const identity = stateRef.current.identity;
        if (!identity) throw new CloudAuthError("session-missing");
        configureDataTransport(transport);
        const result = await setupKeys(identity.userId, passphrase, transport, { remember });
        setRecoveryCode(result.recoveryCode); // shown once by the setup screen
      },
      async unlock(passphrase, remember) {
        const identity = stateRef.current.identity;
        const { material, purgePending } = materialRef.current;
        if (!identity || !material) throw new CloudAuthError("session-missing");
        await unlockWithPassphrase(identity.userId, material, passphrase, { remember });
        if (purgePending) await resumePendingPurge(identity.userId, transport, true).catch(() => undefined);
        await continueAfterKeys(identity, ++sequence.current);
      },
      async recover(code, newPassphrase, remember) {
        const identity = stateRef.current.identity;
        const { material } = materialRef.current;
        if (!identity || !material) throw new CloudAuthError("session-missing");
        const result = await recoverWithCode(identity.userId, material, code, newPassphrase, transport, { remember });
        setRecoveryCode(result.recoveryCode);
      },
      async acknowledgeRecoveryCode() {
        const identity = stateRef.current.identity;
        setRecoveryCode(null);
        if (identity) await continueAfterKeys(identity, ++sequence.current);
      },
      async retryEncryption() {
        const identity = stateRef.current.identity;
        if (identity) await loadData(identity, ++sequence.current);
      },
      skipEncryptionForNow() {
        // The data stay usable; what is still in clear on the server is encrypted next time.
        const current = stateRef.current;
        setEncryption(null);
        if (current.identity && current.view) commit({ ...current, status: "signed-in" });
      },
      async info() {
        const identity = stateRef.current.identity;
        const k = peekKeyring();
        if (!identity || !k || k.userId !== identity.userId) return null;
        return { activeKeyVersion: k.activeKeyVersion, rootVersion: k.rootVersion, deviceRemembered: await isDeviceRemembered(identity.userId), plaintextLeft: needsEncryptionMigration() };
      },
      async changePassphrase(current, next) {
        const identity = stateRef.current.identity;
        if (!identity) throw new CloudAuthError("session-missing");
        await changePassphrase(identity.userId, current, next, transport);
      },
      async newRecoveryCode(passphrase) {
        const identity = stateRef.current.identity;
        if (!identity) throw new CloudAuthError("session-missing");
        return regenerateRecoveryCode(identity.userId, passphrase, transport);
      },
      async rotateDataKey() {
        const identity = stateRef.current.identity;
        if (!identity) throw new CloudAuthError("session-missing");
        await rotateDataKey(identity.userId, transport);
      },
      async rotateRootKey(passphrase) {
        const identity = stateRef.current.identity;
        if (!identity) throw new CloudAuthError("session-missing");
        return (await rotateRootKey(identity.userId, passphrase, transport)).recoveryCode;
      },
      async forgetDevice() {
        const identity = stateRef.current.identity;
        if (identity) await forgetDevice(identity.userId);
      },
    }),
    [transport, continueAfterKeys, loadData, commit],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      status: state.status,
      view: state.view,
      identity: state.identity,
      legacySources: state.legacySources,
      migrationProgress,
      dataError: state.dataError,
      localAccountHint,
      endedReason: state.endedReason,
      offline: state.offline,
      async signOut() {
        // Last chance to send pending changes (briefly); whatever stays is kept encrypted for
        // this user's next login. Then the server session ends (this device only — other
        // devices keep theirs) and the working copy and the cache are dropped.
        const engine = getSyncEngine();
        if (engine && engine.getStatus().pending > 0) await Promise.race([engine.syncNow("logout"), new Promise((r) => setTimeout(r, 3000))]).catch(() => undefined);
        await actions.cloudSignOut("local").catch(() => undefined);
        await signedOut(null);
        broadcast();
      },
      async saveProfile(update) {
        const current = stateRef.current;
        if (current.status !== "signed-in" || !current.identity) throw new CloudAuthError("session-missing");
        const view = await updateProfile(await getLocalDb(), current.identity.userId, update);
        commit({ ...stateRef.current, view });
        notifyDataChanged();
        return view;
      },
      async changePassword(input) {
        unwrap(await actions.cloudChangePassword({ currentPassword: input.current, newPassword: input.next, confirmation: input.confirmation }));
        broadcast();
      },
      async retryData() {
        const identity = stateRef.current.identity;
        if (identity) await loadData(identity, ++sequence.current);
        else await resolve();
      },
      cloud,
      legacy,
      keys,
      recoveryCode,
      encryption,
    }),
    [state, migrationProgress, localAccountHint, cloud, legacy, keys, recoveryCode, encryption, signedOut, broadcast, commit, loadData, resolve],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
