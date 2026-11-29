"use client";

import { useCallback, useEffect, useRef, useState, type DependencyList } from "react";
import { toAppError, type AppError } from "@/lib/errors/app-error";
import { createRepositories, type Repositories } from "@/services/repositories/repositories";
import { closeDataSession, DATA_RELOADED_EVENT, getSessionDb, getSyncEngine } from "@/services/cloud/data-session";
import { forgetKeys } from "@/services/sync/sync-crypto";
import { closeSyncDb } from "@/services/sync/sync-store";
import type { LocalDb } from "@/services/storage/local-store";

/**
 * The interface's only door to the user's data (Step 16 — Supabase is the source of truth).
 *
 * `getLocalDb()` returns the signed-in user's working copy (in memory), loaded from Supabase
 * when the session starts. Reads are local and instant; every write goes through the
 * repositories and the sync engine: sent to Supabase, or — offline — kept in the encrypted
 * queue and sent later (Step 17). After a write, `notifyDataChanged` refreshes the queries of
 * this tab and tells the other tabs to sync (BroadcastChannel carries no data).
 *
 * The name is kept from the IndexedDB era so the financial modules did not have to change.
 */
const EVENT = "pfm:data-changed";
let channel: BroadcastChannel | null = null;

export function getLocalDb(): Promise<LocalDb> {
  return getSessionDb().then((db) => db.asLocalDb());
}

/** Tests: forget the session (each test starts a fresh one) and the sync layer's connection. */
export async function resetLocalDb(): Promise<void> {
  await closeDataSession();
  await closeSyncDb();
  forgetKeys();
}

function getChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  if (!channel) {
    channel = new BroadcastChannel("pfm-data");
    // Another tab changed data: an incremental sync brings this tab's copy up to date.
    channel.addEventListener("message", () => {
      void getSyncEngine()?.sync("tab").catch(() => undefined);
    });
  }
  return channel;
}

export function notifyDataChanged(): void {
  window.dispatchEvent(new Event(EVENT));
  getChannel()?.postMessage("changed");
}

export function onDataChanged(listener: () => void): () => void {
  getChannel();
  window.addEventListener(EVENT, listener);
  window.addEventListener(DATA_RELOADED_EVENT, listener);
  return () => {
    window.removeEventListener(EVENT, listener);
    window.removeEventListener(DATA_RELOADED_EVENT, listener);
  };
}

/** Runs a write through the repositories (committed to Supabase) and refreshes every query. */
export async function mutate<T>(work: (repos: Repositories, db: LocalDb) => Promise<T>): Promise<T> {
  const db = await getLocalDb();
  const result = await work(createRepositories({ db }), db);
  notifyDataChanged();
  return result;
}

export type QueryState<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error"; error: AppError };

export function useLocalQuery<T>(query: (db: LocalDb) => Promise<T>, deps: DependencyList): QueryState<T> & { reload: () => void } {
  const [state, setState] = useState<QueryState<T>>({ status: "loading" });
  const [tick, setTick] = useState(0);
  const queryRef = useRef(query);
  useEffect(() => {
    queryRef.current = query;
  });
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => onDataChanged(reload), [reload]);
  useEffect(() => {
    let cancelled = false;
    getLocalDb()
      .then((db) => queryRef.current(db))
      .then((data) => !cancelled && setState({ status: "ready", data }))
      .catch((e: unknown) => !cancelled && setState({ status: "error", error: toAppError(e) }));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, ...deps]);
  return { ...state, reload };
}
