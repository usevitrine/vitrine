// Vitrine's service worker:
// - keeps thumbnails (and scrub-bar frames) on the device, so a grid seen before
//   fills in even with no connection (the newest 7,500-15,000 kept). Fetched first -
//   the browser's own cache answers a thumbnail seen before at once - and the
//   saved copy used only when that fails: the saved copies' store does one thing
//   at a time, so looking each one up there first made a screenful wait in line
//   and arrive all together;
// - keeps the last answers of the library's API reads, used only when the
//   server can't be reached (marked with an X-Vitrine-Offline header, so the
//   app can say it's offline);
// - keeps the app itself (the page and its built files), so it opens without a
//   connection (the page network first, built files cache first);
// - shows push notifications and opens the app when one is tapped.
// Originals (/files/) are never stored: they're big and stream from the server.

// Thumbnails go in two batches: vitrine-thumbs-b<n>, the running count in vitrine-thumbs-state. A full batch starts
// the next and deletes the one before it, so the limit needs no list of what's saved - a browser refuses that list
// when it's too long ("Operation too large", Chromium), which left the old trim failing and the store growing.
// vitrine-thumbs-v1 (the store before batches) counts as the older one until then.
const THUMBS_PREFIX = 'vitrine-thumbs-';
const THUMB_STATE = 'vitrine-thumbs-state';
const API = 'vitrine-api-v1';
const SHELL = 'vitrine-shell-v3'; // (v3: the ribbon icons - icons are kept for good, so a new name)
const MAX_SHELL = 80;
// The app's own files outside /assets/ (icons, the web app manifest).
const SHELL_FILES = /^\/(icon[^/]*\.(png|svg)|manifest\.webmanifest)$/;
const THUMB_BATCH = 7500; // (so 7,500-15,000 kept)
const MAX_API = 400;
// API reads worth keeping for offline use (GET only; never logins or changes).
const API_READS = /^\/api\/(session|search|results\/|files(\?|$)|files\/\d+\/tags|settings|sites|namespaces|saved|search\/sites)/;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) =>
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) {
        if (k.startsWith('vitrine-') && !k.startsWith(THUMBS_PREFIX) && k !== API && k !== SHELL) await caches.delete(k);
      }
      await self.clients.claim();
    })(),
  ),
);

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/signin') return; // (the plain sign-in page: always the server's, never kept)
  if (req.mode === 'navigate') {
    e.respondWith(page(req, e));
  } else if (url.pathname.startsWith('/assets/') || SHELL_FILES.test(url.pathname)) {
    // Only hashed assets are immutable. For the manifest and icons, let the
    // server check the session and use a saved copy only when offline.
    e.respondWith(shellFile(req, e, url.pathname.startsWith('/assets/')));
  } else if (url.pathname.startsWith('/thumbs/') || url.pathname.startsWith('/sprites/')) {
    e.respondWith(thumb(req, e));
  } else if (API_READS.test(url.pathname + url.search)) {
    e.respondWith(networkFirst(req, e));
  }
});

let puts = 0;

// page: the server's page when it comes within a moment (every path of the app is the same page), else the saved one -
// and the server's kept for next time; when that is a newer version, the open app is told (it reloads if it has only
// just started). (Until 2026-10-31 the saved page always came first: the first start after an update ran the old
// version, found the new one and started again - two starts, the second fetching the new scripts, which took several
// seconds every now and again. The server's page takes some 10-50 ms at home.) The server's page goes to the page the
// moment it arrives; comparing it with the saved one and saving it come after. (Until 2026-10-31 the page waited for
// those too, and on an iPhone the saved pages' store took longer than the wait: every start waited the full 700 ms and
// then got the saved copy anyway - measured from the proxy's log, the page read 0.8-1.3 s after its request instead of
// 0.0-0.4 s.)
const PAGE_WAIT = 700;

async function page(req, e) {
  const net = fetch(req); // (asked first: the saved pages' store isn't waited for)
  const saved = caches
    .open(SHELL)
    .then((c) => c.match('/'))
    .catch(() => undefined);
  let decide;
  const gotSaved = new Promise((r) => (decide = r)); // (whether the page got the saved copy)
  e.waitUntil(net.then((resp) => keepPage(resp.clone(), gotSaved), () => {}));
  const quick = await Promise.race([net.then((r) => (r.ok ? r : null), () => null), new Promise((r) => setTimeout(() => r(null), PAGE_WAIT))]);
  if (quick) {
    decide(false);
    return quick;
  }
  const hit = await saved;
  decide(!!hit);
  return hit ?? net; // (nothing saved: the server's answer whenever it comes, or its error)
}

// keepPage saves the server's page as the app and, when the page got the saved copy and this one differs (a new
// version), tells the open app.
async function keepPage(resp, gotSaved) {
  // (a page the server says not to keep - the plain sign-in page, signed out - isn't saved as the app)
  if (!resp.ok || resp.status !== 200 || (resp.headers.get('Cache-Control') ?? '').includes('no-store')) return;
  const text = await resp.clone().text();
  const cache = await caches.open(SHELL);
  const old = await cache.match('/').then((r) => (r ? r.text() : null));
  await cache.put('/', resp);
  // (told only when the page got the saved copy: one that got this one is the new version already)
  if ((await gotSaved) && old !== null && old !== text) {
    for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'updated' });
  }
}

