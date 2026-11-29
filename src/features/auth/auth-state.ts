"use client";

import { createContext, useContext } from "react";
import type { AuthErrorCode } from "@/lib/supabase/auth-service";
import type { AppError } from "@/lib/errors/app-error";
import type { ProfileUpdate, ProfileView } from "@/services/profile/profile-service";
import type { LegacySource, MigrationProgress } from "@/services/legacy/legacy-migration";

/**
 * The application's single view of "who is signed in and is their data ready" (Step 16).
 *
 * Supabase Auth is the only sign-in (the Step 10 local account was retired); Supabase is the
 * only data store. Components read this context through `useAuth()` / `useProfile()` and never
 * call Supabase or IndexedDB.
 */
export type AuthStatus =
  /** Supabase is not configured in this build: nothing can work (no local fallback). */
  | "not-configured"
  | "loading"
  | "signed-out"
  /** Signed in with an email that is not verified yet. */
  | "needs-verification"
  /** Step 18: first time — the encryption passphrase and recovery code are created. */
  | "needs-key-setup"
  /** Step 18: the account's data are encrypted; the keys must be unlocked on this device. */
  | "needs-unlock"
  /** This browser has data from the previous (IndexedDB) version that can be migrated. */
  | "needs-migration"
  /** Step 18: encrypting the data the server still holds in clear (from before Step 18). */
  | "encrypting"
  /** Signed in; loading the user's data from Supabase. */
  | "loading-data"
  /** Signed in, but the data could not be loaded (network, database not ready…). */
  | "data-error"
  | "signed-in";

export interface CloudIdentityView {
  userId: string;
  email: string;
  emailConfirmed: boolean;
}

/** A Supabase Auth failure, with a safe code (no provider message). */
export class CloudAuthError extends Error {
  constructor(readonly code: AuthErrorCode) {
    super(code);
    this.name = "CloudAuthError";
  }
}

export interface CloudActions {
  signIn(input: { email: string; password: string }): Promise<void>;
  signUp(input: { email: string; password: string; confirmation: string; fullName: string; preferredCurrency: string }): Promise<{ needsVerification: boolean }>;
  requestReset(email: string): Promise<void>;
  resendVerification(email: string): Promise<void>;
  /** After a recovery link: sets the new password (the recovery session is the proof). */
  completeReset(input: { newPassword: string; confirmation: string }): Promise<void>;
  /** Ends the session on every device ("global" sign-out). */
  signOutEverywhere(): Promise<void>;
}

export interface LegacyActions {
  /** Migrates one legacy source; `proof` is required for an unowned database with a local account. */
  migrate(source: LegacySource, proof?: { username: string; password: string }): Promise<void>;
  /** "These data are not mine": continue without migrating (the data stay untouched). */
  skip(): Promise<void>;
  /** Downloads a JSON copy of a legacy database before migrating (nothing leaves the device). */
  downloadBackup(source: LegacySource): Promise<void>;
}

/** Step 18: encryption keys (setup, unlock, recovery) and the one-time recovery code. */
export interface KeyActions {
  /** First setup; returns nothing — the recovery code is exposed in `recoveryCode` until acknowledged. */
  setup(passphrase: string, remember: boolean): Promise<void>;
  unlock(passphrase: string, remember: boolean): Promise<void>;
  /** Forgotten passphrase: recovery code + new passphrase (a NEW recovery code is issued). */
  recover(recoveryCode: string, newPassphrase: string, remember: boolean): Promise<void>;
  /** The user confirms the recovery code was saved: continue into the app. */
  acknowledgeRecoveryCode(): Promise<void>;
  /** Status "encrypting": retry, or continue for now (the migration resumes next time). */
  retryEncryption(): Promise<void>;
  skipEncryptionForNow(): void;
  /** Configuración → Cifrado (signed in, keys unlocked). */
  info(): Promise<EncryptionInfo | null>;
  changePassphrase(current: string, next: string): Promise<void>;
  /** Returns the new recovery code (shown once); the old one stops working. */
  newRecoveryCode(passphrase: string): Promise<string>;
  rotateDataKey(): Promise<void>;
  /** Returns the new recovery code (a root rotation replaces it). */
  rotateRootKey(passphrase: string): Promise<string>;
  forgetDevice(): Promise<void>;
}

export interface EncryptionInfo {
  activeKeyVersion: number;
  rootVersion: number;
  deviceRemembered: boolean;
  plaintextLeft: boolean;
}

export interface EncryptionProgressView {
  stage: "encrypting" | "verifying" | "done";
  done: number;
  total: number;
  error: AppError | null;
}

export interface AuthContextValue {
  status: AuthStatus;
  /** Profile and display preferences of the signed-in user. */
  view: ProfileView | null;
  identity: CloudIdentityView | null;
  /** Status "needs-migration": what can be migrated. */
  legacySources: LegacySource[];
  migrationProgress: MigrationProgress | null;
  /** Status "data-error": why the data could not be loaded. */
  dataError: AppError | null;
  /** Username of an unmigrated local account on this browser (hint on login/register). */
  localAccountHint: string | null;
  /** Set when a session ended on its own (expiry, logout elsewhere): shown on the login page. */
  endedReason: "expired" | null;
  /** The Auth server could not be reached when the page opened. */
  offline: boolean;
  signOut: () => Promise<void>;
  saveProfile: (update: ProfileUpdate) => Promise<ProfileView>;
  changePassword: (input: { current: string; next: string; confirmation: string }) => Promise<void>;
  /** Retry loading the data after a "data-error". */
  retryData: () => Promise<void>;
  cloud: CloudActions;
  legacy: LegacyActions;
  keys: KeyActions;
  /** Shown ONCE after setup/recovery, until acknowledged (never stored). */
  recoveryCode: string | null;
  encryption: EncryptionProgressView | null;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth needs <AuthProvider>");
  return ctx;
}

/** The signed-in user's global profile (inside protected routes it is always present). */
export function useProfile(): ProfileView | null {
  return useContext(AuthContext)?.view ?? null;
}
