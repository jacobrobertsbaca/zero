import { useEffect, useRef, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { unstable_serialize, useSWRConfig, type Cache, type Key, type Middleware } from "swr";
import { unstable_serialize as unstable_serialize_infinite, type SWRInfiniteKeyLoader } from "swr/infinite";
import {
  deleteBudget,
  deleteCategory,
  deleteTransaction,
  linkTransaction,
  putBudget,
  putCategory,
  putTransaction,
  reorderCategories,
} from "src/server/actions";

/*
 * Offline support, client side. Reads come from an SWR cache persisted to localStorage; writes made while offline are
 * queued in an outbox (also in localStorage) and replayed in order once the connection returns. Records created
 * offline get a temporary `local-` id, which is swapped for the server's id when the create is replayed.
 */

const ACTIONS = {
  putBudget,
  deleteBudget,
  putCategory,
  deleteCategory,
  reorderCategories,
  putTransaction,
  linkTransaction,
  deleteTransaction,
};

type Actions = typeof ACTIONS;
type ActionName = keyof Actions;
type Op = { name: ActionName; args: unknown[] };

/** Queued writes, plus the server ids assigned to records that were created offline. */
type Outbox = { ops: Op[]; ids: Record<string, string> };

const OUTBOX_KEY = "zero:outbox";
const CACHE_KEY = "zero:cache";
const LOCAL_ID = /local-[0-9a-f-]{36}/g;

const isBrowser = typeof window !== "undefined";
const isOffline = () => isBrowser && !navigator.onLine;
const isNetworkError = (err: unknown) => isOffline() || err instanceof TypeError;
const isRecord = (value: unknown): value is { id: unknown } => typeof value === "object" && value !== null && "id" in value;

const load = <T>(key: string, fallback: T): T => {
  try {
    return (isBrowser && JSON.parse(localStorage.getItem(key)!)) || fallback;
  } catch {
    return fallback;
  }
};

const save = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Storage full or unavailable; offline data just won't persist */
  }
};

/* ================================================================================================================= *
 * Outbox                                                                                                            *
 * ================================================================================================================= */

let outbox: Outbox = load(OUTBOX_KEY, { ops: [], ids: {} });
const listeners = new Set<() => void>();

const setOutbox = (next: Outbox) => {
  outbox = next;
  save(OUTBOX_KEY, outbox);
  listeners.forEach((listener) => listener());
};

/** The number of changes made offline that haven't reached the server yet. */
export const usePendingChanges = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => outbox.ops.length,
    () => 0
  );

const subscribeOnline = (listener: () => void) => {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
};

/** Whether the browser is online. */
export const useOnline = () => useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);

/** A temporary id for a record created offline. */
export const localId = () => `local-${crypto.randomUUID()}`;

/**
 * Runs a server action, or, when offline (or earlier changes are still queued), queues it and returns {@link optimistic}.
 * If the action creates a record (its last argument has an empty id), the queued copy takes the optimistic result's id.
 */
export async function runOrQueue<N extends ActionName>(
  name: N,
  args: Parameters<Actions[N]>,
  optimistic: () => Awaited<ReturnType<Actions[N]>>
): Promise<Awaited<ReturnType<Actions[N]>>> {
  const action = ACTIONS[name] as (...args: unknown[]) => Promise<Awaited<ReturnType<Actions[N]>>>;
  if (!isOffline() && outbox.ops.length === 0) {
    try {
      return await action(...args);
    } catch (err) {
      if (!isNetworkError(err)) throw err;
    }
  }

  const result = optimistic();
  const queued: unknown[] = [...args];
  const record = queued[queued.length - 1];
  if (isRecord(record) && record.id === "" && isRecord(result)) queued[queued.length - 1] = { ...record, id: result.id };
  setOutbox({ ...outbox, ops: [...outbox.ops, { name, args: queued }] });
  void sync();
  return result;
}

/* ================================================================================================================= *
 * Sync                                                                                                              *
 * ================================================================================================================= */

let openForms = 0;
let onFormsClosed: (() => void)[] = [];

/** Marks an edit form as open; returns a function that marks it closed. While any is open, the page won't reload. */
export const trackOpenForm = () => {
  openForms++;
  return () => {
    if (--openForms > 0) return;
    onFormsClosed.forEach((resolve) => resolve());
    onFormsClosed = [];
  };
};

const whenNoFormsOpen = () =>
  openForms === 0 ? Promise.resolve() : new Promise<void>((resolve) => onFormsClosed.push(resolve));

/** The server's build id, or `undefined` if the server can't be reached. */
const serverBuild = async (): Promise<string | undefined> => {
  try {
    const res = await fetch("/api/version", { cache: "no-store" });
    return res.ok ? (await res.json()).build : undefined;
  } catch {
    return undefined;
  }
};

let retry: ReturnType<typeof setTimeout> | undefined;

/** Tries syncing again shortly, for when the server can't be reached even though the browser says it's online. */
const retryLater = () => {
  if (outbox.ops.length > 0) retry = setTimeout(sync, 15_000);
};

/**
 * Syncs queued changes, then refreshes data. If this page is from an older build than the server (e.g. it was served
 * from the offline cache before a deploy), its requests can't be trusted to finish, so instead it reloads once no form
 * is open, and the fresh page syncs.
 */
export async function sync() {
  clearTimeout(retry);
  if (isOffline()) return; // Retried by the "online" event

  const build = await serverBuild();
  if (build === undefined) return retryLater();
  if (build === process.env.BUILD_ID) {
    await flush();
    onSynced?.();
    if (outbox.ops.length > 0) retryLater(); // The connection dropped partway through
    return;
  }

  /* Guard against reload loops, should the build somehow still differ after reloading */
  if (sessionStorage.getItem("zero:reloaded-for") === build) return;
  await whenNoFormsOpen();
  sessionStorage.setItem("zero:reloaded-for", build);
  window.location.reload();
}

