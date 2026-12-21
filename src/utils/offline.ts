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
 * Offline-first, client side. Pages and data load from local caches (the service worker's and an SWR cache persisted
 * to localStorage) and are refreshed from the server in the background. Writes made while offline are queued in an
 * outbox (also in localStorage) and replayed in order once the connection returns. Ids are chosen on the
 * device, so replaying a create (e.g. after the page closed mid-request) updates the record instead of duplicating it.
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
type Outbox = { ops: Op[] };

const OUTBOX_KEY = "zero:outbox";
const CACHE_KEY = "zero:cache";

const isBrowser = typeof window !== "undefined";
const isOffline = () => isBrowser && !navigator.onLine;
const isNetworkError = (err: unknown) => isOffline() || err instanceof TypeError;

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

let outbox: Outbox = load(OUTBOX_KEY, { ops: [] });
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

/** Runs a server action, or, when offline (or earlier changes are still queued), queues it and returns {@link optimistic}. */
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
  setOutbox({ ops: [...outbox.ops, { name, args }] });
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
 * Runs {@link fn} if this page is from the same build as the server. If it's from an older build (e.g. served from the
 * cache before a deploy), its requests can't be trusted to finish, so it reloads instead, once no form is open.
 * Returns `false` if that couldn't happen yet.
 */
async function ifCurrentBuild(fn: () => unknown): Promise<boolean> {
  const build = await serverBuild();
  if (build === undefined) return false;
  if (build === process.env.BUILD_ID) {
    await fn();
    return true;
  }

  /* Guard against rapid reload loops, should the cache still have served the old build */
  if (Date.now() - Number(sessionStorage.getItem("zero:reloaded-at")) < 10_000) return false;
  await whenNoFormsOpen();
  await refreshCachedPage();
  sessionStorage.setItem("zero:reloaded-at", String(Date.now()));
  window.location.reload();
  return true;
}

/** Has the service worker cache the latest version of this page (and its assets), so that reloading shows it. */
const refreshCachedPage = () =>
  new Promise<void>((resolve) => {
    const worker = navigator.serviceWorker?.controller;
    if (!worker) return resolve();
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve();
    worker.postMessage({ refresh: window.location.pathname }, [channel.port2]);
    setTimeout(resolve, 10_000);
  });

/** Syncs queued changes, then refreshes data from the server. */
export async function sync() {
  clearTimeout(retry);
  if (isOffline()) return; // Retried by the "online" event

  const done = await ifCurrentBuild(async () => {
    await flush();
    onSynced?.();
  });
  if (!done || outbox.ops.length > 0) retryLater(); // Server unreachable, or the connection dropped partway through
}

/** Pages load from the cache instantly; once loaded, bring them up to date (SWR refreshes its own data on mount). */
const refreshOnLoad = async () => {
  if (outbox.ops.length > 0) return sync();
  if (!isOffline()) await ifCurrentBuild(() => refreshPage?.());
};

let flushing: Promise<void> | undefined;
let onSynced: (() => void) | undefined;
let refreshPage: (() => void) | undefined;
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
    try {
      await (ACTIONS[op.name] as (...args: unknown[]) => Promise<unknown>)(...op.args);
    } catch (err: any) {
      if (isNetworkError(err)) break;
      console.error(err);
      toast.error(`Couldn't sync a change made offline: ${err?.message ?? "Unknown error"}`);
    }

    setOutbox({ ops: outbox.ops.slice(1) });
  }

}

/* ================================================================================================================= *
 * SWR                                                                                                               *
 * ================================================================================================================= */

type ScopedMutator = ReturnType<typeof useSWRConfig>["mutate"];
let cacheMutate: ScopedMutator | undefined;

/** The mutator for the app's SWR cache, for updating cached data outside of components. */
export const mutateCache = ((...args: Parameters<ScopedMutator>) => cacheMutate?.(...args)) as ScopedMutator;

/** An SWR cache provider backed by localStorage, so data shows instantly while SWR revalidates it. */
const stored = new Map<string, any>(load(CACHE_KEY, []));
const live = new Map<string, any>(stored);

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

/** Registers the service worker, refreshes the page in the background, and syncs whenever the connection returns. */
export function startOfflineSync(mutate: ScopedMutator, refresh: () => void) {
  cacheMutate = mutate;
  refreshPage = refresh;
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

  void refreshOnLoad();
  window.addEventListener("online", sync);
  return () => window.removeEventListener("online", sync);
}

/** Removes all offline data, including unsynced changes, from this device (e.g. on sign out). */
export async function clearOfflineData() {
  setOutbox({ ops: [] });
  live.clear();
  stored.clear();
  localStorage.removeItem(CACHE_KEY);
  if ("caches" in window) await Promise.all((await caches.keys()).map((key) => caches.delete(key)));
}
