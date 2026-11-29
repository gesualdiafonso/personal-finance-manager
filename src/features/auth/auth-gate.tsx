"use client";

import { useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "./auth-state";
import { AuthSplash } from "./auth-ui";
import { DataErrorScreen, LegacyMigrationScreen, SetupRequiredScreen, VerificationPendingScreen } from "./cloud-screens";
import { EncryptingScreen, KeySetupScreen, UnlockScreen } from "./encryption-screens";
import { LOGIN_PATH, safeNext } from "./paths";

export { LOGIN_PATH, REGISTER_PATH, safeNext } from "./paths";

export { AuthSplash } from "./auth-ui";

/**
 * Protects every route of the application group: nothing inside it — navigation included —
 * renders until a valid session is confirmed. Without one, it sends the user to /entrar —
 * always the login screen first — remembering the page asked for.
 * The proxy already refused the request on the server (Step 14); this gate also covers the
 * migration of data left by the previous version, an unverified email, the loading of the
 * user's data from Supabase and its failure. The static HTML of these routes holds only this splash.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const { status, endedReason } = useAuth();
  const router = useRouter();
  useEffect(() => {
    if (status !== "signed-out") return;
    const next = safeNext(window.location.pathname + window.location.search + window.location.hash);
    const params = new URLSearchParams();
    if (next !== "/") params.set("next", next);
    if (endedReason === "expired") params.set("motivo", "expired");
    const query = params.toString();
    router.replace(query ? `${LOGIN_PATH}?${query}` : LOGIN_PATH);
  }, [status, router, endedReason]);
  if (status === "not-configured") return <SetupRequiredScreen />;
  if (status === "needs-key-setup") return <KeySetupScreen />;
  if (status === "needs-unlock") return <UnlockScreen />;
  if (status === "encrypting") return <EncryptingScreen />;
  if (status === "needs-migration") return <LegacyMigrationScreen />;
  if (status === "needs-verification") return <VerificationPendingScreen />;
  if (status === "data-error") return <DataErrorScreen />;
  if (status !== "signed-in") return <AuthSplash />;
  return <>{children}</>;
}
