/* backRoom Service Worker v9 — Weak-Signal & Offline Instant Cache */
const CACHE_NAME = "backroom-signal-cache-v32-v19-2";
const CORE_SHELL = [
  './',
  './index.html',
  './backroom-shared.js',
  './manifest.json',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png',
  './favicon.png'
];
const ROOM_MODULES = ["./arcade_booth.html", "./swarm_360_3d.html", "./train_heist_3d.html", "./skate_plaza_3d.html", "./karen_kombat.html", "./uber_yeets.html", "./art_studio.html", "./beast_kombat.html", "./camera_sync.html", "./car_garage.html", "./cert_hub.html", "./college_corkboard.html", "./driving_sim.html", "./fast_meals.html", "./flip_clock.html", "./flip_phone.html", "./future_globe.html", "./game_builder.html", "./graphing_calc.html", "./hidden_vault.html", "./homework_quiz.html", "./infinite_brainstorm.html", "./infinite_doodle.html", "./manga_maker.html", "./marble_madness.html", "./novel_editor.html", "./mission_book_studio.html", "./curiosity_missions.html", "./orbie_chomp.html", "./paycheck_tin.html", "./qr_jukebox.html", "./quiet_lantern.html", "./rage_cellar.html", "./rain_mixer.html", "./reading_rack.html", "./resume_typewriter.html", "./scam_radar.html", "./skate_bike_fixes.html", "./skate_toolbox.html", "./skill_judge.html", "./sounds_studio.html", "./spinner_wheel.html", "./telescope.html", "./the_boss.html", "./toon_ink_studio.html", "./vent_tin.html"];
const CDN_LIBS = [
  'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js',
  'https://cdn.tailwindcss.com/3.4.17',
  'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js',
  'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js',
  'https://cdn.jsdelivr.net/npm/topojson-client@3.1.0/dist/topojson-client.min.js',
  'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_SHELL).catch(() => {}))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'PREWARM_ROOMS') {
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const url of CDN_LIBS) {
        try {
          const hit = await cache.match(url);
          if (!hit) {
            const resp = await fetch(url, { mode: 'cors' });
            if (resp && resp.ok) await cache.put(url, resp);
          }
        } catch (_e) {}
      }
      for (const rm of ROOM_MODULES) {
        try {
          const hit = await cache.match(rm, { ignoreSearch: true });
          if (!hit) {
            const resp = await fetch(rm);
            if (resp && resp.ok) await cache.put(rm, resp);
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

  // Never intercept or cache live real-time multiplayer or QR mod sync calls
  if (url.origin === self.location.origin && (url.pathname === '/api/uncle-josh' || url.pathname === '/api/mp' || url.pathname === '/api/mp-relay' || url.pathname === '/api/mod' || url.pathname === '/api/chat')) {
    return;
  }

  // Fast 3.5-second timeout on read-mostly API endpoints so 1-bar signal never freezes rooms
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) {
    event.respondWith((async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3500);
      try {
        const fresh = await fetch(req, { signal: ctrl.signal });
        clearTimeout(timer);
        if (fresh && fresh.ok) {
          const c = await caches.open(CACHE_NAME);
          c.put(req, fresh.clone());
        }
        return fresh;
      } catch (_e) {
        clearTimeout(timer);
        const cachedApi = await caches.match(req);
        return cachedApi || new Response(JSON.stringify({ offline: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    })());
    return;
  }

  // Cross-origin CDN libraries (Three.js, Tailwind, PeerJS, Tesseract): Cache-First for instant offline/1-bar loads
  if (url.origin !== self.location.origin) {
    if (/cdnjs\.cloudflare\.com|cdn\.tailwindcss\.com|unpkg\.com|cdn\.jsdelivr\.net/.test(url.hostname)) {
      event.respondWith((async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(req);
        if (cached) return cached;
        try {
          const resp = await fetch(req);
          if (resp && (resp.ok || resp.type === 'opaque')) {
            cache.put(req, resp.clone());
          }
          return resp;
        } catch (_e) {
          return cached || Response.error();
        }
      })());
    }
    return;
  }

  // Same-origin HTML pages: Fast 2.5s Network-First so newly deployed updates show on first open, falling back to cache offline
  const isHtmlNav = req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html');
  if (isHtmlNav) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2500);
      try {
        const fresh = await fetch(req, { signal: ctrl.signal });
        clearTimeout(timer);
        if (fresh && fresh.ok) {
          cache.put(req, fresh.clone());
          return fresh;
        }
      } catch (_e) {
        clearTimeout(timer);
      }
      return (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true })) || Response.error();
    })());
    return;
  }

  // Same-origin JS/PNG assets: Stale-While-Revalidate
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cachedExact = await cache.match(req);
    const cachedClean = cachedExact || await cache.match(req, { ignoreSearch: true });

    const netPromise = fetch(req).then((resp) => {
      if (resp && resp.ok) {
        cache.put(req, resp.clone());
      }
      return resp;
    }).catch(() => null);

    if (cachedExact) {
      return cachedExact;
    }
    const fresh = await netPromise;
    return fresh || cachedClean || Response.error();
  })());
});
