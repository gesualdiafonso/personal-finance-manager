"use server";

import { z } from "zod";
import { ENTITY_NAMES, type EntityName } from "@/domain/schemas";
import { getAuthenticatedUser } from "@/lib/supabase/auth-service";
import * as data from "@/lib/supabase/data-service";
import type { CloudSnapshot, DataResult } from "@/lib/supabase/data-service";
import type { KeyMaterial } from "@/services/crypto/keys";
import { createSupabaseServerClient } from "@/lib/supabase/server";

/**
 * Server Actions of the data layer (Step 16): the only door from the interface to the user's
 * data in Supabase. Each call verifies the session with the Auth server (getUser) and then
 * works with the user's own token — RLS decides what is visible and writable. No user id is
 * ever taken from the client.
 */
type NoSession = { ok: false; code: "not-installed" | "session-missing" };

async function session() {
  const client = await createSupabaseServerClient();
  if (!client) return { error: { ok: false, code: "not-installed" } as NoSession };
  const user = await getAuthenticatedUser(client);
  if (!user) return { error: { ok: false, code: "session-missing" } as NoSession };
  return { client, user, error: null };
}

export async function loadCloudData(): Promise<DataResult<{ snapshot: CloudSnapshot }>> {
  const s = await session();
  if (s.error) return s.error;
  return data.loadSnapshot(s.client, s.user);
}

export async function applyCloudChanges(changes: unknown): Promise<DataResult<{ applied: number; skipped: number }>> {
  const s = await session();
  if (s.error) return s.error;
  return data.applyChanges(s.client, changes);
}

export async function fetchCloudRecords(entity: unknown, ids: unknown): Promise<DataResult<{ records: Record<string, unknown>[] }>> {
  const e = z.enum(ENTITY_NAMES as [EntityName, ...EntityName[]]).safeParse(entity);
  if (!e.success) return { ok: false, code: "invalid-input" };
  const s = await session();
  if (s.error) return s.error;
  return data.fetchRecords(s.client, e.data, ids as string[]);
}

export async function saveCloudPreferences(input: unknown): Promise<DataResult> {
  const s = await session();
  if (s.error) return s.error;
  return data.savePreferences(s.client, s.user.id, input);
}

/** Step 17: one atomic group of queued operations (idempotent by operation id). */
export async function pushCloudOperations(deviceId: unknown, operations: unknown): Promise<DataResult<data.PushResult>> {
  const s = await session();
  if (s.error) return s.error;
  return data.pushOperations(s.client, deviceId, operations);
}

/** Step 17: what changed since the client's cursor (incremental pull). */
export async function pullCloudChanges(since: unknown): Promise<DataResult<data.PullResult>> {
  const s = await session();
  if (s.error) return s.error;
  return data.pullChanges(s.client, s.user, since);
}

/* Step 18 — wrapped key material (never a key in clear) ----------------------------------- */

export async function getCloudKeyMaterial(): Promise<DataResult<{ material: KeyMaterial | null; purgePending: boolean }>> {
  const s = await session();
  if (s.error) return s.error;
  return data.getKeyMaterial(s.client);
}

export async function setupCloudKeys(input: unknown): Promise<DataResult> {
  const s = await session();
  if (s.error) return s.error;
  return data.keysSetup(s.client, input);
}

export async function replaceCloudKeyEnvelope(envelope: unknown): Promise<DataResult> {
  const s = await session();
  if (s.error) return s.error;
  return data.keysReplaceEnvelope(s.client, envelope);
}

export async function addCloudDataKey(expectedActive: unknown, dataKey: unknown): Promise<DataResult> {
  const s = await session();
  if (s.error) return s.error;
  return data.keysAddDataKey(s.client, expectedActive, dataKey);
}

export async function rotateCloudRootKey(expectedRoot: unknown, envelopes: unknown, dataKeys: unknown): Promise<DataResult> {
  const s = await session();
  if (s.error) return s.error;
  return data.keysRotateRoot(s.client, expectedRoot, envelopes, dataKeys);
}

export async function purgeCloudKeys(rootVersion: unknown): Promise<DataResult> {
  const s = await session();
  if (s.error) return s.error;
  return data.keysPurge(s.client, rootVersion);
}

/** Step 18: the name typed at registration leaves Supabase Auth's metadata once it is encrypted in the profile. */
export async function scrubCloudSignupName(): Promise<DataResult> {
  const s = await session();
  if (s.error) return s.error;
  const { error } = await s.client.auth.updateUser({ data: { full_name: null } });
  return error ? { ok: false, code: data.dataErrorCode(error) } : { ok: true };
}
