/** Types of the test-only fake Supabase server (fake-supabase-server.mjs). */
export interface FakeSupabaseState {
  requests: { method: string; path: string }[];
  outbox: { to: string; type: string; tokenHash: string; redirectTo: string | null }[];
  profilesPolicies: boolean;
  /** Step 16: table -> key -> row (every row carries user_id). */
  rows: Map<string, Map<string, Record<string, unknown>>>;
  dataApi: boolean;
  /** Step 17. */
  syncApi: boolean;
  syncOps: Map<string, { userId: string; entity: string; recordKey: string; op: string; result: string; receivedAt: string }>;
  devices: Map<string, { revoked: boolean }>;
  authDown: boolean;
  accessTtl: number;
}
export function startFakeSupabase(port?: number): Promise<{ url: string; state: FakeSupabaseState; close: () => Promise<void> }>;
