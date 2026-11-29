"use client";

import { useMemo, type ReactNode } from "react";
import { serverActionTransport } from "@/features/data/cloud-transport";
import { AppError } from "@/lib/errors/app-error";
import { parseSupabaseConfig } from "@/lib/supabase/config";
import { AuthContext, type AuthContextValue } from "./auth-state";
import { CloudAuthProvider } from "./cloud-auth-provider";

export { useAuth, useProfile } from "./auth-state";

/**
 * Step 16: Supabase is required — it is both the sign-in and the data store. A build without the
 * public Supabase configuration shows a "configuration required" screen; there is no local
 * account or local database to fall back to (D-16-01).
 */
export const SUPABASE_CONFIGURED = parseSupabaseConfig().status === "configured";

export function AuthProvider({ children }: { children: ReactNode }) {
  return SUPABASE_CONFIGURED ? <CloudAuthProvider transport={serverActionTransport}>{children}</CloudAuthProvider> : <NotConfiguredProvider>{children}</NotConfiguredProvider>;
}

function NotConfiguredProvider({ children }: { children: ReactNode }) {
  const value = useMemo<AuthContextValue>(() => {
    const refuse = async (): Promise<never> => {
      throw new AppError("CLOUD_NOT_READY", "Supabase is not configured");
    };
    return {
      status: "not-configured",
      view: null,
      identity: null,
      legacySources: [],
      migrationProgress: null,
      dataError: null,
      localAccountHint: null,
      endedReason: null,
      offline: false,
      signOut: refuse,
      saveProfile: refuse,
      changePassword: refuse,
      retryData: refuse,
      cloud: { signIn: refuse, signUp: refuse, requestReset: refuse, resendVerification: refuse, completeReset: refuse, signOutEverywhere: refuse },
      legacy: { migrate: refuse, skip: refuse, downloadBackup: refuse },
      keys: { setup: refuse, unlock: refuse, recover: refuse, acknowledgeRecoveryCode: refuse, retryEncryption: refuse, skipEncryptionForNow: () => undefined, info: async () => null, changePassphrase: refuse, newRecoveryCode: refuse, rotateDataKey: refuse, rotateRootKey: refuse, forgetDevice: refuse },
      recoveryCode: null,
      encryption: null,
    };
  }, []);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
