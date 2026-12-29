/* backRoom Shared Modular Runtime & Zero-Bloat Registry (v2.8.0) */
(function () {
  'use strict';

  const QR_VERSIONS = [
    null,
    { size: 21, totalBytes: 26, dataBytes: 19, ecBytes: 7,  align: [] },
    { size: 25, totalBytes: 44, dataBytes: 34, ecBytes: 10, align: [6, 18] },
    { size: 29, totalBytes: 70, dataBytes: 55, ecBytes: 15, align: [6, 22] },
    { size: 33, totalBytes: 100, dataBytes: 80, ecBytes: 20, align: [6, 26] },
    { size: 37, totalBytes: 134, dataBytes: 108, ecBytes: 26, align: [6, 30] },
    { size: 41, totalBytes: 172, dataBytes: 136, ecBytes: 18, blocks: 2, align: [6, 34] }
  ];

  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const root = GF_EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], root);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
      rem[ecLen - 1] = 0;
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return rem;
  }

  function encodeQRMatrix(text) {
    const utf8 = Array.from(new TextEncoder().encode(String(text || 'https://backroom.app')));
    let ver = 1;
    while (ver <= 6) {
      const cap = QR_VERSIONS[ver].dataBytes - 2;
      if (utf8.length <= cap) break;
      ver++;
    }
    if (ver > 6) {
      utf8.length = QR_VERSIONS[6].dataBytes - 2;
      ver = 6;
    }
    const cfg = QR_VERSIONS[ver];
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4);
    pushBits(utf8.length, 8);
    for (let i = 0; i < utf8.length; i++) pushBits(utf8[i], 8);
    const maxDataBits = cfg.dataBytes * 8;
    const term = Math.min(4, maxDataBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataCodewords = new Uint8Array(cfg.dataBytes);
    for (let i = 0; i < bits.length / 8; i++) {
      let b = 0;
      for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k];
      dataCodewords[i] = b;
    }
    const pads = [0xec, 0x11];
    for (let i = bits.length / 8, p = 0; i < cfg.dataBytes; i++, p++) {
      dataCodewords[i] = pads[p & 1];
    }

    let finalBytes;
    if (cfg.blocks === 2) {
      const half = cfg.dataBytes / 2;
      const b1 = dataCodewords.slice(0, half);
      const b2 = dataCodewords.slice(half);
      const ec1 = rsEncode(b1, cfg.ecBytes);
      const ec2 = rsEncode(b2, cfg.ecBytes);
      finalBytes = new Uint8Array(cfg.totalBytes);
      let ptr = 0;
      for (let i = 0; i < half; i++) { finalBytes[ptr++] = b1[i]; finalBytes[ptr++] = b2[i]; }
      for (let i = 0; i < cfg.ecBytes; i++) { finalBytes[ptr++] = ec1[i]; finalBytes[ptr++] = ec2[i]; }
    } else {
      const ec = rsEncode(dataCodewords, cfg.ecBytes);
      finalBytes = new Uint8Array(cfg.totalBytes);
      finalBytes.set(dataCodewords, 0);
      finalBytes.set(ec, cfg.dataBytes);
    }

    const N = cfg.size;
    const mat = Array.from({ length: N }, () => new Int8Array(N));
    const reserved = Array.from({ length: N }, () => new Uint8Array(N));
    const setMod = (r, c, val) => {
      if (r >= 0 && r < N && c >= 0 && c < N) {
        mat[r][c] = val ? 1 : 0;
        reserved[r][c] = 1;
      }
    };

    const placeFinder = (tr, tc) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const onRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
          const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
          setMod(tr + dr, tc + dc, inOuter && (onRing || inCore));
        }
      }
    };
    placeFinder(0, 0);
    placeFinder(0, N - 7);
    placeFinder(N - 7, 0);

    for (let i = 8; i < N - 8; i++) {
      setMod(6, i, i % 2 === 0);
      setMod(i, 6, i % 2 === 0);
    }

    if (cfg.align.length > 0) {
      for (let ai = 0; ai < cfg.align.length; ai++) {
        for (let bi = 0; bi < cfg.align.length; bi++) {
          const cr = cfg.align[ai], cc = cfg.align[bi];
          if (reserved[cr][cc]) continue;
          for (let dr = -2; dr <= 2; dr++) {
            for (let dc = -2; dc <= 2; dc++) {
              const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
              setMod(cr + dr, cc + dc, dark);
            }
          }
        }
      }
    }

    for (let i = 0; i < 9; i++) {
      if (!reserved[8][i]) reserved[8][i] = 1;
      if (!reserved[i][8]) reserved[i][8] = 1;
    }
    for (let i = 0; i < 8; i++) {
      reserved[8][N - 1 - i] = 1;
      reserved[N - 1 - i][8] = 1;
    }
    setMod(N - 8, 8, 1);

    const streamBits = [];
    for (let i = 0; i < finalBytes.length; i++) {
      for (let k = 7; k >= 0; k--) streamBits.push((finalBytes[i] >> k) & 1);
    }
    let bitIdx = 0;
    let upward = true;
    for (let col = N - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let step = 0; step < N; step++) {
        const r = upward ? (N - 1 - step) : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = col - dx;
          if (!reserved[r][c]) {
            const bit = bitIdx < streamBits.length ? streamBits[bitIdx++] : 0;
            const masked = ((r + c) % 2 === 0) ? (bit ^ 1) : bit;
            mat[r][c] = masked;
          }
        }
      }
      upward = !upward;
    }

    const FMT = 0x77c4;
    const fBit = (idx) => (FMT >> (14 - idx)) & 1;
    const tlCoordsR = [8,8,8,8,8,8,8,8,7,5,4,3,2,1,0];
    const tlCoordsC = [0,1,2,3,4,5,7,8,8,8,8,8,8,8,8];
    for (let i = 0; i < 15; i++) {
      mat[tlCoordsR[i]][tlCoordsC[i]] = fBit(i);
    }
    for (let i = 0; i < 7; i++) mat[N - 1 - i][8] = fBit(i);
    for (let i = 7; i < 15; i++) mat[8][N - 15 + i] = fBit(i);

    return mat;
  }

  let ac = null;
  function getAC() {
    try {
      if (navigator.audioSession && navigator.audioSession.type !== 'ambient') {
        navigator.audioSession.type = 'ambient';
      }
    } catch (e) {}
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      if (!ac) ac = new Ctx();
      if (ac.state === 'suspended') ac.resume().catch(() => {});
      return ac;
    } catch (e) {
      return null;
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    let el = document.getElementById('br-shared-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'br-shared-toast';
      el.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:9999;padding:9px 18px;border-radius:999px;background:rgba(12,18,34,0.95);border:1.5px solid rgba(251,191,36,0.6);color:#fef3c7;font:650 13px/1.3 -apple-system,BlinkMacSystemFont,"Inter",sans-serif;box-shadow:0 12px 28px rgba(0,0,0,0.65);pointer-events:none;transition:opacity 0.2s ease;opacity:0;max-width:90vw;text-align:center;';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.opacity = '1';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.opacity = '0'; }, 2100);
  }

  window.BackroomShared = {
    version: '2.8.0',
    rooms: {
      hub: 'index.html',
      resume_typewriter: 'resume_typewriter.html',
      the_boss: 'the_boss.html',
      paycheck_tin: 'paycheck_tin.html',
      graphing_calc: 'graphing_calc.html',
      car_garage: 'car_garage.html',
      future_globe: 'future_globe.html',
      college_corkboard: 'college_corkboard.html',
      telescope: 'telescope.html',
      quiet_lantern: 'quiet_lantern.html',
      vent_tin: 'vent_tin.html',
      rage_cellar: 'rage_cellar.html',
      manga_maker: 'manga_maker.html',
      toon_ink_studio: 'toon_ink_studio.html',
      infinite_brainstorm: 'infinite_brainstorm.html',
      infinite_doodle: 'infinite_doodle.html',
      qr_jukebox: 'qr_jukebox.html',
      sounds_studio: 'sounds_studio.html',
      rain_mixer: 'rain_mixer.html',
      skate_bike_fixes: 'skate_bike_fixes.html',
      skate_toolbox: 'skate_toolbox.html',
      fast_meals: 'fast_meals.html',
      scam_radar: 'scam_radar.html',
      spinner_wheel: 'spinner_wheel.html',
      novel_editor: 'novel_editor.html',
      reading_rack: 'reading_rack.html',
      mission_book_studio: 'mission_book_studio.html',
      curiosity_missions: 'curiosity_missions.html',
      arcade_booth: 'arcade_booth.html',
      art_studio: 'art_studio.html',
      uber_yeets: 'uber_yeets.html',
      karen_kombat: 'karen_kombat.html',
      skate_plaza_3d: 'skate_plaza_3d.html',
      train_heist_3d: 'train_heist_3d.html',
      swarm_360_3d: 'swarm_360_3d.html',
      game_builder: 'game_builder.html',
      orbie_chomp: 'orbie_chomp.html',
      marble_madness: 'marble_madness.html',
      beast_kombat: 'beast_kombat.html',
      flip_phone: 'flip_phone.html',
      hidden_vault: 'hidden_vault.html',
      skill_judge: 'skill_judge.html',
      camera_sync: 'camera_sync.html',
      homework_quiz: 'homework_quiz.html',
      driving_sim: 'driving_sim.html',
      flip_clock: 'flip_clock.html',
      cert_hub: 'cert_hub.html',
      lab_microscope: 'lab_microscope.html',
      poster_studio: 'poster_studio.html'
    },
    readJSON(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (e) {
        return fallback;
      }
    },
    writeJSON(key, val) {
      try {
        localStorage.setItem(key, JSON.stringify(val));
      } catch (e) {}
    },
    getPropLink(propId) {
      const map = this.readJSON('backroom_prop_links_v1', {});
      return (map && propId && map[propId]) ? map[propId] : null;
    },
    copyText(str) {
      const text = String(str || '');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(() => this._fallbackCopy(text));
      } else {
        this._fallbackCopy(text);
      }
    },
    _fallbackCopy(text) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;top:-999px;left:-999px;opacity:0;';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (e) {}
    },
    toast: showToast,
    drawQR(canvas, text) {
      if (!canvas) return;
      const mat = encodeQRMatrix(text || 'https://backroom.app');
      const N = mat.length;
      const quiet = 4;
      const total = N + quiet * 2;
      const size = canvas.width || 144;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, size, size);
      const cell = size / total;
      ctx.fillStyle = '#090d1a';
      for (let r = 0; r < N; r++) {
        for (let c = 0; c < N; c++) {
          if (mat[r][c]) {
            const x = Math.floor((c + quiet) * cell);
            const y = Math.floor((r + quiet) * cell);
            const w = Math.ceil((c + quiet + 1) * cell) - x;
            const h = Math.ceil((r + quiet + 1) * cell) - y;
            ctx.fillRect(x, y, w, h);
          }
        }
      }
    },
    sfxClick(freq) {
      const ctx = getAC();
      if (!ctx) return;
      try {
        const t = ctx.currentTime;
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq || 780, t);
        osc.frequency.exponentialRampToValueAtTime(220, t + 0.036);
        g.gain.setValueAtTime(0.11, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
        osc.connect(g); g.connect(ctx.destination);
        osc.start(t); osc.stop(t + 0.042);
      } catch (e) {}
    },
    sfxTypekey() {
      const ctx = getAC();
      if (!ctx) return;
      try {
        const t = ctx.currentTime;
        const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.035), ctx.sampleRate);
        const d = buf.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / 260);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const f = ctx.createBiquadFilter();
        f.type = 'bandpass';
        f.frequency.value = 1850 + Math.random() * 450;
        const g = ctx.createGain();
        g.gain.value = 0.22;
        src.connect(f); f.connect(g); g.connect(ctx.destination);
        src.start(t);
      } catch (e) {}
    },
    sfxBell() {
      const ctx = getAC();
      if (!ctx) return;
      try {
        const t = ctx.currentTime;
        [1320, 1760].forEach((fr, idx) => {
          const osc = ctx.createOscillator();
          const g = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(fr, t + idx * 0.045);
          g.gain.setValueAtTime(0.11, t + idx * 0.045);
          g.gain.exponentialRampToValueAtTime(0.0008, t + 0.42 + idx * 0.05);
          osc.connect(g); g.connect(ctx.destination);
          osc.start(t + idx * 0.045); osc.stop(t + 0.46 + idx * 0.05);
        });
      } catch (e) {}
    },
    sfxFireWhoosh() {
      const ctx = getAC();
      if (!ctx) return;
      try {
        const t = ctx.currentTime;
        const len = Math.floor(ctx.sampleRate * 0.65);
        const buf = ctx.createBuffer(1, len, ctx.sampleRate);
        const d = buf.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.sin((i / len) * Math.PI);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const f = ctx.createBiquadFilter();
        f.type = 'lowpass';
        f.frequency.setValueAtTime(620, t);
        f.frequency.exponentialRampToValueAtTime(180, t + 0.64);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.28, t);
        g.gain.exponentialRampToValueAtTime(0.002, t + 0.64);
        src.connect(f); f.connect(g); g.connect(ctx.destination);
        src.start(t);
      } catch (e) {}
    },
    sfxShredder() {
      const ctx = getAC();
      if (!ctx) return;
      try {
        const t = ctx.currentTime;
        const len = Math.floor(ctx.sampleRate * 0.62);
        const buf = ctx.createBuffer(1, len, ctx.sampleRate);
        const d = buf.getChannelData(0);
        for (let i = 0; i < len; i++) {
          const saw = ((i % 190) / 95) - 1;
          d[i] = ((Math.random() * 2 - 1) * 0.65 + saw * 0.35) * 0.85;
        }
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const f = ctx.createBiquadFilter();
        f.type = 'bandpass';
        f.frequency.value = 980;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.18, t);
        g.gain.exponentialRampToValueAtTime(0.002, t + 0.61);
        src.connect(f); f.connect(g); g.connect(ctx.destination);
        src.start(t);
      } catch (e) {}
    },
    sfxShatter() {
      const ctx = getAC();
      if (!ctx) return;
      try {
        const t = ctx.currentTime;
        const len = Math.floor(ctx.sampleRate * 0.24);
        const buf = ctx.createBuffer(1, len, ctx.sampleRate);
        const d = buf.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / 1800);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const f = ctx.createBiquadFilter();
        f.type = 'highpass';
        f.frequency.value = 1900;
        const g = ctx.createGain();
        g.gain.value = 0.26;
        src.connect(f); f.connect(g); g.connect(ctx.destination);
        src.start(t);
        [2350, 3120, 4180].forEach((fr, k) => {
          const o = ctx.createOscillator();
          const og = ctx.createGain();
          o.type = 'sine';
          o.frequency.value = fr + Math.random() * 240;
          og.gain.setValueAtTime(0.07, t + k * 0.018);
          og.gain.exponentialRampToValueAtTime(0.0008, t + 0.16 + k * 0.02);
          o.connect(og); og.connect(ctx.destination);
          o.start(t + k * 0.018); o.stop(t + 0.19 + k * 0.02);
        });
      } catch (e) {}
    },
    startNoiseLoop(kind, initialGain) {
      const ctx = getAC();
      if (!ctx) return { stop() {}, setGain() {} };
      try {
        const secs = 3;
        const len = ctx.sampleRate * secs;
        const buf = ctx.createBuffer(1, len, ctx.sampleRate);
        const d = buf.getChannelData(0);
        if (kind === 'crackle') {
          let hum = 0;
          for (let i = 0; i < len; i++) {
            hum = hum * 0.98 + (Math.random() * 2 - 1) * 0.018;
            const pop = Math.random() < 0.0018 ? (Math.random() * 0.85) : 0;
            d[i] = hum + pop;
          }
        } else if (kind === 'brown' || kind === 'surf') {
          let last = 0;
          for (let i = 0; i < len; i++) {
            const w = Math.random() * 2 - 1;
            last = (last + 0.02 * w) / 1.02;
            const swell = kind === 'surf' ? (0.45 + 0.55 * Math.sin((i / len) * Math.PI * 2)) : 1;
            d[i] = last * 3.1 * swell;
          }
        } else {
          let b0 = 0, b1 = 0, b2 = 0;
          for (let i = 0; i < len; i++) {
            const w = Math.random() * 2 - 1;
            b0 = 0.99765 * b0 + w * 0.099046;
            b1 = 0.96300 * b1 + w * 0.296516;
            b2 = 0.57000 * b2 + w * 1.052691;
            d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.13;
          }
        }
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.loop = true;
        const f = ctx.createBiquadFilter();
        f.type = kind === 'crackle' ? 'highpass' : 'lowpass';
        f.frequency.value = kind === 'crackle' ? 520 : (kind === 'brown' ? 320 : 1650);
        const g = ctx.createGain();
        g.gain.value = Math.max(0.001, initialGain || 0.08);
        src.connect(f); f.connect(g); g.connect(ctx.destination);
        src.start();
        return {
          setGain(v) {
            try { g.gain.setTargetAtTime(Math.max(0.0005, v), ctx.currentTime, 0.06); } catch (e) {}
          },
          stop() {
            try { src.stop(); src.disconnect(); } catch (e) {}
          }
        };
      } catch (e) {
        return { stop() {}, setGain() {} };
      }
    }
  };
})();

  document.addEventListener('visibilitychange', function () {
    if (document.hidden && window.__brKillAllAudio) window.__brKillAllAudio(false);
  });
  window.addEventListener('pagehide', function () {
    if (window.__brKillAllAudio) window.__brKillAllAudio(true);
  });