// shellFile: the saved asset unless the store doesn't answer within a moment, then the server's (the
// built files never change under their name, so either will do). (2026-10-31: on an iPhone a worker that had just
// started took 1.4 s to open its store, and the app's scripts waited for it - every start from a notification.)
const SAVED_WAIT = 250;

async function shellFile(req, e, immutable) {
  const lookup = caches
    .open(SHELL)
    .then(async (cache) => [cache, await cache.match(req)])
    .catch(() => [null, undefined]);
  if (immutable) {
    const quick = await Promise.race([lookup, new Promise((r) => setTimeout(() => r(null), SAVED_WAIT))]);
    if (quick?.[1]) return quick[1];
  }
  let resp;
  try {
    resp = await fetch(req);
  } catch (err) {
    const [, hit] = await lookup; // (no connection: the saved copy whenever the store answers)
    if (hit) return hit;
    throw err;
  }
  if (resp.ok && resp.status === 200) {
    const copy = resp.clone();
    e.waitUntil(
      lookup.then(([cache, hit]) => {
        if (!cache || (immutable && hit)) return;
        return cache.put(req, copy).then(() => {
          if (++puts % 200 === 0) return trim(SHELL, MAX_SHELL);
        });
      }),
    );
  }
  return resp;
}

// A thumbnail (or scrub-bar frames): the network (and so the browser's cache)
// first, the saved copy when that fails; saved in the background for offline use.
async function thumb(req, e) {
  try {
    const resp = await fetch(req);
    if (resp.ok && resp.status === 200 && !kept.has(req.url)) e.waitUntil(save(req, resp.clone()));
    return resp;
  } catch (err) {
    for (const name of (await thumbStores()).reverse()) {
      const hit = await (await caches.open(name)).match(req);
      if (hit) return hit;
    }
    throw err;
  }
}

// The stores holding thumbnails, oldest first (the store before batches, then the batches).
async function thumbStores() {
  const number = (k) => (k.startsWith(`${THUMBS_PREFIX}b`) ? Number(k.slice(THUMBS_PREFIX.length + 1)) : 0);
  return (await caches.keys())
    .filter((k) => k.startsWith(THUMBS_PREFIX) && k !== THUMB_STATE)
    .sort((a, b) => number(a) - number(b));
}

// Which batch is being filled and how many it and the one before it hold.
async function readThumbState() {
  try {
    const hit = await (await caches.open(THUMB_STATE)).match('/state');
    if (hit) return await hit.json();
  } catch {
    /* (nothing readable: starts over) */
  }
  return { batch: 1, count: 0, older: 0 };
}

async function writeThumbState(state) {
  await (await caches.open(THUMB_STATE)).put('/state', new Response(JSON.stringify(state)));
}

const batchName = (n) => `${THUMBS_PREFIX}b${n}`;

// A batch is full: the next one starts, and all but the full one go.
async function nextBatch(state) {
  const full = batchName(state.batch);
  for (const k of await thumbStores()) {
    if (k !== full) await caches.delete(k);
  }
  return { batch: state.batch + 1, count: 0, older: state.count };
}

// Keeps a thumbnail for offline use (once). Saved in groups, a moment later: a fast scroll through a big library
// fetched hundreds, and looking each one up in the store (one thing at a time) and saving it there at once kept the
// worker busy while the screen waited for its thumbnails. The ones saved since the worker started are known here
// (kept) and skipped; one already in the batch isn't saved or counted twice.
const kept = new Set();
let saving = [];
let waiting = []; // (each fetch's waitUntil: done once its group is saved)
let savingTimer = 0;
let flushing = Promise.resolve(); // (one group at a time: each reads and writes the count)
function save(req, resp) {
  kept.add(req.url);
  if (kept.size > 20000) kept.clear(); // (a long session: start over - a few saved twice)
  saving.push([req, resp]);
  const p = new Promise((done) => waiting.push(done));
  clearTimeout(savingTimer);
  if (saving.length >= 100) flushSaves(); // (a long scroll: not hundreds held)
  else savingTimer = setTimeout(flushSaves, 1500);
  return p;
}
function flushSaves() {
  const group = saving;
  const done = waiting;
  saving = [];
  waiting = [];
  flushing = flushing.then(() => saveGroup(group)).catch(() => {}).then(() => done.forEach((d) => d()));
  return flushing;
}
async function saveGroup(group) {
  let state = await readThumbState();
  let cache = await caches.open(batchName(state.batch));
  try {
    for (const [q, p] of group) {
      try {
        if (await cache.match(q)) continue;
        await cache.put(q, p);
        state.count++;
        if (state.count >= THUMB_BATCH) {
          state = await nextBatch(state);
          cache = await caches.open(batchName(state.batch));
        }
      } catch {
        /* (no room: this one isn't kept) */
      }
    }
  } finally {
    await writeThumbState(state);
  }
}