let flushing: Promise<void> | undefined;
let onSynced: (() => void) | undefined;
const syncListeners = new Set<() => void>();

/** Calls {@link fn} after each sync, e.g. to refetch data that a global SWR revalidation skips (`useSWRInfinite`). */
export const useOnSync = (fn: () => void) => {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const listener = () => ref.current();
    syncListeners.add(listener);
    return () => void syncListeners.delete(listener);
  }, []);
};

/** Replays queued changes in order. Stops at the first network failure; drops (and reports) changes the server rejects. */
export const flush = () => (flushing ??= replay().finally(() => (flushing = undefined)));

async function replay() {
  while (outbox.ops.length > 0 && !isOffline()) {
    const op = outbox.ops[0];
    const ids = { ...outbox.ids };
    const args = JSON.parse(JSON.stringify(op.args).replace(LOCAL_ID, (id) => ids[id] ?? id));

    /* A put whose record still has an unmapped local id is a create: send an empty id and remember the real one */
    const record = args[args.length - 1];
    const created = op.name.startsWith("put") && isRecord(record) && String(record.id).startsWith("local-");
    const tempId = created ? String(record.id) : undefined;
    if (created) record.id = "";

    try {
      const result = await (ACTIONS[op.name] as (...args: unknown[]) => Promise<unknown>)(...args);
      if (tempId && isRecord(result)) ids[tempId] = String(result.id);
    } catch (err: any) {
      if (isNetworkError(err)) break;
      console.error(err);
      toast.error(`Couldn't sync a change made offline: ${err?.message ?? "Unknown error"}`);
    }

    setOutbox({ ops: outbox.ops.slice(1), ids });
  }

}

/* ================================================================================================================= *
 * SWR                                                                                                               *
 * ================================================================================================================= */

type ScopedMutator = ReturnType<typeof useSWRConfig>["mutate"];
let cacheMutate: ScopedMutator | undefined;

/** The mutator for the app's SWR cache, for updating cached data outside of components. */
export const mutateCache = ((...args: Parameters<ScopedMutator>) => cacheMutate?.(...args)) as ScopedMutator;

/**
 * An SWR cache provider backed by localStorage. Persisted data is only loaded when starting offline or with unsynced
 * changes, so that online sessions always render fresh server data.
 */
const stored = new Map<string, any>(load(CACHE_KEY, []));
const live = new Map<string, any>(isOffline() || outbox.ops.length > 0 ? stored : []);

export function persistentCache(): Cache {
  if (!isBrowser) return new Map();

  const persist = () => {
    for (const [key, value] of live) {
      if (value?.data === undefined) continue;
      const { error, isValidating, isLoading, ...rest } = value;
      stored.set(key, rest);
    }
    save(CACHE_KEY, [...stored]);
  };

  window.addEventListener("pagehide", persist);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && persist());
  return live;
}

/**
 * While offline (or the server is unreachable), SWR fetchers resolve with cached data instead of failing. With nothing
 * cached, the request stays pending, so SWR keeps showing what it has (e.g. server-rendered fallback data).
 */
export const offlineMiddleware: Middleware = (useSWRNext) => (key, fetcher, config) => {
  const { cache } = useSWRConfig();
  const offlineFetcher =
    fetcher &&
    (async (arg: unknown) => {
      try {
        if (!isOffline()) return await fetcher(arg);
      } catch (err) {
        if (!isNetworkError(err)) throw err;
      }
      const cached = cachedData(arg);
      return cached !== undefined ? cached : new Promise(() => {});
    });

  const cachedData = (arg: unknown) => {
    /* For useSWRInfinite, pages are freshest in its combined entry (optimistic updates only change that one) */
    if (typeof key === "function") {
      const getKey = key as SWRInfiniteKeyLoader;
      const pages = cache.get(unstable_serialize_infinite(getKey))?.data;
      for (let i = 0; Array.isArray(pages) && i < pages.length; i++)
        if (unstable_serialize(getKey(i, i ? pages[i - 1] : null)) === unstable_serialize(arg as Key)) return pages[i];
    }
    return cache.get(unstable_serialize(arg as Key))?.data;
  };

  return useSWRNext(key, offlineFetcher, config);
};

/* ================================================================================================================= *
 * Lifecycle                                                                                                         *
 * ================================================================================================================= */

/** Registers the service worker and syncs queued changes now and whenever the connection returns. */
export function startOfflineSync(mutate: ScopedMutator, refresh: () => void) {
  cacheMutate = mutate;
  onSynced = () => {
    void mutate(() => true);
    syncListeners.forEach((listener) => listener());
    refresh();
  };

  if ("serviceWorker" in navigator && process.env.NODE_ENV === "production") {
    navigator.serviceWorker
      .register("/sw.js")
      .then(() => navigator.serviceWorker.ready)
      .then((registration) => registration.active?.postMessage("precache"))
      .catch(console.error);
  }

  if (outbox.ops.length > 0) void sync();
  window.addEventListener("online", sync);
  return () => window.removeEventListener("online", sync);
}

/** Removes all offline data, including unsynced changes, from this device (e.g. on sign out). */
export async function clearOfflineData() {
  setOutbox({ ops: [], ids: {} });
  live.clear();
  stored.clear();
  localStorage.removeItem(CACHE_KEY);
  if ("caches" in window) await Promise.all((await caches.keys()).map((key) => caches.delete(key)));
}
