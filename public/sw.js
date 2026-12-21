/*
 * Offline-first. Pages are served from the cache instantly and updated from the network in the background (the app
 * then refreshes its data, see src/utils/offline.ts); hashed build assets are cache-first. RSC requests are left
 * alone: when they fail offline, Next.js falls back to a full page load, which is then served from this cache.
 */

const CACHE = "zero-v1";
const PAGES = ["/transactions", "/budgets", "/settings"];
const HOME = "/transactions"; // Where "/" redirects to (see next.config.js), and the home screen app's start_url
const PUBLIC_FILE = /\.(?:png|svg|jpg|jpeg|gif|webp|ico|json|txt|woff2?)$/;

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
      await self.clients.claim();
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "precache") event.waitUntil(precache());
  /* Before the app reloads into a new build: store the new version of the page first, so the reload doesn't serve the old */
  if (event.data?.refresh) {
    const path = event.data.refresh;
    event.waitUntil(
      caches
        .open(CACHE)
        .then(async (cache) => store(cache, path, await fetch(path)))
        .catch(() => {})
        .finally(() => event.ports[0]?.postMessage("done"))
    );
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") event.respondWith(page(event, url.pathname));
  else if (url.pathname.startsWith("/_next/static/")) event.respondWith(cacheFirst(request));
  else if (!request.headers.has("RSC") && PUBLIC_FILE.test(url.pathname)) event.respondWith(networkFirst(request, request));
});

/** Serves the cached page instantly while updating it in the background; without a cached copy, uses the network. */
async function page(event, path) {
  const cache = await caches.open(CACHE);
  const update = fetch(event.request).then((res) => {
    event.waitUntil(store(cache, path, res.clone()).catch(() => {}));
    return res;
  });

  const cached = await cache.match(path);
  if (cached) {
    event.waitUntil(update.catch(() => {}));
    return cached;
  }

  try {
    return await update;
  } catch (err) {
    /* Offline without a copy of this page (e.g. "/", which only redirects): show a page of the same route, or home */
    const other = await sibling(cache, path);
    if (other) return other;
    if (await cache.match(HOME)) return Response.redirect(new URL(HOME, self.location.origin).href, 302);
    throw err;
  }
}

async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(request);
    if (res.ok && !res.redirected) await cache.put(key, res.clone());
    return res;
  } catch (err) {
    const cached = await cache.match(key);
    if (cached) return cached;
    throw err;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const res = await fetch(request);
  if (res.ok) await cache.put(request, res.clone());
  return res;
}

/** For an uncached dynamic page (e.g. a budget created offline), serve another page of the same route. */
async function sibling(cache, path) {
  const parent = path.slice(0, path.lastIndexOf("/") + 1);
  if (parent === "/") return undefined;
  for (const req of await cache.keys()) {
    const other = new URL(req.url).pathname;
    if (other.startsWith(parent) && other.length > parent.length && !other.slice(parent.length).includes("/"))
      return cache.match(req);
  }
  return undefined;
}

/**
 * Caches a page together with every build asset it references. The page is only stored once its assets are, so a
 * cached page never points at chunks that are missing offline (e.g. after a deploy replaced them).
 */
async function store(cache, path, res) {
  if (!res.ok || res.redirected) return undefined;
  const html = await res.text();
  const assets = [...new Set(html.match(/\/_next\/static\/[^"'\s\\)]+/g) ?? [])];
  await Promise.all(assets.map(async (asset) => (await cache.match(asset)) || cache.add(asset)));
  const headers = { "Content-Type": res.headers.get("Content-Type") ?? "text/html" };
  await cache.put(path, new Response(html, { headers }));
  return html;
}

/** Refreshes the main pages (plus pages they link to, e.g. each budget) and their assets, so they open offline unvisited. */
async function precache() {
  const cache = await caches.open(CACHE);
  const queue = PAGES.map((path) => ({ path, follow: true }));

  while (queue.length) {
    const { path, follow } = queue.shift();
    const html = await fetch(path)
      .then((res) => store(cache, path, res))
      .catch(() => undefined)
      .then(async (fresh) => fresh ?? (await cache.match(path))?.text());
    if (!html || !follow) continue;
    for (const [, child] of html.matchAll(new RegExp(`href="(${path}/[^"/?#]+)"`, "g")))
      queue.push({ path: child, follow: false });
  }
}