// The key a read is kept under: a search without its "new files" parameters
// (they change whenever files are marked as seen - the saved copy still counts).
function apiKey(req) {
  const url = new URL(req.url);
  if (url.pathname !== '/api/search') return req;
  for (const k of ['new_since', 'pin', 'new_sort']) url.searchParams.delete(k);
  return url.href;
}

async function networkFirst(req, e) {
  const key = apiKey(req);
  try {
    const resp = await fetch(req); // (the store isn't waited for first: see shellFile)
    if (resp.ok) {
      const copy = resp.clone();
      e.waitUntil(
        caches
          .open(API)
          .then((cache) => cache.put(key, copy))
          .then(() => {
            if (++puts % 50 === 0) return trim(API, MAX_API);
          }),
      );
    }
    return resp;
  } catch (err) {
    const hit = await (await caches.open(API)).match(key);
    if (!hit) throw err;
    const headers = new Headers(hit.headers);
    headers.set('X-Vitrine-Offline', '1');
    return new Response(await hit.blob(), { status: hit.status, statusText: hit.statusText, headers });
  }
}

// trim drops the oldest entries over the limit (keys come back oldest first),
// all at once rather than one after another. (Only for the small stores: see the thumbnails' batches.)
async function trim(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  if (keys.length > max) await Promise.all(keys.slice(0, keys.length - max).map((k) => cache.delete(k)));
}

self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.type === 'logout') {
    // Logged out: nothing of the library stays on the device.
    e.waitUntil(Promise.all([clearThumbs(), caches.delete(API), caches.delete(SHELL)]));
  } else if (d.type === 'clear-thumbs') {
    e.waitUntil(clearThumbs());
  }
});

async function clearThumbs() {
  kept.clear(); // (seen again, they're saved again)
  saving = [];
  await flushing; // (a group being saved would write its count back after this)
  for (const k of await caches.keys()) {
    if (k.startsWith(THUMBS_PREFIX)) await caches.delete(k);
  }
}

self.addEventListener('push', (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {
    d = { body: e.data ? e.data.text() : '' };
  }
  e.waitUntil(
    Promise.all([
      self.registration.showNotification(d.title || 'Vitrine', {
        body: d.body || '',
        tag: d.tag || undefined,
        icon: '/icon-192.png?v=4',
        badge: '/badge-96.png?v=4', // Android's status bar (one color)
        data: { url: d.url || '/' },
      }),
      updateBadge(),
    ]),
  );
});

// The app icon's count of new files (since "Mark all as seen"), where the
// browser supports it (iPhone home-screen apps, installed desktop apps).
async function updateBadge() {
  if (!self.navigator.setAppBadge) return;
  try {
    const settings = await (await fetch('/api/settings')).json();
    if (!settings.seenAt) return;
    const bulk = settings.newFromBulk === false ? '&new_bulk=0' : '';
    const { new: n } = await (await fetch('/api/new?q=&since=' + settings.seenAt + bulk)).json();
    if (n > 0) await self.navigator.setAppBadge(n);
    else await self.navigator.clearAppBadge();
  } catch {
    /* no badge this time */
  }
}

// A tapped notification: the open app goes to its page; with none open, a window opens there. Safari (an iPhone's
// home-screen app) opens the app by itself when a notification is tapped, and that window isn't among the clients yet
// when this runs - so there the page to open is left as a note (OPEN_NEXT) the starting app reads (router.svelte.ts),
// and a window is opened only when none has appeared after a while. (Until 2026-10-31 a window was opened at once: the
// app started twice side by side, the second seconds later, which felt a bit slower than usual.)
const OPEN_NEXT = '/open-next';
// (Apple's WebKit: an iPhone's service worker says "AppleWebKit/605.1.15 (KHTML, like Gecko)" and no more - no "Safari")
const SAFARI = /AppleWebKit/.test(self.navigator.userAgent) && !/Chrome|Chromium|CriOS|FxiOS|EdgiOS|Android/.test(self.navigator.userAgent);

async function openWin(path) {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
  if (!win) return false;
  try {
    await win.focus();
  } catch {
    /* (not allowed this late: it's on screen anyway) */
  }
  win.postMessage({ type: 'open', path });
  return true;
}

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin);
  const path = url.pathname + url.search;
  e.waitUntil(
    (async () => {
      if (await openWin(path)) return;
      const shell = await caches.open(SHELL).catch(() => null);
      if (SAFARI && shell) {
        await shell.put(OPEN_NEXT, new Response(JSON.stringify({ path, at: Date.now() }))).catch(() => {});
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 100));
          if (!(await shell.match(OPEN_NEXT))) return; // (the starting app took it)
          const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          // (a window that has shown up: told, unless it took the note meanwhile - whoever deletes it acts)
          if (wins.length && (await shell.delete(OPEN_NEXT))) return void (await openWin(path));
        }
        if (!(await shell.delete(OPEN_NEXT))) return;
      }
      await self.clients.openWindow(url.href);
    })(),
  );
});
