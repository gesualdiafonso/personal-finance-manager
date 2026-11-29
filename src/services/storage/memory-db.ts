import type { LocalDb, LocalStoreName } from "./local-store";

/**
 * In-memory working copy of the signed-in user's Supabase data (Step 16, D-16-02).
 *
 * The financial modules, repositories and business rules were written against the IndexedDB
 * API (idb). Supabase is now the single source of truth, and financial records must not be kept
 * in IndexedDB unencrypted. This class implements, in memory, the subset of the idb API those
 * modules use — same keys, indexes, transactions and auto-commit rule — so their logic stays
 * unchanged. Nothing here is written to disk: closing the tab or signing out discards it.
 *
 * Every read-write transaction ends with `onCommit` (the data layer): it receives the changes
 * and sends them to Supabase. Only if that succeeds are they applied here; if it fails, the
 * transaction fails as a whole and this copy stays as it was (no divergence from the server).
 */
type Key = string | number;
type Value = Record<string, unknown>;
interface KeyRangeLike {
  lower?: unknown;
  upper?: unknown;
  lowerOpen?: boolean;
  upperOpen?: boolean;
  includes?: (key: unknown) => boolean;
}
type Query = Key | KeyRangeLike | null | undefined;

interface StoreDef {
  keyPath: string;
  autoIncrement?: boolean;
  indexes: string[];
  unique?: string[];
}

const ENTITY_DEFS: Record<string, string[]> = {
  accounts: ["status"],
  cards: ["accountId"],
  categories: ["parentId", "type"],
  bills: ["dueDate", "accountId"],
  recurrences: ["accountId"],
  budgets: ["startDate", "categoryId"],
  goals: ["status"],
  goalContributions: ["goalId", "transactionId"],
  transactions: ["date", "accountId", "destinationAccountId", "categoryId", "cardId", "status", "type"],
};

export const MEMORY_STORES: Record<string, StoreDef> = {
  ...Object.fromEntries(Object.entries(ENTITY_DEFS).map(([name, indexes]) => [name, { keyPath: "id", indexes }])),
  outbox: { keyPath: "seq", autoIncrement: true, indexes: ["recordId", "exportedIn", "entity"] },
  publications: { keyPath: "dataRevision", indexes: [] },
  snapshot: { keyPath: "key", indexes: [] },
  settings: { keyPath: "key", indexes: [] },
  device: { keyPath: "key", indexes: [] },
  legacy_v1: { keyPath: "id", autoIncrement: true, indexes: [] },
  migration_log: { keyPath: "id", autoIncrement: true, indexes: [] },
  rollback: { keyPath: "key", indexes: [] },
  profiles: { keyPath: "id", indexes: ["username"], unique: ["username"] },
  credentials: { keyPath: "userId", indexes: [] },
  sessions: { keyPath: "id", indexes: ["userId"] },
};

const DELETED = Symbol("deleted");

export interface CommitChanges {
  /** Final value per key for each store touched (puts and adds). */
  puts: Map<string, Value[]>;
  /** Keys removed per store. */
  deletes: Map<string, Key[]>;
  /** Stores cleared before the puts. */
  clears: Set<string>;
  /** The committed value before this transaction. */
  before(store: string, key: Key): Value | undefined;
  /** Every committed value of a store before this transaction. */
  baseValues(store: string): Value[];
}
export type CommitHook = (changes: CommitChanges) => Promise<{ skipStores?: string[] } | void>;

