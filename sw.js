// ABC service worker: works offline after the first visit and shows push notifications.
//  - pages: network first, the cached app shell when offline;
//  - assets/* (hashed build files, fonts): cache first — they never change;
//  - api/*: never cached.
const VERSION = 'abc-v7';
// the folder the app is served from: "/" on its own server, "/<repo>/" on GitHub Pages
const ROOT = new URL(self.registration.scope).pathname;
const at = (p) => ROOT + p.replace(/^\//, '');
const ASSETS = at('/assets/');
// GitHub Pages serves the app shell at its repository root, not the virtual /app route.
const SHELL_SOURCE = ROOT === '/' ? at('/app') : ROOT;
// The rest of Lira's lines (assets/rest-narration-*.mp3, up to about 180 MB) and the heroes' own lines
// (assets/hero-line-<hero>-*.mp3, about 13 MB): never downloaded up front, each one kept the first time it
// plays, in a cache of its own that an update's sweep leaves alone.
const VOICE_CACHE = 'abc-voice-v1';
const isVoiceClip = (path) => /\/(?:rest-narration|hero-line-[a-z]+)-[a-f0-9]{16}-[a-f0-9]{10}\.mp3$/.test(path);
const SHELL = ['/manifest.webmanifest', '/favicon.svg', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png'].map(at);

/**
 * Every file of the build, from the manifest Vite writes.
 *
 * index.html names only the entry: the child app, the portals and the school plans load on
 * demand, so without this list they would never be cached — and worse, the sweep at the end of
 * cacheBuild would delete them again after each visit.
 */
async function buildFiles() {
  try {
    const response = await fetch(at('/assets-manifest.json'), { cache: 'no-store' });
    if (!response.ok) return null;
    const manifest = await response.json();
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
    const out = new Set();
    for (const entry of Object.values(manifest)) {
      for (const f of [entry.file, ...(entry.css || []), ...(entry.assets || [])]) if (f) out.add(at(f));
    }
    return out.size ? [...out] : null;
  } catch {
    return null; // A failed/incomplete manifest must never authorize cache deletion.
  }
}

/**
 * Cache the built files and the Albanian font faces they use, so the app opens offline after a
 * single visit, and drop the files of older builds.
 */
async function cacheBuild(html) {
  const cache = await caches.open(VERSION);
  const fromPage = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((f) => f.startsWith(ASSETS));
  if (!fromPage.length) return; // development server: files are cached as they load
  // the mascot clip (assets/abc-intro-*.mp4, ~0.7 MB) is not kept: it streams from the network when it
  // plays (offline, the page shows its poster), and Safari needs byte ranges a cached copy cannot give
  const manifest = await buildFiles();
  const files = [...new Set([...fromPage, ...(manifest || [])])].filter((f) => !isMedia(f));
  // A story's recorded voice (the whole library is about 20 MB) is not downloaded up front: it is
  // kept the first time the story plays, and stays for reading offline. The sweep below keeps it.
  const assets = files.filter((f) => !onFirstUse(f));
  // hashed file names never change content: fetch only what is not cached yet, and let a single
  // failure (a file pulled from the server mid-deploy) leave the rest cached
  const addMissing = async (paths) => {
    for (const p of paths) {
      if (await cache.match(p)) continue;
      try {
        await cache.add(p);
      } catch {
        /* keep going: the fetch handler will cache it when it is actually used */
      }
    }
  };
  await addMissing(assets);
  const keep = new Set(files);
  for (const css of assets.filter((a) => a.endsWith('.css'))) {
    const hit = await cache.match(css);
    if (!hit) continue;
    const text = await hit.text();
    const fonts = [...new Set([...text.matchAll(/url\(([^)]+\.woff2)\)/g)].map((m) => m[1]).filter((f) => f.startsWith(ASSETS) && /latin/.test(f)))];
    await addMissing(fonts);
    fonts.forEach((f) => keep.add(f));
  }
  // Going offline during a background refresh must keep previously downloaded lessons/audio.
  if (!manifest) return;
  for (const req of await cache.keys()) {
    const path = new URL(req.url).pathname;
    if (path.startsWith(ASSETS) && !keep.has(path)) await cache.delete(req);
  }
}

/** Video is never cached and never answered by the worker: the browser streams it with Range requests. */
function isMedia(path) {
  return /\.mp4$/i.test(path);
}

/**
 * Story narration is cached when it is first played, and a story's background painting when its
 * page is first opened (49 paintings are about 15 MB), and so is the painting of a place on the
 * explore map, not with the app.
 */
function onFirstUse(path) {
  return /\/book-narration-[^/]+\.mp3$/i.test(path) || isVoiceClip(path) || /\/(story-scene|place-picture)-[^/]+\.webp$/i.test(path);
}

async function precache() {
  const cache = await caches.open(VERSION);
  await cache.addAll(SHELL);
  // An update must not replace a working worker without a usable offline document.
  // Individual optional assets are best-effort inside cacheBuild; the shell is required.
  const response = await fetch(SHELL_SOURCE, { cache: 'no-store' });
  if (!response.ok) throw new Error('App shell unavailable');
  const html = await response.text();
  await cache.put(at('/app'), new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  await cacheBuild(html);
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

// Retire only our versioned app-shell caches. Saved narration and other apps own their caches.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => /^abc-v\d+$/.test(k) && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith(at('/api/'))) return;
  if (isMedia(url.pathname) || req.headers.has('range')) return;

  if (req.mode === 'navigate') {
    // Never replace the app's offline shell with public marketing/legal HTML.
    if (!/^\/(app|admin|mesues|shkolla|rivendos|konfirmo)(\/|$)/.test(url.pathname.slice(ROOT.length - 1))) return;
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
            const copy = res.clone();
            event.waitUntil(
              copy
                .text()
                .then(async (html) => {
                  const cache = await caches.open(VERSION);
                  await cache.put(at('/app'), new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
                  await cacheBuild(html);
                })
                .catch(() => undefined),
            );
          }
          return res;
        })
        .catch(async () => (await caches.match(at('/app'))) || Response.error()),
    );
    return;
  }

  if (isVoiceClip(url.pathname)) {
    event.respondWith(
      caches.open(VOICE_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) event.waitUntil(cache.put(req, res.clone()).catch(() => undefined));
        return res;
      }),
    );
    return;
  }

  if (url.pathname.startsWith(ASSETS) || url.pathname.startsWith(at('/icons/'))) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(VERSION).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
  }
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'ABC', {
      body: data.body || '',
      icon: at('/icons/icon-192.png'),
      badge: at('/icons/icon-192.png'),
      tag: data.tag || 'abc',
      data: { url: at(data.url || '/app') },
      lang: 'sq',
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || at('/app'), self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      const open = wins.find((w) => new URL(w.url).pathname.startsWith(at('/app')));
      if (open) return open.focus();
      return self.clients.openWindow(target);
    }),
  );
});
