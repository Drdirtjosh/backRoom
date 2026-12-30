/* backRoom Service Worker v19.9 — Safari/WebKit Redirect-Safe & Weak-Signal Safe */
const CACHE_NAME = "backroom-signal-cache-v43-v20-3";
const CORE_SHELL = [
  './',
  './index.html',
  './backroom-shared.js',
  './novel_editor.html',
  './reading_rack.html',
  './mission_book_studio.html',
  './manifest.json',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png',
  './favicon.png'
];
const ROOM_MODULES = ["./curiosity_missions.html", "./lab_microscope.html", "./poster_studio.html", "./telescope.html", "./driving_sim.html", "./arcade_booth.html", "./art_studio.html", "./manga_maker.html", "./toon_ink_studio.html", "./game_builder.html", "./the_boss.html", "./resume_typewriter.html", "./paycheck_tin.html", "./cert_hub.html", "./college_corkboard.html", "./future_globe.html", "./graphing_calc.html", "./car_garage.html", "./skate_bike_fixes.html", "./skate_toolbox.html", "./fast_meals.html", "./scam_radar.html", "./quiet_lantern.html", "./vent_tin.html", "./rage_cellar.html", "./qr_jukebox.html", "./sounds_studio.html", "./rain_mixer.html", "./flip_clock.html", "./flip_phone.html", "./hidden_vault.html", "./homework_quiz.html", "./camera_sync.html", "./skill_judge.html", "./infinite_brainstorm.html", "./infinite_doodle.html", "./spinner_wheel.html", "./orbie_chomp.html", "./marble_madness.html", "./beast_kombat.html", "./uber_yeets.html", "./karen_kombat.html", "./skate_plaza_3d.html", "./train_heist_3d.html", "./swarm_360_3d.html"];
const CDN_LIBS = [
  'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js',
  'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js',
  'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js',
  'https://cdn.jsdelivr.net/npm/topojson-client@3.1.0/dist/topojson-client.min.js',
  'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js'
];

let activeNavCount = 0;

function sanitizeNonRedirectedResponse(resp) {
  if (!resp || !resp.redirected) return resp;
  const headers = new Headers(resp.headers);
  return new Response(resp.body, {
    status: resp.status || 200,
    statusText: resp.statusText || 'OK',
    headers
  });
}

async function fetchFollowClean(urlOrStr, signal) {
  const target = typeof urlOrStr === 'string' ? urlOrStr : urlOrStr.url;
  const raw = await fetch(target, {
    method: 'GET',
    cache: 'no-cache',
    redirect: 'follow',
    credentials: 'same-origin',
    signal
  });
  return sanitizeNonRedirectedResponse(raw);
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const item of CORE_SHELL) {
        try {
          const resp = await fetchFollowClean(item);
          if (resp && resp.ok) await cache.put(item, resp);
        } catch (_e) {}
      }
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'PREWARM_ROOMS') {
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const url of CDN_LIBS) {
        while (activeNavCount > 0) await sleep(600);
        try {
          const hit = await cache.match(url);
          if (!hit) {
            const resp = await fetch(url, { mode: 'no-cors' });
            if (resp && (resp.ok || resp.type === 'opaque')) await cache.put(url, resp);
            await sleep(250);
          }
        } catch (_e) {}
      }
      for (const rm of ROOM_MODULES) {
        while (activeNavCount > 0) await sleep(600);
        try {
          const hit = await cache.match(rm, { ignoreSearch: true });
          if (!hit) {
            const resp = await fetchFollowClean(rm);
            if (resp && resp.ok) await cache.put(rm, resp);
            await sleep(300);
          }
        } catch (_e) {}
      }
    });
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin && (url.pathname === '/api/uncle-josh' || url.pathname === '/api/mp' || url.pathname === '/api/mp-relay' || url.pathname === '/api/mod' || url.pathname === '/api/chat' || url.pathname === '/api/poster-requests' || url.pathname === '/api/creator-milestones' || url.pathname === '/api/rack-books')) {
    return;
  }

  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) {
    event.respondWith((async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4500);
      try {
        const fresh = await fetchFollowClean(req.url, ctrl.signal);
        clearTimeout(timer);
        if (fresh && fresh.ok) {
          const clone = fresh.clone();
          event.waitUntil(caches.open(CACHE_NAME).then((c) => c.put(req, clone)).catch(() => {}));
        }
        return fresh;
      } catch (_e) {
        clearTimeout(timer);
        const cachedApi = await caches.match(req);
        return sanitizeNonRedirectedResponse(cachedApi) || new Response(JSON.stringify({ offline: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    })());
    return;
  }

  if (url.origin !== self.location.origin) {
    if (/cdnjs\.cloudflare\.com|unpkg\.com|cdn\.jsdelivr\.net/.test(url.hostname)) {
      event.respondWith((async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(req);
        if (cached) return cached;
        try {
          const resp = await fetch(req);
          if (resp && (resp.ok || resp.type === 'opaque')) {
            const clone = resp.clone();
            event.waitUntil(cache.put(req, clone).catch(() => {}));
          }
          return resp;
        } catch (_e) {
          return cached || Response.error();
        }
      })());
    }
    return;
  }

  const isHtmlNav = req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html') || !url.pathname.includes('.');
  if (isHtmlNav) {
    event.respondWith((async () => {
      activeNavCount++;
      try {
        const cache = await caches.open(CACHE_NAME);
        const rawCached = (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true }));
        const cached = sanitizeNonRedirectedResponse(rawCached);

        if (cached) {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 3500);
          try {
            const fresh = await fetchFollowClean(req.url, ctrl.signal);
            clearTimeout(timer);
            if (fresh && fresh.ok) {
              const clone = fresh.clone();
              event.waitUntil(cache.put(req, clone).catch(() => {}));
              return fresh;
            }
          } catch (_e) {
            clearTimeout(timer);
          }
          return cached;
        }

        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const fresh = await fetchFollowClean(req.url);
            if (fresh && fresh.ok) {
              const clone = fresh.clone();
              event.waitUntil(cache.put(req, clone).catch(() => {}));
              return fresh;
            }
          } catch (_e) {
            if (attempt === 0) await sleep(250);
          }
        }

        return new Response(
          '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;background:#18110b;color:#fef3c7;font-family:-apple-system,sans-serif;text-align:center;padding:20px;}button{padding:10px 18px;border-radius:999px;border:1.5px solid #fbbf24;background:rgba(251,191,36,0.18);color:#fef3c7;font-weight:800;font-size:14px;}</style></head><body data-br-fallback="1"><div>Weak signal — tap to reload this room</div><button onclick="location.reload()">↻ Reload</button></body></html>',
          { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
        );
      } finally {
        activeNavCount = Math.max(0, activeNavCount - 1);
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cachedExact = sanitizeNonRedirectedResponse(await cache.match(req));
    const cachedClean = cachedExact || sanitizeNonRedirectedResponse(await cache.match(req, { ignoreSearch: true }));

    const netPromise = fetchFollowClean(req.url).then((resp) => {
      if (resp && resp.ok) {
        const clone = resp.clone();
        event.waitUntil(cache.put(req, clone).catch(() => {}));
      }
      return resp;
    }).catch(() => null);

    if (cachedExact) return cachedExact;
    const fresh = await netPromise;
    return fresh || cachedClean || Response.error();
  })());
});