function domError(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

function compareKeys(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "number") return -1; // numbers sort before strings, as in IndexedDB
  if (typeof b === "number") return 1;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function isValidKey(k: unknown): k is Key {
  return (typeof k === "string") || (typeof k === "number" && !Number.isNaN(k));
}

function matches(key: unknown, query: Query): boolean {
  if (query === null || query === undefined) return true;
  if (!isValidKey(key)) return false;
  if (typeof query === "object") {
    const r = query;
    if (r.lower !== undefined) {
      const c = compareKeys(key, r.lower);
      if (c < 0 || (c === 0 && r.lowerOpen)) return false;
    }
    if (r.upper !== undefined) {
      const c = compareKeys(key, r.upper);
      if (c > 0 || (c === 0 && r.upperOpen)) return false;
    }
    return true;
  }
  return compareKeys(key, query) === 0;
}

const clone = <T>(v: T): T => structuredClone(v);

class MemoryTransaction {
  readonly overlay = new Map<string, Map<Key, Value | typeof DELETED>>();
  readonly cleared = new Set<string>();
  private pending = 0;
  private started = false;
  state: "active" | "committing" | "finished" = "active";
  readonly done: Promise<void>;
  private resolveDone!: () => void;
  private rejectDone!: (e: unknown) => void;
  private checkScheduled = false;
  private failure: unknown = null;

  constructor(
    readonly db: MemoryDb,
    readonly storeNames: string[],
    readonly mode: "readonly" | "readwrite",
    private readonly ready: Promise<void>,
  ) {
    this.done = new Promise<void>((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    this.done.catch(() => undefined); // observed by callers that await it; never "unhandled"
    void ready.then(() => {
      this.started = true;
      this.scheduleCheck();
    });
  }

  get store(): MemoryStore {
    return this.objectStore(this.storeNames[0]!);
  }

  objectStore(name: string): MemoryStore {
    if (!this.storeNames.includes(name)) throw domError("NotFoundError", `Store ${name} is not in this transaction`);
    return new MemoryStore(this, name);
  }

  abort(): void {
    if (this.state !== "active") throw domError("InvalidStateError", "The transaction has finished");
    this.finish(domError("AbortError", "The transaction was aborted"));
  }

  /** Runs a request in IndexedDB order; a failed request aborts the whole transaction. */
  request<T>(fn: () => T): Promise<T> {
    if (this.state !== "active") return Promise.reject(domError("TransactionInactiveError", "The transaction has finished"));
    this.pending++;
    return this.ready.then(() => {
      try {
        if (this.state !== "active") throw domError("TransactionInactiveError", "The transaction has finished");
        const value = fn();
        return value;
      } catch (error) {
        if (this.state === "active") this.finish(error);
        throw error;
      } finally {
        this.pending--;
        this.scheduleCheck();
      }
    });
  }

  private scheduleCheck(): void {
    if (this.checkScheduled || !this.started || this.state !== "active") return;
    this.checkScheduled = true;
    // Auto-commit like IndexedDB: when control returns to the event loop with nothing pending.
    setTimeout(() => {
      this.checkScheduled = false;
      if (this.state === "active" && this.pending === 0) void this.commit();
    }, 0);
  }

  private async commit(): Promise<void> {
    this.state = "committing";
    try {
      let skip = new Set<string>();
      if (this.mode === "readwrite" && (this.overlay.size > 0 || this.cleared.size > 0) && this.db.onCommit) {
        const result = await this.db.onCommit(this.changes());
        skip = new Set(result?.skipStores ?? []);
      }
      this.db.applyCommit(this, skip);
      this.state = "finished";
      this.resolveDone();
    } catch (error) {
      this.state = "finished";
      this.failure = error;
      this.rejectDone(error);
    } finally {
      this.db.release(this);
    }
  }

  private finish(error: unknown): void {
    this.state = "finished";
    this.failure = error;
    this.rejectDone(error);
    this.db.release(this);
  }

  private changes(): CommitChanges {
    const puts = new Map<string, Value[]>();
    const deletes = new Map<string, Key[]>();
    for (const [store, entries] of this.overlay) {
      for (const [key, value] of entries) {
        if (value === DELETED) deletes.set(store, [...(deletes.get(store) ?? []), key]);
        else puts.set(store, [...(puts.get(store) ?? []), clone(value)]);
      }
    }
    return {
      puts,
      deletes,
      clears: new Set(this.cleared),
      before: (store, key) => {
        const v = this.db.base(store).get(key);
        return v ? clone(v) : undefined;
      },
      baseValues: (store) => [...this.db.base(store).values()].map(clone),
    };
  }

  /** Current value inside the transaction (overlay over the committed data). */
  read(store: string, key: Key): Value | undefined {
    const o = this.overlay.get(store)?.get(key);
    if (o === DELETED) return undefined;
    if (o) return o;
    if (this.cleared.has(store)) return undefined;
    return this.db.base(store).get(key);
  }

  entries(store: string): [Key, Value][] {
    const result = new Map<Key, Value>();
    if (!this.cleared.has(store)) for (const [k, v] of this.db.base(store)) result.set(k, v);
    for (const [k, v] of this.overlay.get(store) ?? []) {
      if (v === DELETED) result.delete(k);
      else result.set(k, v);
    }
    return [...result.entries()].sort(([a], [b]) => compareKeys(a, b));
  }

  write(store: string, key: Key, value: Value | typeof DELETED): void {
    if (this.mode !== "readwrite") throw domError("ReadOnlyError", "Read-only transaction");
    let map = this.overlay.get(store);
    if (!map) this.overlay.set(store, (map = new Map()));
    map.set(key, value);
  }

  clearStore(store: string): void {
    if (this.mode !== "readwrite") throw domError("ReadOnlyError", "Read-only transaction");
    this.cleared.add(store);
    this.overlay.delete(store);
  }

  get error(): unknown {
    return this.failure;
  }
}

interface Cursor {
  key: Key;
  primaryKey: Key;
  value: Value;
  continue(): Promise<Cursor | null>;
  delete(): Promise<void>;
  update(value: Value): Promise<Key>;
}

class MemoryStore {
  constructor(
    private readonly tx: MemoryTransaction,
    readonly name: string,
  ) {}

  private get def(): StoreDef {
    return MEMORY_STORES[this.name]!;
  }

  get(key: Key): Promise<Value | undefined> {
    return this.tx.request(() => {
      const v = this.tx.read(this.name, key);
      return v ? clone(v) : undefined;
    });
  }

  getAll(query?: Query, count?: number): Promise<Value[]> {
    return this.tx.request(() => {
      const out = this.tx.entries(this.name).filter(([k]) => matches(k, query)).map(([, v]) => clone(v));
      return count ? out.slice(0, count) : out;
    });
  }

  getAllKeys(query?: Query): Promise<Key[]> {
    return this.tx.request(() => this.tx.entries(this.name).filter(([k]) => matches(k, query)).map(([k]) => k));
  }

  count(query?: Query): Promise<number> {
    return this.tx.request(() => this.tx.entries(this.name).filter(([k]) => matches(k, query)).length);
  }

  private keyOf(value: Value, explicit?: Key): Key {
    const k = explicit ?? (value[this.def.keyPath] as Key | undefined);
    if (isValidKey(k)) return k;
    if (this.def.autoIncrement) {
      const next = this.tx.db.nextKey(this.name, this.tx.entries(this.name).map(([key]) => key));
      value[this.def.keyPath] = next;
      return next;
    }
    throw domError("DataError", `Record of ${this.name} has no valid key`);
  }

  private checkUnique(value: Value, key: Key): void {
    for (const field of this.def.unique ?? []) {
      const v = value[field];
      if (!isValidKey(v)) continue;
      if (this.tx.entries(this.name).some(([k, other]) => k !== key && other[field] === v)) {
        throw domError("ConstraintError", `Unique index ${field} violated in ${this.name}`);
      }
    }
  }

  put(value: Value, key?: Key): Promise<Key> {
    return this.tx.request(() => {
      const copy = clone(value);
      const k = this.keyOf(copy, key);
      this.checkUnique(copy, k);
      this.tx.write(this.name, k, copy);
      return k;
    });
  }

  add(value: Value, key?: Key): Promise<Key> {
    return this.tx.request(() => {
      const copy = clone(value);
      const k = this.keyOf(copy, key);
      if (this.tx.read(this.name, k)) throw domError("ConstraintError", `Key ${String(k)} already exists in ${this.name}`);
      this.checkUnique(copy, k);
      this.tx.write(this.name, k, copy);
      return k;
    });
  }

  delete(query: Query): Promise<void> {
    return this.tx.request(() => {
      for (const [k] of this.tx.entries(this.name)) if (matches(k, query)) this.tx.write(this.name, k, DELETED);
    });
  }

  clear(): Promise<void> {
    return this.tx.request(() => this.tx.clearStore(this.name));
  }

  index(name: string): MemoryIndex {
    if (!this.def.indexes.includes(name)) throw domError("NotFoundError", `Index ${name} not found on ${this.name}`);
    return new MemoryIndex(this.tx, this.name, name);
  }

  openCursor(query?: Query, direction: "next" | "prev" = "next"): Promise<Cursor | null> {
    return this.tx.request(() => this.cursorAt(query, direction, 0));
  }

  private cursorAt(query: Query, direction: "next" | "prev", position: number): Cursor | null {
    const list = this.tx.entries(this.name).filter(([k]) => matches(k, query));
    if (direction === "prev") list.reverse();
    const entry = list[position];
    if (!entry) return null;
    const [key, value] = entry;
    return {
      key,
      primaryKey: key,
      value: clone(value),
      continue: () => this.tx.request(() => this.cursorAt(query, direction, position + 1 - (this.tx.read(this.name, key) ? 0 : 1))),
      delete: () => this.tx.request(() => this.tx.write(this.name, key, DELETED)),
      update: (v: Value) => this.put(v),
    };
  }
}

class MemoryIndex {
  constructor(
    private readonly tx: MemoryTransaction,
    private readonly store: string,
    private readonly field: string,
  ) {}

  private select(query: Query): [Key, Value][] {
    return this.tx
      .entries(this.store)
      .filter(([, v]) => isValidKey(v[this.field]) && matches(v[this.field], query))
      .sort(([ka, a], [kb, b]) => compareKeys(a[this.field], b[this.field]) || compareKeys(ka, kb));
  }

  get(query: Query): Promise<Value | undefined> {
    return this.tx.request(() => {
      const v = this.select(query)[0]?.[1];
      return v ? clone(v) : undefined;
    });
  }

  getAll(query?: Query, count?: number): Promise<Value[]> {
    return this.tx.request(() => {
      const out = this.select(query).map(([, v]) => clone(v));
      return count ? out.slice(0, count) : out;
    });
  }

  getAllKeys(query?: Query): Promise<Key[]> {
    return this.tx.request(() => this.select(query).map(([k]) => k));
  }

  count(query?: Query): Promise<number> {
    return this.tx.request(() => this.select(query).length);
  }
}

export class MemoryDb {
  readonly name: string;
  readonly version = 4;
  onCommit: CommitHook | null = null;
  private readonly stores = new Map<string, Map<Key, Value>>();
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly active = new Set<MemoryTransaction>();
  private closed = false;

  constructor(name: string) {
    this.name = name;
    for (const store of Object.keys(MEMORY_STORES)) this.stores.set(store, new Map());
  }

  get objectStoreNames(): string[] {
    return [...this.stores.keys()];
  }

  base(store: string): Map<Key, Value> {
    const s = this.stores.get(store);
    if (!s) throw domError("NotFoundError", `Store ${store} not found`);
    return s;
  }

  nextKey(store: string, keys: Key[]): number {
    const numbers = keys.filter((k): k is number => typeof k === "number");
    void store;
    return (numbers.length ? Math.max(...numbers) : 0) + 1;
  }

  /** Loads committed data without going through onCommit (hydration from Supabase). */
  seed(store: string, values: Value[]): void {
    const s = this.base(store);
    const keyPath = MEMORY_STORES[store]!.keyPath;
    for (const v of values) s.set(v[keyPath] as Key, clone(v));
  }

  transaction(names: string | string[], mode: "readonly" | "readwrite" = "readonly"): MemoryTransaction {
    if (this.closed) throw domError("InvalidStateError", "The database connection is closed");
    const list = Array.isArray(names) ? names : [names];
    for (const n of list) this.base(n);
    let ready: Promise<void> = Promise.resolve();
    if (mode === "readwrite") {
      // Read-write transactions run one after another (IndexedDB serialises overlapping ones).
      const previous = this.writeQueue;
      let release!: () => void;
      this.writeQueue = new Promise<void>((resolve) => (release = resolve));
      ready = previous;
      const tx = new MemoryTransaction(this, list, mode, ready);
      this.releasers.set(tx, release);
      this.active.add(tx);
      return tx;
    }
    const tx = new MemoryTransaction(this, list, mode, ready);
    this.active.add(tx);
    return tx;
  }

  private readonly releasers = new Map<MemoryTransaction, () => void>();

  release(tx: MemoryTransaction): void {
    this.active.delete(tx);
    this.releasers.get(tx)?.();
    this.releasers.delete(tx);
  }

  applyCommit(tx: MemoryTransaction, skip: Set<string>): void {
    for (const store of tx.cleared) if (!skip.has(store)) this.base(store).clear();
    for (const [store, entries] of tx.overlay) {
      if (skip.has(store)) continue;
      const base = this.base(store);
      for (const [key, value] of entries) {
        if (value === DELETED) base.delete(key);
        else base.set(key, value);
      }
    }
  }

  /**
   * Step 17: applies changes that come from the server (pull) or from the sync queue (pending
   * operations after a reload) — never through onCommit. Serialised with the read-write
   * transactions, so it never interleaves with a write in progress.
   */
  async applyExternal(fn: (store: (name: string) => Map<Key, Value>) => void): Promise<void> {
    const previous = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      if (!this.closed) fn((name) => this.base(name));
    } finally {
      release();
    }
  }

  /** Step 17: a copy of the committed values of some stores (for the encrypted offline cache). */
  dump(stores: string[]): Record<string, Value[]> {
    return Object.fromEntries(stores.map((s) => [s, [...this.base(s).values()].map((v) => clone(v))]));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  // idb shorthands -----------------------------------------------------------------------------
  private async one<T>(store: string, mode: "readonly" | "readwrite", fn: (s: MemoryStore) => Promise<T>): Promise<T> {
    const tx = this.transaction(store, mode);
    const result = await fn(tx.objectStore(store));
    await tx.done;
    return result;
  }
  get(store: string, key: Key) {
    return this.one(store, "readonly", (s) => s.get(key));
  }
  getAll(store: string, query?: Query, count?: number) {
    return this.one(store, "readonly", (s) => s.getAll(query, count));
  }
  getAllKeys(store: string, query?: Query) {
    return this.one(store, "readonly", (s) => s.getAllKeys(query));
  }
  count(store: string, query?: Query) {
    return this.one(store, "readonly", (s) => s.count(query));
  }
  getFromIndex(store: string, index: string, query: Query) {
    return this.one(store, "readonly", (s) => s.index(index).get(query));
  }
  getAllFromIndex(store: string, index: string, query?: Query) {
    return this.one(store, "readonly", (s) => s.index(index).getAll(query));
  }
  countFromIndex(store: string, index: string, query?: Query) {
    return this.one(store, "readonly", (s) => s.index(index).count(query));
  }
  put(store: string, value: Value, key?: Key) {
    return this.one(store, "readwrite", (s) => s.put(value, key));
  }
  add(store: string, value: Value, key?: Key) {
    return this.one(store, "readwrite", (s) => s.add(value, key));
  }
  delete(store: string, key: Query) {
    return this.one(store, "readwrite", (s) => s.delete(key));
  }
  clear(store: string) {
    return this.one(store, "readwrite", (s) => s.clear());
  }

  addEventListener(): void {
    // No version changes in memory.
  }

  close(): void {
    this.closed = true;
  }

  /** Signing out: forget everything (memory only — nothing was ever persisted). */
  wipe(): void {
    for (const s of this.stores.values()) s.clear();
    this.closed = true;
  }

  /** Typed as the IndexedDB connection the modules expect (same API subset). */
  asLocalDb(): LocalDb {
    return this as unknown as LocalDb;
  }
}

export type { LocalStoreName };