/* === BackroomSearch 3,600+ Intent Engine === */
(function () {
  'use strict';
  const CLUSTER_INTENTS = {"dispensary": ["21 plus", "botanicals", "bud", "budtender", "budtender job", "budtender work", "cannabis", "cannabis job", "cannabis retail", "cannabis work", "cbd", "check ids", "checking 21 id", "compliance label", "concentrates", "cure", "dispensary", "dispensary counter", "dispensary job", "dispensary work", "edibles", "edibles job", "edibles work", "eighth", "flower", "flower job", "flower work", "glass shop", "grow room", "harvest", "help with budtender", "help with cannabis", "help with dispensary", "help with edibles", "help with flower", "help with herb", "help with marijuana", "help with preroll", "help with terpenes", "help with tincture", "help with weed", "hemp", "herb", "herb job", "herb work", "hydroponics", "indica", "indoor grow", "intake door", "marijuana", "marijuana job", "marijuana work", "metrc", "packaging jars", "preroll", "preroll job", "preroll work", "resin", "rolling", "sativa", "seed to sale", "smoke shop", "strains", "terpenes", "terpenes job", "terpenes work", "tincture", "tincture job", "tincture work", "trimming", "vape shop", "weed", "weed job", "weed work", "weighing grams", "wellness shop"], "coffee": ["acai bowl", "americano", "americano job", "americano work", "barista", "blender", "boba", "boba job", "boba work", "bubble tea", "cafe", "cappuccino", "cappuccino job", "cappuccino work", "chai", "chai job", "chai work", "coffee", "coffee beans", "coffee grinder", "coffee job", "coffee shop", "coffee stand", "coffee work", "cold brew", "drive thru drinks", "espresso", "espresso job", "espresso machine", "espresso work", "fresh juice", "help with americano", "help with boba", "help with cappuccino", "help with chai", "help with coffee", "help with espresso", "help with latte", "help with matcha", "help with mocha", "iced coffee", "kava", "latte", "latte art", "latte job", "latte work", "making lattes", "matcha", "matcha job", "matcha work", "milk tea", "mocha", "mocha job", "mocha work", "morning rush", "morning shift", "oat milk", "opener", "portafilter", "pour over", "roastery", "shave ice", "smoothie", "smoothie bowl", "steam milk", "syrups", "tapioca pearls", "tea house", "tea shop"], "culinary": ["baking", "baking cookies", "banquet", "bbq", "bread", "burritos", "butcher", "cafeteria", "cake", "catering", "chef", "chef job", "chef work", "chopping", "chopping job", "chopping work", "cooking", "cooking job", "cooking work", "cutting vegetables", "deli", "dish pit", "dishwasher", "donuts", "dough", "flat top", "flipping burgers", "food prep", "food prep table", "food truck", "frosting", "fryer", "fryer job", "fryer work", "grill", "grill job", "grill work", "help with chef", "help with chopping", "help with cooking", "help with fryer", "help with grill", "help with kitchen", "help with oven", "help with saute", "kitchen", "kitchen job", "kitchen line", "kitchen work", "knife skills", "line cook", "line ticket", "making pizza", "meat", "noodles", "oven", "oven job", "oven work", "pastry", "pizza", "plate lunch", "poke", "prep cook", "ramen", "recipes", "rolling sushi", "sandwiches", "sanitizing", "sauces", "saute", "saute job", "saute work", "seafood", "slicer", "smoker", "spices", "sushi", "tacos", "washing dishes", "washing pots"], "hospitality": ["arcade", "barback", "bartender", "bellhop", "bowling alley", "brewery", "busser", "cabana", "carrying bags", "carrying trays", "check in guests", "checking in tourists", "clearing dishes", "clearing tables", "cocktails", "concierge", "dining room", "drinks", "food runner", "front desk hotel", "golf carts", "golf course", "help with host", "help with hostess", "help with menus", "help with restaurant", "help with tips", "help with waiter", "help with waitress", "hospitality", "host", "host job", "host work", "hostess", "hostess job", "hostess work", "hotel", "luau", "luggage", "menus", "menus job", "menus work", "movie theater", "parking cars", "parking guests cars", "people person", "poolside", "popcorn", "pouring beer", "resort", "resort pool", "restaurant", "restaurant job", "restaurant work", "seating guests", "serving banquets", "serving food", "taking orders", "talking to people", "taproom", "theme park", "tickets", "tipped job", "tips", "tips job", "tips work", "tourists", "vacation", "valet", "waiter", "waiter job", "waiter work", "waiting tables", "waitress", "waitress job", "waitress work"], "retail": ["auto parts store", "bagging groceries", "bike shop", "bookstore", "boutique", "cash drawer", "cashier", "cashier job", "cashier work", "checkout", "checkout job", "checkout work", "clothing", "comic shop", "convenience store", "curbside pickup", "dressing room", "facing aisles", "farmers market booth", "folding clothes", "folding shirts", "fruit", "gas station", "gift shop", "grocery store", "hangers", "hardware store", "help with cashier", "help with checkout", "help with mall", "help with register", "help with shop", "help with shopping", "help with store", "helping customers find stuff", "helping shoppers", "inventory count", "making change", "mall", "mall job", "mall work", "organizing shelves", "pet store", "pos", "price tags", "pricing items", "produce", "pushing carts", "putting stuff on shelves", "register", "register job", "register work", "retail", "ringing up", "scanning items", "selling things", "shoes", "shop", "shop job", "shop work", "shopping", "shopping job", "shopping work", "skate shop", "skateboards shop", "sneakers", "stocking groceries", "stocking shelves", "store", "store job", "store work", "supermarket", "surf gear", "surf shop", "thrift store", "vintage clothes", "working register"], "construction": ["2x4", "asphalt", "blueprints", "brick", "building decks", "building things", "carpenter", "carpenter job", "carpenter work", "carpentry", "carpentry job", "carpentry work", "carrying lumber", "circular saw", "concrete", "construction", "construction job", "construction work", "cutting wood", "demolition", "digging", "doors", "drill", "drill job", "drill work", "drywall", "fence posts", "fences", "fixing roofs", "flooring", "framing", "framing job", "framing work", "grout", "gutters", "hammer", "hammer job", "hammer work", "hanging drywall", "hard hat", "hardwood floors", "heavy work", "help with carpenter", "help with carpentry", "help with construction", "help with drill", "help with framing", "help with hammer", "help with nails", "help with woodworking", "helped build a deck", "impact driver", "job site", "ladder", "laying tile", "level", "lumber", "manual labor", "masonry", "metal roof", "miter saw", "mixing concrete", "mud and tape", "nails", "nails job", "nails work", "no desk", "paint brush", "paint roller", "painting houses", "painting walls", "paving", "plywood", "pouring cement", "power washer", "pressure washing", "putting up fence", "remodeling", "renovation", "rock wall", "roofing", "scaffolding", "sheetrock", "shingles", "shovel", "siding", "sledgehammer", "steel toe boots", "stone", "swinging hammer", "tape measure", "tile", "trench", "wheelbarrow", "windows", "woodworking", "woodworking job", "woodworking work", "work with my hands"], "electrical": ["alarm systems", "battery backup", "breaker box", "cat6", "cctv", "circuits", "climbing poles", "conduit", "conduit job", "conduit work", "electrical panel", "electrician", "electrician job", "electrician work", "electricity", "electricity job", "electricity work", "ethernet", "ev charger", "fiber optic", "fixing outlets", "help with conduit", "help with electrician", "help with electricity", "help with outlets", "help with switches", "help with wires", "help with wiring", "installing solar", "klein tools", "led lights", "light fixtures", "lineman", "lineworker", "low voltage", "mounting panels", "multimeter", "network cables", "outlets", "outlets job", "outlets work", "pipe bending", "power lines", "pulling wire", "pv installer", "rooftop solar", "running cables", "security cameras", "security system", "smart home", "smart lights", "solar", "solar panels", "switches", "switches job", "switches work", "tesla powerwall", "utility poles", "voltage", "wire strippers", "wires", "wires job", "wires work", "wiring", "wiring houses", "wiring job", "wiring work"], "plumbing_hvac": ["ac repair", "air conditioning", "appliance repair", "brazing", "catchment tank", "cleaning ducts", "clogged drain", "cooling systems", "copper pipe", "ductwork", "epa 608", "faucets", "faucets job", "faucets work", "fix ac", "fixing air conditioner", "fixing leaks", "freon", "fridge repair", "furnace", "heat pump", "heating", "heating repair", "help with faucets", "help with pipes", "help with plumber", "help with plumbing", "help with sinks", "help with toilets", "hvac", "ice machine", "installing toilets", "mini split", "pex", "pipe wrench", "pipes", "pipes job", "pipes work", "plumber", "plumber job", "plumber work", "plumbing", "plumbing job", "plumbing work", "pumps", "pvc", "refrigerant", "septic", "sheet metal ducts", "sinks", "sinks job", "sinks work", "snake drain", "soldering", "sprinklers", "thermostat", "toilets", "toilets job", "toilets work", "unclogging drains", "valves", "ventilation", "walk in cooler", "water filter", "water heater", "water pipes", "water tank"], "welding_mfg": ["3d printer", "aluminum", "angle grinder", "arc welding", "assembling parts", "assembly line", "boat hull", "bottling", "calipers", "circuit boards", "cnc", "embroidery", "fab shop", "fabrication", "factory", "fiberglass", "flux core", "grinder", "grinding metal", "help with metal", "help with sparks", "help with torch", "help with welder", "help with welding", "iron", "laser cutter", "lathe", "machinist", "manufacturing", "metal", "metal job", "metal work", "micrometer", "mig", "mill", "operating laser", "packaging machine", "plasma cutter", "printing shirts", "putting parts together", "quality check", "resin", "running cnc", "sawmill", "screen printing", "sewing machine", "shaping surfboards", "shop fabrication", "soldering iron", "sparks", "sparks job", "sparks work", "stainless", "steel", "stick welding", "surfboard shaping", "t shirts", "tig", "torch", "torch job", "torch work", "upholstery", "waterjet", "welder", "welder job", "welder work", "welding", "welding hood", "welding job", "welding steel", "welding work", "woodshop"], "automotive": ["alternator", "atv", "auto body", "auto shop", "balancing tires", "battery", "bicycles", "brake pads", "brakes", "car detailing", "car paint", "car stereo", "car wash", "cars", "cars job", "cars work", "chainsaw repair", "changing oil", "changing tires", "check engine light", "dealership", "dents", "detailing interiors", "diesel", "dirt bike", "ebike", "engine", "fixing bikes", "fixing brakes", "fixing cars", "fixing chainsaws", "garage", "garage job", "garage work", "heavy equipment mechanic", "help with cars", "help with garage", "help with mechanic", "help with tires", "helped dad fix cars", "jack", "lawnmower repair", "lift", "mechanic", "mechanic job", "mechanic work", "motorcycle", "mounting tires", "obd scanner", "oil change", "oil filter", "outboard motor", "ratchet", "rotors", "sanding cars", "shocks", "skateboard bearings", "small engines", "sockets", "spark plugs", "starter", "struts", "subwoofer", "suspension", "tint windows", "tire shop", "tires", "tires job", "tires work", "transmission", "trucks", "tuning bikes", "utv", "vacuuming cars", "vinyl wrap", "washing cars", "washing trucks", "waxing", "wheel alignment", "window tint", "windshield", "wrenches"], "agriculture": ["aquaponics", "arborist", "beekeeping", "bees", "brush clearing", "cattle", "chainsaw", "clearing brush", "coffee farm", "compost", "conservation", "cut grass", "cutting grass", "drip line", "farm", "farming", "feeding soil", "forest", "fresh air", "greenhouse", "groundskeeping", "harvesting", "hedges", "help with lawnmower", "help with nature", "help with outdoors", "help with sunshine", "honey", "invasive species", "irrigation", "landscaping", "lawnmower", "lawnmower job", "lawnmower work", "leaf blower", "living soil", "macadamia", "market garden", "microgreens", "mowing lawns", "mulch", "mushrooms", "native plants", "nature", "nature job", "nature work", "nursery", "organic farm", "outdoors", "outdoors job", "outdoors work", "parks", "pasture", "picking coffee", "picking fruit", "planting", "planting trees", "potting plants", "pruning", "pulling invasive weeds", "pulling weeds", "ranch", "reforestation", "seeds", "soil", "string trimmer", "sunshine", "sunshine job", "sunshine work", "taro", "tractor", "trails", "tree trimming", "trees", "trimming trees", "turning compost", "vegetables", "watering greenhouse", "watering plants", "weed whacker", "wood chipper", "work outside", "worms", "yard work"], "maritime": ["air tanks", "anchor", "aquaculture", "beach", "beach job", "beach work", "boating license", "boats", "boats job", "boats work", "catamaran", "catamaran job", "catamaran work", "charter boat", "coast guard", "deckhand", "deckhand job", "deckhand work", "dive shop", "diving", "dock", "docking boats", "dolphins", "ferry", "fishing boat", "fishpond", "harbor", "help with beach", "help with boats", "help with catamaran", "help with deckhand", "help with ocean", "help with sailboat", "help with sailing", "help with water", "help with yacht", "kayak", "life jackets", "marina", "marine life", "ocean", "ocean job", "ocean work", "outrigger canoe", "paddleboard", "renting kayaks", "ropes", "sailboat", "sailboat job", "sailboat work", "sailing", "sailing job", "sailing work", "scuba", "scuba tanks", "sea", "snorkel boat", "snorkel tour", "sportfishing", "sunset catamaran", "sunset cruise", "sup", "surf lessons", "surfboards", "surfing", "teaching surf", "turtles", "tying knots", "washing yachts", "water", "water job", "water work", "whale watching", "work on boats", "working on ocean", "yacht", "yacht job", "yacht work"], "aviation": ["aerial photos", "aerial video", "aircraft", "airplanes", "airplanes job", "airplanes work", "airport", "airport job", "airport tarmac", "airport work", "airspace", "aviation", "aviation job", "aviation work", "baggage", "checking flight logs", "drone mapping", "drones", "drones job", "drones work", "faa", "flight", "flying camera drone", "flying drones", "fueling jets", "fueling planes", "gate agent", "hangar", "helicopter", "help with airplanes", "help with airport", "help with aviation", "help with drones", "help with quadcopter", "jet", "loading luggage", "loading plane bags", "marshalling planes", "part 107", "pilot", "quadcopter", "quadcopter job", "quadcopter work", "ramp agent", "trust test"], "logistics": ["amazon style", "appliance delivery", "barcode scanner", "box truck", "boxes", "boxes job", "boxes work", "cdl", "courier", "delivering food", "delivering pizza", "delivery driver", "dispatch", "driving", "driving delivery", "driving forklift", "forklift", "forklift job", "forklift work", "fulfillment", "help with boxes", "help with forklift", "help with pallets", "help with receiving", "help with shipping", "help with unloading", "help with warehouse", "lifting heavy", "like driving", "loading trucks", "loading vans", "mailroom", "movers", "moving couches", "moving furniture", "packing boxes", "pallet jack", "pallets", "pallets job", "pallets work", "picking orders", "receiving", "receiving job", "receiving work", "rf scanner", "route driver", "scanning barcodes", "semi truck", "shipping", "shipping job", "shipping packages", "shipping work", "shrink wrap", "stacking pallets", "stockroom", "supply room", "unloading", "unloading job", "unloading work", "van driver", "vending machines", "warehouse", "warehouse job", "warehouse night shift", "warehouse work"], "healthcare": ["assisted living", "blood pressure", "braces", "caregiver", "caring for seniors", "checking in patients", "chiropractor", "cleaning dental tools", "clinic", "clinic job", "clinic work", "cna", "dental", "dentist", "doctor office", "drawing blood", "eye doctor", "glasses", "grandparents", "grandparents job", "grandparents work", "healthcare", "healthcare job", "healthcare work", "help with clinic", "help with grandparents", "help with healthcare", "help with hospital", "help with medical", "help with nurse", "help with nursing", "help with seniors", "helping nurses", "helping sick people", "hipaa", "home health", "hospital", "hospital job", "hospital work", "lab samples", "medical", "medical job", "medical school prep", "medical work", "needles", "nurse", "nurse job", "nurse work", "nursing", "nursing home", "nursing job", "nursing work", "orthodontist", "patient care", "pharmacy", "pharmacy counter", "phlebotomy", "physical therapy", "physical therapy gym", "pills", "prescriptions", "rehab", "sanitizing rooms", "scrubs", "seniors", "seniors job", "seniors work", "stretching", "taking care of elderly", "taking vitals", "teeth", "vital signs", "wheelchair transport"], "public_safety": ["aed", "ambulance", "ambulance job", "ambulance work", "bouncer", "campus safety", "checking concert bags", "checking wristbands", "concert security", "cpr", "crossing guard", "directing road traffic", "disaster", "emergency", "emergency job", "emergency work", "emt", "fema", "fighting brush fires", "fire station", "firefighter", "first aid", "first aid tent", "first responder", "flagger", "forest fire", "gate guard", "help with ambulance", "help with emergency", "help with lifeguard", "help with paramedic", "help with pool", "help with swimming", "help with whistle", "lifeguard", "lifeguard job", "lifeguard work", "night watch", "paramedic", "paramedic job", "paramedic work", "patrol", "patrolling parking", "pool", "pool job", "pool rescue", "pool work", "road work traffic", "saving lives", "search and rescue", "security guard", "stop bleeding", "stop slow sign", "swimming", "swimming job", "swimming work", "tourniquet", "watching swimmers", "water rescue", "whistle", "whistle job", "whistle work", "wildland fire"], "education_child": ["after school", "after school homework", "arts and crafts", "babies", "babies job", "babies work", "babysitting", "babysitting job", "babysitting work", "camp counselor", "chess", "children", "children job", "children work", "classroom", "classroom helper", "daycare", "daycare job", "daycare work", "field games", "help with babies", "help with babysitting", "help with children", "help with daycare", "help with kids", "help with nanny", "help with preschool", "help with toddlers", "helping kids read", "helping with homework", "kids", "kids job", "kids work", "library", "math help", "music lessons", "nanny", "nanny job", "nanny work", "preschool", "preschool job", "preschool work", "reading help", "robotics", "school", "science club", "shelving books", "summer camp", "summer camp games", "teacher", "teaching", "teaching guitar", "teaching kids music", "teaching piano", "toddlers", "toddlers job", "toddlers work", "tutoring", "tutoring algebra", "watched cousins", "watched my brother", "watched my sister", "watching toddlers", "working with kids", "youth mentor"], "fitness_outdoor": ["athletics", "athletics job", "athletics work", "baseball", "baseball job", "baseball work", "basketball", "basketball job", "basketball work", "belay", "bouldering", "boxing", "camping", "coaching", "coaching job", "coaching kids soccer", "coaching work", "fitness", "fitness job", "fitness work", "football", "gym", "gym check in", "gymnastics", "help with athletics", "help with baseball", "help with basketball", "help with coaching", "help with fitness", "help with lifting", "help with soccer", "help with sports", "help with volleyball", "help with weights", "help with workout", "hiking", "jiu jitsu", "karate", "kayaking", "keeping score", "leading hikes", "lifting", "lifting job", "lifting work", "martial arts", "personal trainer", "pilates", "rafting", "rainforest", "referee", "reffing basketball", "rock climbing", "rock wall belay", "running", "skateboarding", "skatepark", "skiing", "snowboarding", "soccer", "soccer job", "soccer work", "sports", "sports job", "sports work", "swim coach", "swimming lessons", "tour guide", "track", "umpire", "volcano tour", "volleyball", "volleyball job", "volleyball work", "weights", "weights job", "weights work", "workout", "workout job", "workout work", "yoga", "zipline", "zipline harness"], "beauty_wellness": ["barber", "barber job", "barber work", "barbershop", "barbershop job", "barbershop work", "blow dry", "braids", "braids job", "braids work", "brows", "cleaning tattoo station", "clippers", "clippers job", "clippers work", "cold plunge", "coloring hair", "cosmetics", "cutting hair", "doing nails", "esthetician", "eyelashes", "facials", "fade", "fade job", "fade work", "front desk spa", "gel nails", "hair", "hair job", "hair work", "haircut", "haircut job", "haircut work", "hairstylist", "hairstylist job", "hairstylist work", "help with barber", "help with barbershop", "help with braids", "help with clippers", "help with fade", "help with hair", "help with haircut", "help with hairstylist", "help with salon", "help with shampoo", "lash extensions", "lashes", "makeup", "makeup counter", "manicure", "massage", "nail art", "nails", "pedicure", "piercing", "salon", "salon job", "salon work", "sauna", "shampoo", "shampoo job", "shampoo work", "skincare", "spa", "sterilizing", "sweeping barbershop", "tattoo", "tattoo shop", "towels", "washing hair", "waxing"], "animal_care": ["animal hospital", "animal shelter", "animals", "animals job", "animals work", "aquarium", "barn", "bathing dogs", "brushing dogs", "brushing horses", "cats", "cats job", "cats work", "chickens", "cleaning barn stalls", "cleaning dog kennels", "dog grooming", "dog walker", "doggy daycare", "dogs", "dogs job", "dogs work", "feeding horses", "feeding shelter cats", "fish tanks", "goats", "help with animals", "help with cats", "help with dogs", "help with kennel", "help with kittens", "help with pets", "help with puppies", "horses", "humane society", "kennel", "kennel job", "kennel work", "kittens", "kittens job", "kittens work", "livestock", "mucking stalls", "pet sitting", "pets", "pets job", "pets work", "puppies", "puppies job", "puppies work", "rescue animals", "saddle", "stables", "trail rides", "vet", "vet front desk", "veterinarian", "walking dogs", "walking neighborhood dogs", "washing dogs", "watching dogs", "wildlife"], "office_admin": ["air conditioned", "answering office phone", "answering phones", "apartments", "appointments", "appointments job", "appointments work", "assistant", "booking appointments", "calendar", "calendar job", "calendar work", "call center", "chat support", "copy shop", "courthouse", "customer support", "data entry", "desk job", "emails", "emails job", "emails work", "excel", "fast typist", "filing", "forms", "front desk", "front desk greeting", "google docs", "greeting visitors", "help with appointments", "help with calendar", "help with emails", "help with indoors", "help with office", "help with receptionist", "help with scheduling", "helping people online", "indoors", "indoors job", "indoors work", "law office", "leasing", "mail", "office", "office job", "office work", "organizing spreadsheets", "paperwork", "real estate office", "receptionist", "receptionist job", "receptionist work", "remote customer chat", "remote job", "replying to emails", "scheduling", "scheduling job", "scheduling work", "spreadsheets", "typing", "typing fast", "word", "work from home"], "finance_biz": ["accounting", "accounting job", "accounting work", "bank", "bank job", "bank teller", "bank work", "billing", "billing job", "billing work", "bookkeeping", "bookkeeping job", "bookkeeping work", "budget", "budget job", "budget work", "business", "closing deals", "commission", "counting bank cash", "credit union", "dropshipping", "ecommerce", "entering invoices", "entrepreneur", "fundraising", "help with accounting", "help with bank", "help with billing", "help with bookkeeping", "help with budget", "help with invoices", "help with math", "help with money", "help with numbers", "help with payroll", "help with quickbooks", "help with receipts", "helping with taxes", "insurance", "invoices", "invoices job", "invoices work", "math", "math job", "math work", "money", "money job", "money work", "numbers", "numbers job", "numbers work", "orders", "payroll", "payroll job", "payroll work", "purchasing", "quickbooks", "quickbooks job", "quickbooks work", "receipts", "receipts job", "receipts work", "running shopify", "sales", "sales calls", "selling online", "shopify", "taxes", "tracking receipts"], "it_cyber": ["apple", "blocking phishing", "cables", "chromebook", "chromebook job", "chromebook work", "cloud", "computers", "computers job", "computers work", "cracked screen", "cybersecurity", "firewalls", "fixing computers", "fixing school laptops", "fixing wifi", "hacking defense", "help desk", "help with chromebook", "help with computers", "help with ipad", "help with laptop", "internet", "ipad", "ipad job", "ipad work", "it", "laptop", "laptop job", "laptop work", "linux", "mac", "networking", "passwords", "pc", "phone repair", "printers", "replacing phone screens", "resetting passwords", "router", "servers", "setting up devices", "setting up printers", "tech support", "virus removal", "wifi", "windows"], "software_data": ["ai", "analyzing spreadsheets", "apps", "apps job", "apps work", "automation", "building web apps", "charts", "chatgpt", "code", "code job", "code work", "coding", "coding job", "coding roblox", "coding work", "css", "data", "databases", "developer", "engineer", "finding bugs", "fixing website bugs", "game dev", "gis", "help with apps", "help with code", "help with coding", "help with html", "help with javascript", "help with programming", "help with python", "help with react", "html", "html job", "html work", "javascript", "javascript job", "javascript work", "making games", "making websites", "maps", "mobile apps", "programming", "programming job", "programming work", "prompts", "python", "python job", "python work", "qa tester", "react", "react job", "react work", "roblox", "software", "sql", "testing games", "testing mobile games", "unity", "unreal", "writing python"], "creative_media": ["animation", "animation job", "animation work", "art", "camera", "canva", "capcut", "cartoons", "cartoons job", "cartoons work", "comics", "comics job", "comics work", "cutting tiktoks", "designing logos", "drawing", "drawing comics", "drawing job", "drawing work", "editing videos", "editing youtube videos", "filming", "graphic design", "help with animation", "help with cartoons", "help with comics", "help with drawing", "help with illustration", "help with logos", "help with manga", "help with painting", "help with posters", "help with sketching", "illustration", "illustration job", "illustration work", "laser engraving", "logos", "logos job", "logos work", "making beats", "making posters", "manga", "manga job", "manga work", "microphone", "music production", "painting", "painting job", "painting work", "photography", "photoshop", "podcast", "portraits", "posters", "posters job", "posters work", "premiere", "recording podcasts", "recording studio", "reels", "shooting portraits", "sketching", "sketching job", "sketching work", "social media", "sports photos", "stickers", "stories", "surf photos", "t shirt design", "taking pictures", "tiktok", "video", "writing", "youtube"], "events_stage": ["backstage", "backstage job", "backstage work", "cables", "concerts", "concerts job", "concerts work", "dj", "festival crew", "folding chairs", "gaff tape", "help with backstage", "help with concerts", "help with microphones", "help with roadie", "help with soundboard", "help with speakers", "help with spotlights", "help with stage", "live music", "merch booth", "merch table", "microphones", "microphones job", "microphones work", "music festivals", "parties", "photo booth", "playhouse", "roadie", "roadie job", "roadie work", "running stage cables", "scanning tickets", "selling band shirts", "selling concert tickets", "setting up speakers", "setting up wedding tents", "soundboard", "soundboard job", "soundboard work", "speakers", "speakers job", "speakers work", "spotlights", "spotlights job", "spotlights work", "stage", "stage job", "stage lights", "stage work", "tents", "theater", "ticket booth", "weddings", "wristbands"], "facilities": ["chlorine", "cleaned airbnbs", "cleaning", "cleaning job", "cleaning solar panels", "cleaning vacation rentals", "cleaning work", "custodian", "fixing apartments", "folding towels", "headphones job", "help with cleaning", "help with housekeeping", "help with janitor", "help with laundry", "help with mopping", "help with sweeping", "help with vacuuming", "housekeeping", "housekeeping job", "housekeeping work", "janitor", "janitor job", "janitor work", "laundry", "laundry job", "laundry work", "making beds", "mopping", "mopping hallways", "mopping job", "mopping work", "night janitor", "pool cleaning", "quiet night shift", "recycling", "restrooms", "skimming pools", "skimming swimming pools", "sweeping", "sweeping job", "sweeping work", "trash", "turning over airbnbs", "turnover cleaning", "vacation rentals", "vacuuming", "vacuuming job", "vacuuming work", "washing storefront windows", "washing windows", "working alone"], "management": ["assistant manager", "closing register safe", "closing store", "club president", "counting safe", "eagle scout", "help with keyholder", "help with leader", "help with leadership", "help with manager", "help with supervisor", "in charge", "keyholder", "keyholder job", "keyholder work", "leader", "leader job", "leader work", "leadership", "leadership job", "leadership work", "leading shift", "making crew schedule", "making schedules", "manager", "manager job", "manager work", "opening store", "running my own business", "running student club", "shift lead", "student council", "supervisor", "supervisor job", "supervisor work", "team captain", "training new hires", "training new people"]};
  const COURSE_INTENTS = {"rc-cpr-adult-ped": ["cpr", "first aid", "aed", "heart attack", "choking", "heimlich", "save a life", "red cross", "mouth to mouth", "chest compressions", "pass out", "fainted", "emergency", "camp job", "coach"], "aha-heartsaver": ["aha", "american heart", "heartsaver", "ecard", "workplace cpr", "gym trainer cpr", "osha cpr", "defibrillator", "security cpr"], "aha-bls": ["bls", "basic life support", "hospital cpr", "nurse cpr", "cna", "emt", "medical school", "dental cpr", "clinical", "healthcare cpr", "two rescuer"], "acs-stop-bleed": ["bleeding", "blood", "deep cut", "tourniquet", "chainsaw accident", "shark bite", "trauma", "wound", "gunshot", "car crash", "free medical", "stop the bleed", "30 minutes", "fast free"], "rc-babysitting": ["babysitter", "babysitting", "watch kids", "nanny", "diapers", "infants", "toddlers", "parents trust", "first job 14", "first job 15", "childcare"], "rc-naloxone": ["narcan", "naloxone", "overdose", "opioid", "fentanyl", "concert safety", "festival medic", "party safety", "nose spray"], "rc-water-safety": ["swimming", "pool safety", "drowning", "beach safety", "ocean safety", "water watcher", "free red cross", "kids near water"], "servsafe-food-handler": ["food handler", "food card", "health card", "kitchen permit", "servsafe", "work in restaurant", "cafe job", "barista card", "cooking temps", "food truck", "cheap cert", "15 dollars"], "servsafe-allergens": ["peanuts", "gluten", "food allergy", "epipen", "dairy free", "cross contamination", "bakery safety"], "tips-alcohol": ["alcohol card", "liquor card", "bartending license", "serve beer", "pour wine", "check fake id", "tips certified", "barback", "waiter alcohol"], "cannabis-rvt": ["budtender license", "dispensary card", "weed shop job", "cannabis permit", "metrc", "responsible vendor", "420 job"], "osha-10-const": ["osha", "osha 10", "construction card", "hard hat card", "work on job site", "carpentry safety", "solar safety", "roofing safety", "careersafe", "plastic safety card"], "osha-10-gen": ["warehouse safety", "factory card", "general industry", "lockout tagout", "shop safety", "welding safety"], "boatus-free": ["boat license", "boater card", "drive a boat", "jet ski", "pwc", "deckhand", "coast guard", "ocean job", "marina", "free boat", "boatus", "sailing"], "faa-trust-drone": ["drone license", "fly drone", "faa", "quadcopter", "dji", "aerial video", "free drone", "trust certificate", "25 minutes"], "epa-608-hvac": ["hvac license", "fix ac", "freon license", "refrigerant", "epa 608", "air conditioner", "mini split", "universal 608"], "forklift-theory": ["forklift license", "drive forklift", "warehouse driver", "pallet lift", "lumber yard", "hi lo"], "nsc-defensive-driving": ["cheaper car insurance", "insurance discount", "safe driver", "delivery driver", "clean driving", "traffic school"], "fema-is-100": ["fema", "ics 100", "is 100", "firefighter", "wildland fire", "park ranger", "emt", "government cert", "disaster", "free federal"], "fema-is-700": ["nims", "is 700", "emergency management", "fire academy", "rescue squad", "police prep"], "cdc-heads-up": ["concussion", "head injury", "coach soccer", "coach basketball", "referee", "umpire", "youth sports", "cdc", "free coaching"], "bloodborne-pathogens": ["tattoo", "tattoo shop", "tattoo apprentice", "piercing", "barber sanitation", "salon hygiene", "needles", "biohazard", "bbp", "body fluids"], "fcc-web-design": ["learn to code", "make websites", "html", "css", "web design", "free coding", "work from home tech", "portfolio"], "fcc-js-python": ["javascript", "python", "programming", "software engineer", "coding games", "algorithms", "free developer"], "ibm-skillsbuild": ["ai certificate", "artificial intelligence", "ibm", "it support", "help desk", "free tech badge", "high school tech"], "cisco-netacad": ["cybersecurity", "hacker defense", "networking", "wifi", "cisco", "linux", "routers"], "google-career-certs": ["google certificate", "ux design", "data analytics", "project manager", "it career", "no degree"], "google-skillshop": ["google ads", "google analytics", "seo", "website traffic", "free google"], "hubspot-marketing": ["social media job", "instagram marketing", "tiktok marketing", "digital marketing", "brand", "content creator"], "intuit-bookkeeping": ["bookkeeper", "quickbooks", "accounting", "good with numbers", "office money", "payroll", "remote bookkeeping"], "canva-design": ["graphic design", "canva", "posters", "flyers", "logos", "merch design", "creative free"], "typing-wpm-cert": ["typing test", "words per minute", "wpm", "911 dispatcher", "data entry", "receptionist", "5 minutes free"]};
  const ROOM_INTENTS = {"resume_typewriter": ["resume", "cv", "get a job", "job application", "apply for work", "work history", "cover letter", "typewriter", "interview"], "cert_hub": ["cpr", "certifications", "certificates", "online courses", "food handler", "osha", "free license", "boating card", "drone test", "first aid", "skills hub"], "paycheck_tin": ["paycheck", "paystub", "boss shorted me", "shortchanged", "w2", "tax refund", "taxes", "irs", "hourly pay", "overtime", "take home pay", "scan check"], "the_boss": ["to do list", "checklist", "daily plan", "first 90 days", "stay on track", "chores", "get things done", "clipboard"], "graphing_calc": ["calculator", "math", "graph", "plot equation", "algebra", "trig", "sine", "parabola", "desmos"], "car_garage": ["buy a car", "first car", "car payment", "car loan", "mechanic ripping me off", "repair quote", "brakes cost", "split gas", "road trip gas"], "driving_sim": ["learn to drive", "driving test", "road test", "permit test", "dmv", "parallel parking", "highway merge", "school bus", "steering wheel"], "college_corkboard": ["college", "trade school", "apprenticeship", "scholarships", "fafsa", "financial aid", "after high school", "uh manoa", "future plan"], "future_globe": ["world map", "globe", "countries", "geography", "atlas", "earth", "wikipedia places"], "flip_clock": ["timer", "pomodoro", "focus", "study timer", "alarm clock", "wake up", "countdown", "split flap"], "homework_quiz": ["homework", "study", "flashcards", "quiz me", "test tomorrow", "scan textbook", "snap notes", "speed test", "college exam", "midterm", "finals", "ap exam", "study prompt", "gemini quiz", "lecture notes"], "lab_microscope": ["microscope", "soil microscope", "dr dirt", "slides", "bacteria", "nematode", "fungi", "cells", "biology", "ap bio", "microbiology", "forensics", "hemocytometer", "wet mount", "lab"], "poster_studio": ["posters", "poster maker", "wall posters", "room decorations", "rewards", "earned posters", "points", "custom poster", "handmade by uncle josh", "handmade by joshua", "birthday poster", "hang poster"], "infinite_brainstorm": ["brainstorm", "mind map", "ideas", "whiteboard", "bubbles", "plan project"], "infinite_doodle": ["doodle", "draw", "sketchpad", "pen", "scribble", "notebook"], "scam_radar": ["scam", "is this fake", "weird text", "sketchy dm", "fake check", "zelle trap", "phishing", "ripoff"], "skate_bike_fixes": ["fix skateboard", "skateboard", "clean bearings", "bones reds", "bearings", "grip tape", "wheel bite", "loose trucks", "kingpin", "bushings", "longboard", "cruiser", "bike chain", "dropped chain", "flat bike tire", "inner tube", "presta", "schrader", "bike brakes", "skipping gears", "derailleur", "scooter headset", "rollerblades", "quad skates", "ebike", "escooter"], "skate_toolbox": ["car toolbox", "home toolbox", "jump start car", "dead battery", "jumper cables", "flat car tire", "change spare tire", "lug nuts", "tire psi", "check oil", "dipstick", "cabin air filter", "wiper blades", "blown fuse", "dead key fob", "overflowing toilet", "clogged toilet", "running toilet", "clogged sink", "shower drain", "garbage disposal", "tripped breaker", "gfci outlet", "power went out", "stripped screw", "drywall hole", "patch wall", "squeaky door", "how to fix"], "fast_meals": ["hungry", "what to eat", "cook dinner", "5 ingredients", "ramen", "eggs", "cheap food", "skillet", "recipes"], "telescope": ["stars", " constellations", "planets", "moon", "astronomy", "night sky", "meteor shower", "telescope", "stargazing"], "quiet_lantern": ["stressed", "anxious", "panic", "breathe", "calm down", "cant sleep", "relax", "meditate", "lantern"], "vent_tin": ["mad", "vent", "burn letter", "shred", "let it go", "bad day", "write feelings"], "rage_cellar": ["angry", "smash", "break stuff", "rage room", "shatter glass", "trapdoor"], "rain_mixer": ["rain sounds", "white noise", "thunder", "fireplace", "ambient", "focus noise", "sleep sounds"], "qr_jukebox": ["music", "songs", "spotify", "playlist", "jukebox", "party queue", "qr song"], "sounds_studio": ["make beats", "drum pads", "record mic", "rap", "sing", "audio studio"], "manga_maker": ["manga", "anime", "draw character", "comic book", "halftone", "marionette"], "toon_ink_studio": ["cartoon", "90s toon", "rubber hose", "1930s ink", "color comic"], "reading_rack": ["read books", "stories", "poems", "the raven", "borrowed cheer", "when winter had teeth", "dr dirt", "dr seuss"], "novel_editor": ["write a book", "write story", "chapters", "publish book", "author", "novel"], "arcade_booth": ["play games", "arcade", "retro games", "high score", "2 player", "orbie invaders", "pac man"], "art_studio": ["character studio", "game pieces", "sprite maker", "pixel art", "cutout photo", "remove background", "photopea", "shoot tacos", "friend face", "custom bullets", "pac mouth"], "uber_yeets": ["uber yeets", "crazy taxi", "food delivery", "night touge", "drift car"], "karen_kombat": ["karen kombat", "retail fighter", "boba fight", "slapstick fighter"], "skate_plaza_3d": ["skate plaza", "tony hawk", "skateboard game", "bmx", "rollerblade", "kickflip"], "train_heist_3d": ["train runner", "007 canyon", "sunset canyon express", "train boss"], "swarm_360_3d": ["neon lot 360", "swarm survivor", "zombie swarm", "parking lot shooter"], "game_builder": ["make a game", "build game", "custom game", "code free game"], "beast_kombat": ["fighting game", "beast kombat", "unicorn fighter", "arena"], "marble_madness": ["marble", "tilt game", "roll ball", "maze"], "orbie_chomp": ["pac man style", "orbie chomp", "maze chomp"], "spinner_wheel": ["spin wheel", "cant decide", "pick for me", "random choice", "coin flip"], "flip_phone": ["chat", "text friends", "make meme", "meme generator", "qr share", "contacts"], "hidden_vault": ["passwords", "secret", "lockbox", "hide link", "encrypted", "floorboard"], "skill_judge": ["olympic judge", "rate my trick", "kickflip score", "kendama", "yoyo", "hacky sack", "juggling"], "camera_sync": ["multi camera", "film with friends", "sync phones", "two angles", "skate video"]};
  const TYPO_MAP = {"electrisian": "electrical", "eletrician": "electrical", "plummer": "plumbing_hvac", "carpanter": "construction", "machanic": "automotive", "mecanic": "automotive", "restaraunt": "culinary", "barrista": "coffee", "dispencery": "dispensary", "budtendor": "dispensary", "lifegaurd": "public_safety", "babysiting": "education_child", "phlebotamy": "healthcare", "pharmasy": "healthcare", "warehose": "logistics", "forclift": "logistics", "weldr": "welding_mfg", "landscapping": "agriculture", "veternary": "animal_care", "recepsionist": "office_admin", "bookeeping": "finance_biz", "cybersecurty": "it_cyber", "programing": "software_data", "photografy": "creative_media", "housekeping": "facilities", "conscussion": "cdc-heads-up", "servsafe": "servsafe-food-handler", "servesafe": "servsafe-food-handler", "foodhandlers": "servsafe-food-handler", "tourniquette": "acs-stop-bleed", "narcan": "rc-naloxone", "boaters": "boatus-free", "paystuh": "paycheck_tin", "resumee": "resume_typewriter", "calulator": "graphing_calc"};

  // Map each Career Cluster -> Top Recommended Course IDs so plain-English career searches find matching Certs too!
  const CLUSTER_TO_COURSES = {
    dispensary: ['cannabis-rvt', 'tips-alcohol', 'rc-naloxone'],
    coffee: ['servsafe-food-handler', 'servsafe-allergens'],
    culinary: ['servsafe-food-handler', 'servsafe-allergens'],
    hospitality: ['tips-alcohol', 'servsafe-food-handler', 'rc-cpr-adult-ped'],
    retail: ['rc-cpr-adult-ped', 'hubspot-marketing', 'canva-design'],
    construction: ['osha-10-const', 'acs-stop-bleed', 'forklift-theory'],
    electrical: ['osha-10-const', 'epa-608-hvac', 'cisco-netacad'],
    plumbing_hvac: ['epa-608-hvac', 'osha-10-const'],
    welding_mfg: ['osha-10-gen', 'acs-stop-bleed', 'forklift-theory'],
    automotive: ['osha-10-gen', 'nsc-defensive-driving', 'epa-608-hvac'],
    agriculture: ['osha-10-const', 'acs-stop-bleed', 'faa-trust-drone'],
    maritime: ['boatus-free', 'rc-water-safety', 'rc-cpr-adult-ped', 'acs-stop-bleed'],
    aviation: ['faa-trust-drone', 'fema-is-100', 'osha-10-gen'],
    logistics: ['forklift-theory', 'nsc-defensive-driving', 'osha-10-gen'],
    healthcare: ['aha-bls', 'bloodborne-pathogens', 'rc-cpr-adult-ped', 'acs-stop-bleed'],
    public_safety: ['rc-cpr-adult-ped', 'acs-stop-bleed', 'fema-is-100', 'fema-is-700', 'rc-naloxone'],
    education_child: ['rc-babysitting', 'rc-cpr-adult-ped', 'cdc-heads-up', 'rc-water-safety'],
    fitness_outdoor: ['cdc-heads-up', 'aha-heartsaver', 'rc-cpr-adult-ped', 'acs-stop-bleed'],
    beauty_wellness: ['bloodborne-pathogens', 'canva-design', 'hubspot-marketing'],
    animal_care: ['rc-cpr-adult-ped', 'acs-stop-bleed'],
    office_admin: ['typing-wpm-cert', 'intuit-bookkeeping', 'google-career-certs'],
    finance_biz: ['intuit-bookkeeping', 'hubspot-marketing', 'google-skillshop'],
    it_cyber: ['ibm-skillsbuild', 'cisco-netacad', 'google-career-certs'],
    software_data: ['fcc-web-design', 'fcc-js-python', 'ibm-skillsbuild', 'google-career-certs'],
    creative_media: ['canva-design', 'faa-trust-drone', 'hubspot-marketing', 'fcc-web-design'],
    events_stage: ['osha-10-gen', 'rc-naloxone', 'rc-cpr-adult-ped'],
    facilities: ['osha-10-gen', 'bloodborne-pathogens', 'epa-608-hvac'],
    management: ['servsafe-food-handler', 'osha-10-gen', 'google-career-certs', 'intuit-bookkeeping']
  };

  const STOP_WORDS = new Set(['i','me','my','we','want','to','a','an','the','in','on','at','for','with','and','or','of','is','am','are','be','do','something','job','jobs','work','working','like','love','good','get','how','can','find','need','that','it']);

  function stemWord(w) {
    if (w.length <= 3) return w;
    return w
      .replace(/ies$/, 'y')
      .replace(/(ing|ers|er|ed|es|s)$/, (m) => (w.length - m.length >= 3 ? '' : m));
  }

  function trigrams(s) {
    const p = '  ' + s + ' ';
    const out = new Set();
    for (let i = 0; i < p.length - 2; i++) out.add(p.slice(i, i + 3));
    return out;
  }

  function trigramSim(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (Math.abs(a.length - b.length) > 4) return 0;
    const ta = trigrams(a), tb = trigrams(b);
    let hit = 0;
    ta.forEach(g => { if (tb.has(g)) hit++; });
    return (2 * hit) / (ta.size + tb.size);
  }

  function tokenizeQuery(raw) {
    const clean = String(raw || '').toLowerCase().replace(/[^a-z0-9$\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return { clean: '', tokens: [], stems: [], mappedTargets: [] };
    const rawTokens = clean.split(' ').filter(Boolean);
    const mappedTargets = [];
    const tokens = [];
    rawTokens.forEach(t => {
      if (TYPO_MAP[t]) mappedTargets.push(TYPO_MAP[t]);
      if (!STOP_WORDS.has(t) || rawTokens.length <= 2) tokens.push(t);
    });
    const stems = tokens.map(stemWord);
    return { clean, tokens, stems, mappedTargets };
  }

  function scorePhraseList(qObj, phrases, targetId) {
    if (!qObj.clean) return 0;
    let score = 0;
    if (qObj.mappedTargets.includes(targetId)) score += 28;
    for (let i = 0; i < phrases.length; i++) {
      const ph = phrases[i];
      if (ph === qObj.clean) { score += 34; continue; }
      if (qObj.clean.length >= 3 && ph.indexOf(qObj.clean) !== -1) { score += 16; continue; }
      if (ph.length >= 4 && qObj.clean.indexOf(ph) !== -1) { score += 18; continue; }
      for (let t = 0; t < qObj.tokens.length; t++) {
        const tok = qObj.tokens[t], st = qObj.stems[t];
        if (tok.length < 2) continue;
        if (ph === tok || ph === st) score += 10;
        else if (tok.length >= 3 && ph.indexOf(tok) === 0) score += 7;
        else if (st.length >= 3 && ph.indexOf(st) !== -1) score += 4;
        else if (tok.length >= 5 && ph.indexOf(' ') === -1 && trigramSim(tok, ph) >= 0.56) score += 6;
      }
    }
    return score;
  }

  function rankClusters(query) {
    const qObj = tokenizeQuery(query);
    if (!qObj.clean) return [];
    const ranked = [];
    Object.keys(CLUSTER_INTENTS).forEach(cid => {
      const sc = scorePhraseList(qObj, CLUSTER_INTENTS[cid], cid);
      if (sc > 0) ranked.push({ cid, score: sc });
    });
    ranked.sort((a, b) => b.score - a.score);
    return ranked;
  }

  function searchCourses(query, coursesArray) {
    const qObj = tokenizeQuery(query);
    if (!qObj.clean) return coursesArray;
    const clusterHits = rankClusters(query).slice(0, 3);
    const clusterBoost = {};
    clusterHits.forEach((ch, idx) => {
      (CLUSTER_TO_COURSES[ch.cid] || []).forEach(courseId => {
        clusterBoost[courseId] = Math.max(clusterBoost[courseId] || 0, Math.round(ch.score * (idx === 0 ? 0.75 : 0.45)));
      });
    });

    const wantsFree = /\b(free|\$0|zero cost|no money|broke)\b/.test(qObj.clean);
    const wantsFast = /\b(fast|quick|today|tonight|hour|minutes|same day|easy)\b/.test(qObj.clean);

    const scored = [];
    coursesArray.forEach(c => {
      const hay = (c.title + ' ' + c.org + ' ' + c.jobs + ' ' + c.cost + ' ' + c.time + ' ' + (c.cheat || '')).toLowerCase();
      const extra = COURSE_INTENTS[c.id] || [];
      let sc = scorePhraseList(qObj, extra, c.id) * 2 + scorePhraseList(qObj, [c.title.toLowerCase(), c.jobs.toLowerCase()], c.id);
      sc += (clusterBoost[c.id] || 0);
      qObj.stems.forEach(st => {
        if (st.length >= 3 && hay.indexOf(st) !== -1) sc += 5;
      });
      if (wantsFree && c.free) sc += 20;
      if (wantsFast && /min|1 hr|90 min|2 hr/.test(c.time)) sc += 14;
      if (sc > 0) scored.push({ course: c, score: sc });
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.map(x => x.course);
  }

  function searchRoles(query, allRolesIndex, limit) {
    const qObj = tokenizeQuery(query);
    if (!qObj.clean || qObj.clean.length < 2) return [];
    const topClusters = rankClusters(query).slice(0, 3);
    const cMap = {};
    topClusters.forEach((tc, i) => { cMap[tc.cid] = tc.score * (i === 0 ? 1 : 0.6); });

    const scored = [];
    for (let i = 0; i < allRolesIndex.length; i++) {
      const it = allRolesIndex[i];
      let sc = 0;
      if (it.l === qObj.clean) sc += 120;
      else if (it.l.indexOf(qObj.clean) === 0) sc += 80;
      else if (it.l.indexOf(qObj.clean) !== -1) sc += 55;

      for (let t = 0; t < qObj.tokens.length; t++) {
        const tok = qObj.tokens[t], st = qObj.stems[t];
        if (tok.length < 2) continue;
        if (it.l.indexOf(tok) !== -1) sc += 24;
        else if (st.length >= 3 && it.l.indexOf(st) !== -1) sc += 16;
        else if (tok.length >= 5) {
          const words = it.l.split(/[^a-z0-9]+/);
          for (let w = 0; w < words.length; w++) {
            if (trigramSim(tok, words[w]) >= 0.56) { sc += 18; break; }
          }
        }
      }
      if (cMap[it.c]) {
        // Prefer approachable entry-level / recognizable titles when matched by broad vibe/intent!
        const approachable = !/(Apprentice|Specialist|Coordinator|Associate)/.test(it.t) ? 4 : 2;
        sc += Math.min(32, cMap[it.c]) + approachable;
      }
      if (sc > 0) scored.push({ t: it.t, c: it.c, sc });
    }
    scored.sort((a, b) => b.sc - a.sc);
    const seen = new Set(), out = [];
    for (let i = 0; i < scored.length && out.length < (limit || 8); i++) {
      if (!seen.has(scored[i].t)) {
        seen.add(scored[i].t);
        out.push(scored[i].t);
      }
    }
    return out;
  }

  function searchRooms(query) {
    const qObj = tokenizeQuery(query);
    if (!qObj.clean) return null;
    const hits = [];
    Object.keys(ROOM_INTENTS).forEach(appId => {
      const sc = scorePhraseList(qObj, ROOM_INTENTS[appId].concat([appId.replace(/_/g, ' ')]), appId);
      if (sc > 0) hits.push({ appId, score: sc });
    });
    hits.sort((a, b) => b.score - a.score);
    return hits.map(h => h.appId);
  }

  
  // =========================================================================
  // Shared Earned Room Points & Poster Milestones Calculator (BackroomRewards)
  // =========================================================================
  (function initBackroomRewards() {
    function readJsonSafe(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) return fallback;
        const parsed = JSON.parse(raw);
        return parsed !== null && parsed !== undefined ? parsed : fallback;
      } catch (_e) {
        return fallback;
      }
    }

    function getDeviceCreatorId() {
      try {
        let id = localStorage.getItem('backroom_author_device_id') || localStorage.getItem('br_resume_device_v1');
        if (!id) {
          id = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
        }
        localStorage.setItem('backroom_author_device_id', id);
        return id;
      } catch (_e) {
        return 'dev_local_session';
      }
    }

    function computeSummary() {
      const breakdown = [];
      let totalEarnedPts = 0;
      let activityCount = 0;

      // 1. Free Classes & Certifications (br_earned_certs_v1)
      const certsMap = readJsonSafe('br_earned_certs_v1', {});
      const certCount = (certsMap && typeof certsMap === 'object') ? Object.keys(certsMap).filter(k => certsMap[k]).length : 0;
      if (certCount > 0) {
        const pts = Math.min(320, certCount * 40);
        totalEarnedPts += pts;
        activityCount += certCount;
        breakdown.push({ id: 'certs', label: 'Free Classes & Certifications', count: certCount, pts, detail: certCount + ' completed' });
      }

      // 2. Resume Builder (br_earned_resume_ready_v1 / br_pro_resume_v4)
      let resumeReady = false;
      try { resumeReady = localStorage.getItem('br_earned_resume_ready_v1') === '1'; } catch (_e) {}
      if (!resumeReady) {
        const rDoc = readJsonSafe('br_pro_resume_v4', null);
        if (rDoc && (rDoc.name || (Array.isArray(rDoc.jobs) && rDoc.jobs.length > 0))) resumeReady = true;
      }
      if (resumeReady) {
        totalEarnedPts += 50;
        activityCount += 1;
        breakdown.push({ id: 'resume', label: 'Resume Built on Typewriter', count: 1, pts: 50, detail: 'ATS resume ready' });
      }

      // 3. Microscope Simulator Labs & 12-Min Story Cases (br_earned_microscope_v1)
      const scopeRec = readJsonSafe('br_earned_microscope_v1', { slides: {}, cases: {} });
      const slideCount = (scopeRec && scopeRec.slides && typeof scopeRec.slides === 'object') ? Object.keys(scopeRec.slides).length : 0;
      const caseCount = (scopeRec && scopeRec.cases && typeof scopeRec.cases === 'object') ? Object.keys(scopeRec.cases).length : 0;
      if (slideCount > 0 || caseCount > 0) {
        const pts = Math.min(450, slideCount * 25 + caseCount * 60);
        totalEarnedPts += pts;
        activityCount += slideCount + caseCount;
        breakdown.push({
          id: 'microscope',
          label: 'Lab & Soil Microscope',
          count: slideCount + caseCount,
          pts,
          detail: slideCount + ' slide' + (slideCount === 1 ? '' : 's') + (caseCount ? (' · ' + caseCount + ' story case' + (caseCount === 1 ? '' : 's')) : '')
        });
      }

      // 4. Gemini Homework & College Speed Tests (br_earned_homework_v1)
      const hwRec = readJsonSafe('br_earned_homework_v1', { rounds: [] });
      const hwRounds = (hwRec && Array.isArray(hwRec.rounds)) ? hwRec.rounds : [];
      if (hwRounds.length > 0) {
        let hwPts = 0;
        hwRounds.slice(0, 24).forEach(r => {
          hwPts += (Number(r && r.pts) || 15);
        });
        hwPts = Math.min(360, hwPts);
        totalEarnedPts += hwPts;
        activityCount += hwRounds.length;
        breakdown.push({ id: 'homework', label: 'Homework & College Speed Tests', count: hwRounds.length, pts: hwPts, detail: hwRounds.length + ' passed blitz' + (hwRounds.length === 1 ? '' : 'es') });
      }

      // 5. 3D Driving Simulator & Westminster DMV Road Test (br_drive_levels_passed_v6)
      const driveMap = readJsonSafe('br_drive_levels_passed_v6', {});
      const driveKeys = (driveMap && typeof driveMap === 'object') ? Object.keys(driveMap).filter(k => driveMap[k]) : [];
      if (driveKeys.length > 0) {
        const passedDmv = Boolean(driveMap['8'] || driveMap['lv8'] || driveMap['dmv'] || driveKeys.length >= 8);
        const pts = Math.min(235, driveKeys.length * 20 + (passedDmv ? 75 : 0));
        totalEarnedPts += pts;
        activityCount += driveKeys.length;
        breakdown.push({ id: 'driving', label: '3D Driving & DMV Road Test', count: driveKeys.length, pts, detail: passedDmv ? 'Westminster DMV Road Test Passed!' : (driveKeys.length + ' driving level' + (driveKeys.length === 1 ? '' : 's')) });
      }

      // 6. Olympic Real-Camera Skill Cards & Gear/Home Fix-It Walkthroughs
      const skillCards = readJsonSafe('backroom_olympic_cards_v3', []);
      const skillCount = Array.isArray(skillCards) ? skillCards.length : ((skillCards && Array.isArray(skillCards.cards)) ? skillCards.cards.length : 0);
      const skateFixes = readJsonSafe('backroom_skate_bike_fixes_v13', {});
      const homeFixes = readJsonSafe('backroom_car_home_toolbox_v13', {});
      const fixCount =
        ((skateFixes && typeof skateFixes === 'object') ? Object.keys(skateFixes).filter(k => skateFixes[k]).length : 0) +
        ((homeFixes && typeof homeFixes === 'object') ? Object.keys(homeFixes).filter(k => homeFixes[k]).length : 0);
      if (skillCount > 0 || fixCount > 0) {
        const pts = Math.min(250, skillCount * 25 + Math.min(8, fixCount) * 15);
        totalEarnedPts += pts;
        activityCount += skillCount + (fixCount > 0 ? 1 : 0);
        breakdown.push({ id: 'skills', label: 'Olympic Skill Cards & Gear Fixes', count: skillCount + fixCount, pts, detail: skillCount + ' skill card' + (skillCount === 1 ? '' : 's') + (fixCount ? (' · ' + fixCount + ' fix steps') : '') });
      }

      // 7. Sky Observatory Stars & Constellations (br_earned_stars_v1 / backroom_gps_last)
      const starRec = readJsonSafe('br_earned_stars_v1', { stars: [] });
      const starCount = (starRec && Array.isArray(starRec.stars)) ? starRec.stars.length : (localStorage.getItem('backroom_gps_last') ? 1 : 0);
      if (starCount > 0) {
        const pts = Math.min(180, starCount * 15);
        totalEarnedPts += pts;
        activityCount += starCount;
        breakdown.push({ id: 'stars', label: 'Sky Observatory Stargazing', count: starCount, pts, detail: starCount + ' sky observation' + (starCount === 1 ? '' : 's') });
      }

      // 8. Book Authorship Weighted by Real Human Editing & Writing (backroom_earned_book_craft_v1)
      const craft = readJsonSafe('backroom_earned_book_craft_v1', null);
      if (craft && typeof craft === 'object') {
        const manualDumps = Number(craft.manualDumps) || 0;
        const promptEdits = Number(craft.promptEdits) || 0;
        const manualWords = Number(craft.manualWordDelta) || 0;
        const published = Number(craft.publishedBooks) || 0;
        const craftActions = manualDumps + promptEdits + published;
        if (craftActions > 0 || manualWords >= 60) {
          const pts = Math.min(280, manualDumps * 20 + promptEdits * 10 + Math.floor(Math.max(0, manualWords) / 40) * 8 + published * 35);
          if (pts > 0) {
            totalEarnedPts += pts;
            activityCount += Math.max(1, published || (manualDumps > 0 ? 1 : 0));
            breakdown.push({ id: 'books', label: 'Original Book Editing & Writing', count: Math.max(1, craftActions), pts, detail: manualDumps + ' manual edits · ' + promptEdits + ' guided rewrites' });
          }
        }
      }

      // 9. Community Reads, Reader Comments & Game Plays (cached from /api/creator-milestones)
      const comm = readJsonSafe('br_creator_milestones_cache_v1', { totalBookReads: 0, totalBookComments: 0, totalGamePlays: 0 });
      const bookReads = Number(comm.totalBookReads) || 0;
      const bookComments = Number(comm.totalBookComments) || 0;
      const gamePlays = Number(comm.totalGamePlays) || 0;
      const commPts = Math.min(400, bookReads * 5 + bookComments * 10 + gamePlays * 5);
      if (commPts > 0) {
        totalEarnedPts += commPts;
        breakdown.push({
          id: 'community',
          label: 'Community Reads, Comments & Game Plays',
          count: bookReads + bookComments + gamePlays,
          pts: commPts,
          detail: bookReads + ' reads · ' + bookComments + ' comments · ' + gamePlays + ' game plays'
        });
      }

      const spentRec = readJsonSafe('br_poster_spent_v1', { spentPts: 0, posterCount: 0 });
      const spentPts = Math.max(0, Number(spentRec.spentPts) || 0);
      const posterCount = Math.max(0, Number(spentRec.posterCount) || 0);
      const availablePts = Math.max(0, totalEarnedPts - spentPts);

      return {
        deviceId: getDeviceCreatorId(),
        totalEarnedPts,
        spentPts,
        availablePts,
        posterCount,
        nextAiPosterCost: posterCount === 0 ? 25 : 50,
        activityCount,
        breakdown,
        community: {
          bookReads,
          bookComments,
          gamePlays,
          birthdayEnabled: comm.birthdayEnabled !== false,
          birthdayCooldownUntil: Number(comm.birthdayCooldownUntil) || 0
        }
      };
    }

    function spendPointsForAiPoster(cost) {
      const sum = computeSummary();
      const c = Math.max(0, Number(cost) || 0);
      if (sum.availablePts < c) return { ok: false, summary: sum };
      const spentRec = readJsonSafe('br_poster_spent_v1', { spentPts: 0, posterCount: 0 });
      spentRec.spentPts = (Number(spentRec.spentPts) || 0) + c;
      spentRec.posterCount = (Number(spentRec.posterCount) || 0) + 1;
      try { localStorage.setItem('br_poster_spent_v1', JSON.stringify(spentRec)); } catch (_e) {}
      return { ok: true, summary: computeSummary() };
    }

    function getMyModCodes() {
      const codes = new Set();
      ['backroom_arcade_mods_v1', 'backroom_flagship_mods_v1'].forEach(k => {
        const obj = readJsonSafe(k, {});
        if (obj && typeof obj === 'object') {
          Object.values(obj).forEach(v => {
            if (v && v.twoPlayerCode) codes.add(String(v.twoPlayerCode).replace(/\D/g, '').slice(0, 6));
            if (v && v.shareCode) codes.add(String(v.shareCode).replace(/\D/g, '').slice(0, 6));
          });
        }
      });
      const localCodes = readJsonSafe('br_my_published_mod_codes_v1', []);
      if (Array.isArray(localCodes)) localCodes.forEach(c => { if (c) codes.add(String(c).replace(/\D/g, '').slice(0, 6)); });
      return Array.from(codes).filter(c => c.length === 6);
    }

    window.BackroomRewards = {
      getDeviceCreatorId,
      computeSummary,
      spendPointsForAiPoster,
      getMyModCodes
    };
  })();


  // Global Spider-Web Mute Enforcement (backroom_global_mute_v1) across all sub-modules
  (function initBackroomGlobalMuteGuard() {
    const MUTE_KEY = 'backroom_global_mute_v1';
    const trackedContexts = [];
    function isGlobalMuted() {
      try { return localStorage.getItem(MUTE_KEY) === '1'; } catch (_e) { return false; }
    }
    function syncDomAndAudioMute() {
      const muted = isGlobalMuted();
      try {
        document.querySelectorAll('audio, video').forEach(function (el) {
          el.muted = muted;
        });
      } catch (_e) {}
      if (muted && typeof window.speechSynthesis !== 'undefined') {
        try { window.speechSynthesis.cancel(); } catch (_e) {}
      }
      trackedContexts.forEach(function (ctx) {
        try {
          if (!ctx || ctx.state === 'closed') return;
          if (muted && ctx.state === 'running') ctx.suspend().catch(function () {});
          else if (!muted && ctx.state === 'suspended' && ctx.__brAutoMuted) {
            ctx.__brAutoMuted = false;
            ctx.resume().catch(function () {});
          }
          if (muted) ctx.__brAutoMuted = true;
        } catch (_e) {}
      });
    }
    const OrigAC = window.AudioContext || window.webkitAudioContext;
    if (OrigAC && !OrigAC.__brMuteWrapped) {
      const WrappedAC = function () {
        const ctx = new OrigAC(...arguments);
        trackedContexts.push(ctx);
        if (isGlobalMuted()) {
          ctx.__brAutoMuted = true;
          try { ctx.suspend().catch(function () {}); } catch (_e) {}
        }
        const origResume = ctx.resume.bind(ctx);
        ctx.resume = function () {
          if (isGlobalMuted()) {
            ctx.__brAutoMuted = true;
            return Promise.resolve();
          }
          return origResume();
        };
        return ctx;
      };
      WrappedAC.prototype = OrigAC.prototype;
      WrappedAC.__brMuteWrapped = true;
      if (window.AudioContext) window.AudioContext = WrappedAC;
      if (window.webkitAudioContext) window.webkitAudioContext = WrappedAC;
    }
    if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype && !HTMLMediaElement.prototype.__brPlayWrapped) {
      const origPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        if (isGlobalMuted()) this.muted = true;
        return origPlay.apply(this, arguments);
      };
      HTMLMediaElement.prototype.__brPlayWrapped = true;
    }
    window.addEventListener('storage', function (ev) {
      if (!ev || ev.key === MUTE_KEY) syncDomAndAudioMute();
    });
    window.addEventListener('message', function (ev) {
      if (ev && ev.data && ev.data.type === 'BACKROOM_GLOBAL_MUTE_SYNC') syncDomAndAudioMute();
    });
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', syncDomAndAudioMute);
    } else {
      syncDomAndAudioMute();
    }
    window.BackroomAudioMute = { isMuted: isGlobalMuted, sync: syncDomAndAudioMute };
  })();

  window.BackroomSearch = {
    termCount: 4610,
    rankClusters,
    searchCourses,
    searchRoles,
    searchRooms
  };
})();
