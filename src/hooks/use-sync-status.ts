"use client";

import { useSyncExternalStore } from "react";
import { getSyncEngine, SYNC_SESSION_EVENT } from "@/services/cloud/data-session";
import type { SyncEngine, SyncStatus } from "@/services/sync/sync-engine";

/** Follows the engine of the current session (it changes at login/logout) and its status. */
function subscribe(onChange: () => void): () => void {
  let unsubscribe = getSyncEngine()?.subscribe(onChange);
  const onSession = () => {
    unsubscribe?.();
    unsubscribe = getSyncEngine()?.subscribe(onChange);
    onChange();
  };
  window.addEventListener(SYNC_SESSION_EVENT, onSession);
  return () => {
    unsubscribe?.();
    window.removeEventListener(SYNC_SESSION_EVENT, onSession);
  };
}
const snapshot = () => getSyncEngine()?.getStatus() ?? null;
const serverSnapshot = () => null;

/** The signed-in session's synchronization status (null without a session). */
export function useSyncStatus(): { status: SyncStatus | null; engine: SyncEngine | null } {
  const status = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  return { status, engine: status ? getSyncEngine() : null };
}
