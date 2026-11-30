/** Types of the test-only fake Supabase server (fake-supabase-server.mjs). */
export interface FakeSupabaseState {
  users: Map<string, { id: string; email: string; meta?: Record<string, unknown> }>;
  requests: { method: string; path: string }[];
  outbox: { to: string; type: string; tokenHash: string; redirectTo: string | null }[];
  profilesPolicies: boolean;
  /** Step 16: table -> key -> row (every row carries user_id). */
  rows: Map<string, Map<string, Record<string, unknown>>>;
  dataApi: boolean;
  /** Step 20: PostgREST "max rows" cap applied to every GET (default Infinity). */
  maxRows: number;
  /** Step 17. */
  syncApi: boolean;
  syncOps: Map<string, { userId: string; entity: string; recordKey: string; op: string; result: string; receivedAt: string }>;
  devices: Map<string, { revoked: boolean }>;
  /** Step 18: userId -> wrapped key material (snake_case rows, as in SQL 12). */
  keys: Map<string, { root_version: number; active_key_version: number; rotation_state: string; envelopes: Record<string, unknown>[]; dataKeys: Record<string, unknown>[] }>;
  authDown: boolean;
  accessTtl: number;
}
export function startFakeSupabase(port?: number): Promise<{ url: string; state: FakeSupabaseState; close: () => Promise<void> }>;
