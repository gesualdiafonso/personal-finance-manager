"use client";

import { useAuth } from "./auth-state";
import { CloudLoginScreen, CloudRegisterScreen, SetupRequiredScreen } from "./cloud-screens";

export { AuthFrame, PasswordInput } from "./auth-ui";

/**
 * Account screens. Since Step 16 the only sign-in is Supabase Auth (email + password); the
 * Step 10 local-account screens were retired with the local database.
 */
export function LoginScreen() {
  return useAuth().status === "not-configured" ? <SetupRequiredScreen /> : <CloudLoginScreen />;
}

export function RegisterScreen() {
  return useAuth().status === "not-configured" ? <SetupRequiredScreen /> : <CloudRegisterScreen />;
}
