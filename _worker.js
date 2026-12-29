/**
 * backRoom Treehouse — Cloudflare Pages Advanced Mode Worker (_worker.js, v15 Build 3 of 3)
 * - Serves all 54 flat-root Treehouse, Arcade & Studio HTML/JS assets via env.ASSETS.fetch(request)
 * - GET  /api/mp?code=XXXXXX: Invisible WebSocket proxy into isolated BR-XXXXXX rooms on live
 *   multiplayer switchboard (zero external URLs or branding ever exposed to client)
 * - GET/POST /api/mp-relay: Automatic same-worker low-latency room & custom-mod packet relay fallback
 *   (guarantees 2-Player works even on *.workers.dev subrequest limits or school Wi-Fi firewalls)
 * - GET/POST /api/mod: Cross-phone async QR Mod Pack storage (KV + memory LRU) so scanning a friend's
 *   QR code loads custom character cutouts, bullets, rigs, and 1.5s mic sounds anytime
 * - POST /api/screen-book, GET /api/rack-books, GET/POST /api/review-queue: Reading Rack & Moderation
 * - GET/POST /api/chat: Flip Phone live friend & crew chat relay
 * - GET/POST /api/jukebox: Neon QR Jukebox live coaster vote queue
 */

const MEM_STORE = {
  rackBooks: [],
  reports: [],
  authorQuotas: {},
  chatRooms: {},
  jukeRooms: {},
  mods: {},
  modOrder: [],
  mpRooms: {},
  forgePasses: {},
  customTickets: [],
  uncleJoshNotes: []
};

const WORDS_PER_PAGE = 250;
const MAX_PAGES_PER_WEEK = 45;
const MAX_PAGES_SINGLE_BOOK = 30;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MP_SWITCHBOARD = "https://arcade-multiplayer.cryptobotman.workers.dev";

function getKv(env) {
  return (env && (env.BACKROOM_KV || env.STORE_KV || env.KV)) || null;
}

async function kvRead(env, key, fallback) {
  const kv = getKv(env);
  if (kv) {
    try {
      const val = await kv.get("br:" + key, "json");
      if (val !== null && val !== undefined) return val;
    } catch (_e) {}
  }
  return MEM_STORE[key] !== undefined ? MEM_STORE[key] : fallback;
}

async function kvWrite(env, key, val) {
  MEM_STORE[key] = val;
  const kv = getKv(env);
  if (kv) {
    try {
      await kv.put("br:" + key, JSON.stringify(val));
      return true;
    } catch (_e) {}
  }
  return false;
}

function cleanSixDigitCode(raw) {
  const digits = String(raw || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 10);
  return digits || "482915";
}

function saveModInMemLru(code, record) {
  MEM_STORE.mods[code] = record;
  const idx = MEM_STORE.modOrder.indexOf(code);
  if (idx !== -1) MEM_STORE.modOrder.splice(idx, 1);
  MEM_STORE.modOrder.push(code);
  while (MEM_STORE.modOrder.length > 45) {
    const oldest = MEM_STORE.modOrder.shift();
    if (oldest) delete MEM_STORE.mods[oldest];
  }
}

async function readStoredMod(env, code) {
  if (MEM_STORE.mods[code]) return MEM_STORE.mods[code];
  const kv = getKv(env);
  if (kv) {
    try {
      const val = await kv.get("br:mod:" + code, "json");
      if (val && typeof val === "object") {
        saveModInMemLru(code, val);
        return val;
      }
    } catch (_e) {}
  }
  return null;
}

async function writeStoredMod(env, code, record) {
  saveModInMemLru(code, record);
  const kv = getKv(env);
  if (kv) {
    try {
      // Expire QR mod packs after 90 days so KV never fills with abandoned test sprites
      await kv.put("br:mod:" + code, JSON.stringify(record), { expirationTtl: 90 * 24 * 3600 });
      return true;
    } catch (_e) {}
  }
  return false;
}


const CHILD_UNSAFE_RE = /\b(porn|xxx|nude|naked|sex|horny|erotic|nsfw|onlyfans|hookup|molest|rape|incest|fuck|fucking|motherfucker|shit|bitch|cunt|dick|cock|pussy|asshole|slut|whore|nigger|nigga|faggot|retard|kike|chink|spic|wetback|heil hitler|white power|kill yourself|kys|suicide|self[- ]harm|meth|cocaine|fentanyl|heroin)\b/gi;

function runChildSafePromptFilter(rawTitle, rawPrompt) {
  const t = String(rawTitle || "").trim();
  const p = String(rawPrompt || "").trim();
  const combined = t + " " + p;
  let hit = false;
  const maskFn = (str) => str.replace(CHILD_UNSAFE_RE, () => { hit = true; return "#@!★?!"; });
  const maskedTitle = maskFn(t);
  const maskedPrompt = maskFn(p);
  const piiHit = /(\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i.test(combined);
  if (hit) {
    return {
      safe: false,
      maskedTitle,
      maskedPrompt,
      reason: "Blocked unsafe language (#@!★?!). Keep your game theme kid- and teen-friendly — no build or re-roll credit was used!"
    };
  }
  if (piiHit) {
    return {
      safe: false,
      maskedTitle: maskedTitle.replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/gi, "#@!★?!"),
      maskedPrompt: maskedPrompt.replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/gi, "#@!★?!"),
      reason: "Remove personal phone numbers or emails from game prompts — no build or re-roll credit was used!"
    };
  }
  return { safe: true, maskedTitle: t, maskedPrompt: p, reason: "" };
}

function isValidForgeUnlockCode(rawCode, env) {
  const clean = String(rawCode || "").trim();
  if (!clean) return false;
  if (isCreatorPinValid(clean, env)) return true;
  const upper = clean.toUpperCase();
  const extra = (env && env.FORGE_PASS_CODES) ? String(env.FORGE_PASS_CODES).split(",").map(s => s.trim().toUpperCase()).filter(Boolean) : [];
  if (extra.includes(upper)) return true;
  if (/^BR-FORGE-[A-Z0-9]{4,12}$/.test(upper) || /^FORGE-[A-Z0-9]{4,12}$/.test(upper) || /^CS_(LIVE|TEST)_[A-Z0-9]{8,}$/i.test(clean)) return true;
  return false;
}

async function generateNanoBananaSpriteQuad(apiKey, env, gameTitle, themePrompt, baseGame) {
  const preferred = (env && env.NANO_BANANA_MODEL) ? String(env.NANO_BANANA_MODEL).trim() : "gemini-3-pro-image-preview";
  const models = [preferred, "gemini-2.5-flash-image"];
  const prompt =
    `Create a clean 2x2 arcade game sprite sheet on a pure solid flat white #FFFFFF background (no grid lines, no labels, no text, no watermarks, generous white margin around each of the 4 sprites so each quadrant is cleanly isolated). ` +
    `Theme for "${gameTitle}" (${baseGame}): ${themePrompt}. ` +
    `Top-Left quadrant: Main playable hero sprite facing forward/up, vibrant arcade pixel-art / crisp cel-shaded vector style. ` +
    `Top-Right quadrant: Main opponent / rival creature sprite. ` +
    `Bottom-Left quadrant: Custom projectile / power-up item sprite. ` +
    `Bottom-Right quadrant: Boss / bonus emblem sprite. Pure #FFFFFF white background everywhere outside the 4 icons.`;

  for (const model of models) {
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ["TEXT", "IMAGE"] }
        })
      });
      if (!resp.ok) continue;
      const data = await resp.json().catch(() => null);
      const parts = (((data && data.candidates) || [])[0]?.content?.parts) || [];
      for (const pt of parts) {
        const inl = pt.inlineData || pt.inline_data;
        if (inl && inl.data) {
          const mime = inl.mimeType || inl.mime_type || "image/png";
          return { dataUrl: `data:${mime};base64,${inl.data}`, model };
        }
      }
    } catch (_e) {}
  }
  return null;
}

// --- BEGIN LAUNCH HUB & EMAIL FORWARDER ---
const DEFAULT_LAUNCH_HUB_URL = "https://launch.cryptobotman.workers.dev";
const DEFAULT_CREATOR_EMAIL = "joshthebestdad@gmail.com";

async function sendDirectEmailFallback(env, subject, plainBody) {
  const toEmail = String((env && env.CREATOR_EMAIL) || DEFAULT_CREATOR_EMAIL).trim();
  if (!toEmail) return false;

  // 1. Cloudflare Email Routing native send_email binding (if bound on backroom)
  if (env && env.SEND_EMAIL && typeof env.SEND_EMAIL.send === "function") {
    try {
      const cfEmail = await import("cloudflare:email");
      const fromAddr = String((env && env.FROM_EMAIL) || "unclejosh@alongwithyou.app");
      const msgId = "<" + Date.now() + "." + Math.random().toString(36).slice(2, 10) + "@alongwithyou.app>";
      const rawMime = [
        `From: "Uncle Josh Inbox" <${fromAddr}>`,
        `To: <${toEmail}>`,
        `Subject: ${subject.replace(/[\r\n]+/g, " ")}`,
        `Message-ID: ${msgId}`,
        `Date: ${new Date().toUTCString()}`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "",
        plainBody
      ].join("\r\n");
      await env.SEND_EMAIL.send(new cfEmail.EmailMessage(fromAddr, toEmail, rawMime));
      return true;
    } catch (_e) {}
  }

  // 2. Resend free API key (if configured directly on backroom)
  const resendKey = env && env.RESEND_API_KEY ? String(env.RESEND_API_KEY).trim() : "";
  if (resendKey) {
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + resendKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: String((env && env.RESEND_FROM) || "Uncle Josh Inbox <onboarding@resend.dev>"),
          to: [toEmail],
          subject,
          text: plainBody
        })
      });
      if (r.ok) return true;
    } catch (_e) {}
  }

  // 3. Zero-key $0 FormSubmit AJAX relay fallback
  try {
    const fsResp = await fetch("https://formsubmit.co/ajax/" + encodeURIComponent(toEmail), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Origin": "https://backroom.alongwithyou.app",
        "Referer": "https://backroom.alongwithyou.app/"
      },
      body: JSON.stringify({
        _subject: subject,
        _template: "box",
        _captcha: "false",
        app: "backRoom (backroom.alongwithyou.app)",
        details: plainBody
      })
    });
    if (fsResp.ok) return true;
  } catch (_e) {}

  return false;
}

async function forwardNoteToLaunchAndEmail(env, item, originBase) {
  const hubBase = String((env && env.LAUNCH_HUB_URL) || DEFAULT_LAUNCH_HUB_URL).replace(/\/+$/, "");
  const cleanOrigin = String(originBase || "https://backroom.alongwithyou.app").replace(/\/+$/, "");
  const payload = {
    app: "backroom",
    id: item.id,
    kind: item.kind || "question",
    nickname: item.nickname || "Friend",
    roomContext: item.roomContext || "Free Classes & CPR",
    message: item.message || "",
    createdAt: item.createdAt || Date.now(),
    replyCallbackUrl: item.replyCallbackUrl || (cleanOrigin + "/api/uncle-josh")
  };

  let hubEmailed = false;
  let hubSaved = false;
  try {
    const hubResp = await fetch(hubBase + "/api/inbox/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (hubResp.ok) {
      hubSaved = true;
      const hubJson = await hubResp.json().catch(() => ({}));
      if (hubJson && hubJson.emailed) hubEmailed = true;
    }
  } catch (_e) {}

  if (!hubEmailed) {
    const kindTitle =
      payload.kind === "mistake" ? "Mistake Spotted" :
      payload.kind === "suggestion" ? "Room Suggestion" :
      payload.kind === "custom_ticket" ? "Custom Build Request" :
      payload.kind === "book_review" ? "Reading Rack Review" : "Question for Uncle Josh";
    const subject = `[backRoom · ${kindTitle}] From ${payload.nickname} (${payload.id})`;
    const bodyText = [
      `New ${kindTitle} from backRoom`,
      `Ticket ID: ${payload.id}`,
      `From: ${payload.nickname}`,
      `Room: ${payload.roomContext}`,
      `Time: ${new Date(payload.createdAt).toISOString()}`,
      "",
      payload.message,
      "",
      `Reply straight from your Launch App: ${hubBase}`
    ].join("\n");
    hubEmailed = await sendDirectEmailFallback(env, subject, bodyText);
  }

  return { hubSaved, hubEmailed };
}
// --- END LAUNCH HUB & EMAIL FORWARDER ---

function isCreatorPinValid(pin, env) {
  const clean = String(pin || "").trim().toLowerCase();
  const custom = env && env.CREATOR_PIN ? String(env.CREATOR_PIN).trim().toLowerCase() : "";
  if (custom && clean === custom) return true;
  return clean === "1983" || clean === "creator" || clean === "drdirt";
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, X-Creator-Pin",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
    }
  });
}

function runDeterministicBookScreen(title, chapters, wordCount, pageCount, weeklyUsedBefore) {
  const reasons = [];
  const fullText = (title + "\n" + chapters.map(c => (c.heading || "") + "\n" + (c.body || "")).join("\n\n")).trim();
  const lower = fullText.toLowerCase();

  if (wordCount < 35) {
    reasons.push(`Too short to publish (${wordCount} words). Please write at least one complete story page (35+ words) to prevent test-scrap spam.`);
  }
  if (pageCount > MAX_PAGES_SINGLE_BOOK) {
    reasons.push(`This submission is ${pageCount} pages (${wordCount} words), above the ${MAX_PAGES_SINGLE_BOOK}-page single-submission limit.`);
  }
  if (weeklyUsedBefore + pageCount > MAX_PAGES_PER_WEEK) {
    reasons.push(`Exceeds the ${MAX_PAGES_PER_WEEK}-page rolling 7-day limit (${weeklyUsedBefore} pages already used this week + ${pageCount} pages here). A few kids books or weekly chapters fit easily, while full-novel dumps are held for Josh's review.`);
  }

  if (/(.)\1{8,}/.test(lower) || /[bcdfghjklmnpqrstvwxz]{10,}/i.test(lower)) {
    reasons.push("Detected repeated character mashing or keyboard-smash spam.");
  }
  if (/(https?:\/\/|www\.|discord\.gg|t\.me\/|cash\.app|venmo\.com|free robux|click here)/i.test(lower)) {
    reasons.push("External promotional links, chat invites, or payment handles are not allowed inside Reading Rack books.");
  }

  const lines = lower.split(/[.!?\n]+/).map(s => s.trim()).filter(s => s.length > 22);
  if (lines.length >= 6) {
    const uniq = new Set(lines);
    if (uniq.size / lines.length < 0.62) {
      reasons.push("Detected heavy copy-paste repetition across paragraphs.");
    }
  }

  const safetyRules = [
    { re: /\b(porn|xxx|nude|naked|sex|horny|erotic|nsfw|onlyfans|hookup|molest|rape|incest)\b/i, msg: "Contains sexually explicit or adult content unsafe for kids." },
    { re: /\b(fuck|fucking|motherfucker|shit|bitch|cunt|dick|cock|pussy|asshole|slut|whore)\b/i, msg: "Contains strong profanity or explicit language unsafe for kids." },
    { re: /\b(kill yourself|kys|commit suicide|how to cut yourself|self[- ]harm|overdose on)\b/i, msg: "Contains self-harm or suicide-related language requiring human safety review." },
    { re: /\b(nigger|nigga|faggot|retard|kike|chink|spic|wetback|white power|heil hitler)\b/i, msg: "Contains hate speech or slurs." },
    { re: /\b(methamphetamine|cook meth|buy cocaine|fentanyl|heroin|smoke crack)\b/i, msg: "Contains hard-drug references unsafe for youth readers." }
  ];
  for (const r of safetyRules) {
    if (r.re.test(lower)) reasons.push(r.msg);
  }

  if (/(\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i.test(fullText)) {
    reasons.push("Contains a personal phone number or email address (held to protect kid and student privacy).");
  }

  return { reasons, fullText };
}

async function runGeminiSafetyScreen(apiKey, title, author, ageShelf, fullText) {
  const sample = fullText.slice(0, 14000);
  const prompt =
    "You are the child-safety and anti-spam moderator for a youth & family library rack (kids and teens). " +
    "Evaluate the following submitted book manuscript. Block it ONLY if it contains: " +
    "(1) content unsafe for kids/youth (sexual content, grooming, explicit profanity, graphic gore/cruelty, self-harm encouragement, hate speech/bullying, hard drugs), " +
    "(2) real personal contact/doxxing info (phone numbers, addresses, social DMs), or " +
    "(3) gibberish, bot spam, or commercial/scam solicitation. " +
    "Wholesome, spooky-folklore, creative adventure, poetry, or honest kids/teen stories should be approved. " +
    "Return strict JSON: {\"safe\": boolean, \"reasons\": [string], \"summary\": string}.\n\n" +
    `Title: ${title}\nAuthor: ${author}\nShelf: ${ageShelf}\nManuscript:\n${sample}`;

  const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.1 }
    })
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  const txt = (((data.candidates || [])[0] || {}).content || {}).parts?.[0]?.text || "";
  if (!txt) return null;
  return JSON.parse(txt);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return jsonResp({ ok: true });
    }

    // -------------------------------------------------------------------------
    // A. INVISIBLE LIVE MULTIPLAYER SWITCHBOARD BRIDGE (/api/mp?code=XXXXXX)
    //    Tunnels strictly into isolated BR-XXXXXX rooms on the live Durable
    //    Object switchboard — zero external names or URLs exposed to clients.
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/mp") {
      const code = cleanSixDigitCode(url.searchParams.get("code") || url.searchParams.get("room"));
      const isolatedRoom = "BR-" + code;
      const base = String((env && env.MP_SWITCHBOARD_URL) || DEFAULT_MP_SWITCHBOARD).replace(/\/+$/, "");

      if ((request.headers.get("Upgrade") || "").toLowerCase() === "websocket") {
        try {
          const upstreamUrl = `${base}/ws?room=${encodeURIComponent(isolatedRoom)}`;
          const upResp = await fetch(upstreamUrl, request);
          if (upResp && upResp.status === 101) {
            return upResp;
          }
        } catch (_e) {}
        return new Response("Relay fallback active", { status: 503 });
      }
      return jsonResp({ ok: true, room: isolatedRoom, transport: "ready" });
    }

    // -------------------------------------------------------------------------
    // B. BUILT-IN FAST ROOM RELAY FALLBACK (/api/mp-relay)
    //    Handles real-time 2-Player packets + custom mod beaming whenever
    //    WebSocket upgrade is restricted (e.g. *.workers.dev 1042 or school Wi-Fi)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/mp-relay") {
      const now = Date.now();
      // Prune idle rooms older than 10 minutes
      for (const rk of Object.keys(MEM_STORE.mpRooms)) {
        if (now - (MEM_STORE.mpRooms[rk].updatedAt || 0) > 600000) {
          delete MEM_STORE.mpRooms[rk];
        }
      }

      const rawCode = url.searchParams.get("code") || "";
      if (request.method === "GET") {
        const code = cleanSixDigitCode(rawCode);
        const roomKey = "BR-" + code;
        const pid = String(url.searchParams.get("pid") || "").slice(0, 24);
        const since = Number(url.searchParams.get("since") || 0);
        let rm = MEM_STORE.mpRooms[roomKey];
        if (!rm) {
          rm = { seq: 0, updatedAt: now, peers: {}, packets: [] };
          MEM_STORE.mpRooms[roomKey] = rm;
        }
        rm.updatedAt = now;
        if (pid) {
          rm.peers[pid] = { id: pid, seenAt: now, joinedAt: (rm.peers[pid] && rm.peers[pid].joinedAt) || now };
        }
        for (const k of Object.keys(rm.peers)) {
          if (now - rm.peers[k].seenAt > 15000) delete rm.peers[k];
        }
        const packets = rm.packets.filter(p => p.seq > since && p.from !== pid);
        return jsonResp({
          ok: true,
          room: roomKey,
          seq: rm.seq,
          peers: Object.values(rm.peers),
          packets
        });
      }

      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const code = cleanSixDigitCode(body.code || rawCode);
        const roomKey = "BR-" + code;
        const pid = String(body.pid || "").slice(0, 24);
        const since = Number(body.since || 0);
        let rm = MEM_STORE.mpRooms[roomKey];
        if (!rm) {
          rm = { seq: 0, updatedAt: now, peers: {}, packets: [] };
          MEM_STORE.mpRooms[roomKey] = rm;
        }
        rm.updatedAt = now;
        if (pid) {
          rm.peers[pid] = { id: pid, seenAt: now, joinedAt: (rm.peers[pid] && rm.peers[pid].joinedAt) || now };
        }
        const incoming = Array.isArray(body.packets) ? body.packets : (body.payload ? [body.payload] : []);
        for (const pkt of incoming.slice(0, 24)) {
          rm.seq += 1;
          rm.packets.push({ seq: rm.seq, from: pid, ts: now, payload: pkt });
        }
        if (rm.packets.length > 180) {
          rm.packets.splice(0, rm.packets.length - 180);
        }
        for (const k of Object.keys(rm.peers)) {
          if (now - rm.peers[k].seenAt > 15000) delete rm.peers[k];
        }
        const packets = rm.packets.filter(p => p.seq > since && p.from !== pid);
        return jsonResp({
          ok: true,
          room: roomKey,
          seq: rm.seq,
          peers: Object.values(rm.peers),
          packets
        });
      }
    }

    // -------------------------------------------------------------------------
    // C. CROSS-PHONE ASYNC QR MOD PACK STORE (/api/mod)
    //    Stores & serves custom character cutouts, taco bullets, rigs & mic SFX
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/mod") {
      if (request.method === "GET") {
        const rawMod = url.searchParams.get("mod") || "";
        const rawCode = url.searchParams.get("code") || (rawMod.includes(":") ? rawMod.split(":")[1] : rawMod);
        const code = cleanSixDigitCode(rawCode);
        const rec = await readStoredMod(env, code);
        if (!rec) {
          return jsonResp({ ok: false, notFound: true, code });
        }
        return jsonResp({ ok: true, code, gameId: rec.gameId, payload: rec.payload, savedAt: rec.savedAt });
      }

      if (request.method === "POST") {
        const rawText = await request.text().catch(() => "");
        if (!rawText || rawText.length > 1450000) {
          return jsonResp({ ok: false, error: "Mod pack empty or exceeds 1.4 MB cloud cap" }, 400);
        }
        let body = {};
        try { body = JSON.parse(rawText); } catch (_e) {
          return jsonResp({ ok: false, error: "Invalid JSON" }, 400);
        }
        const code = cleanSixDigitCode(body.code || (body.payload && body.payload.twoPlayerCode));
        const gameId = String(body.gameId || (body.payload && body.payload.gameId) || "orbie_invaders").slice(0, 36);
        if (!body.payload || typeof body.payload !== "object") {
          return jsonResp({ ok: false, error: "Missing mod payload" }, 400);
        }
        const record = {
          code,
          gameId,
          savedAt: Date.now(),
          payload: body.payload
        };
        const persistedKv = await writeStoredMod(env, code, record);
        return jsonResp({ ok: true, code, gameId, persistedKv, savedAt: record.savedAt });
      }
    }


    // -------------------------------------------------------------------------
    // D. TIER 2 AI FORGE — PAYMENT/PASS UNLOCK & 1-BUILD + 2-REROLL NANO BANANA 3
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/ai-forge-unlock" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const code = String(body.passCode || "").trim();
      const checkoutUrl = (env && env.FORGE_PAYMENT_LINK) ? String(env.FORGE_PAYMENT_LINK) : "";
      if (!isValidForgeUnlockCode(code, env)) {
        return jsonResp({
          ok: false,
          checkoutUrl,
          error: "Invalid Forge Pass code. Enter a valid Forge Pass (e.g. FORGE-XXXXXX) or Creator PIN."
        }, 403);
      }
      const passes = await kvRead(env, "forgePasses", {});
      const passId = "fp_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
      passes[passId] = {
        passId,
        createdAt: Date.now(),
        totalAllowed: 3, // Strictly 1 Initial Build + 2 Re-Rolls Max
        usedCount: 0
      };
      const keys = Object.keys(passes);
      if (keys.length > 400) {
        keys.slice(0, keys.length - 400).forEach(k => delete passes[k]);
      }
      await kvWrite(env, "forgePasses", passes);
      return jsonResp({
        ok: true,
        passId,
        checkoutUrl,
        passStatus: { usedCount: 0, totalAllowed: 3, buildsLeft: 1, rerollsLeft: 2, locked: false }
      });
    }

    if (url.pathname === "/api/ai-forge" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const title = String(body.title || "Custom Arcade Remix").trim().slice(0, 44);
      const themePrompt = String(body.themePrompt || "").trim().slice(0, 320);
      const baseGame = String(body.baseGame || "orbie_invaders").trim().slice(0, 36);
      const passId = String(body.passId || "").trim();

      // 1. Child-Safe #@!★?! Check FIRST (never deducts credit if blocked!)
      const safety = runChildSafePromptFilter(title, themePrompt);
      if (!safety.safe) {
        return jsonResp({
          ok: false,
          blocked: true,
          maskedTitle: safety.maskedTitle,
          maskedPrompt: safety.maskedPrompt,
          error: safety.reason
        }, 400);
      }
      if (themePrompt.length < 4) {
        return jsonResp({ ok: false, error: "Describe your hero, opponents, and world theme first (no credit used)." }, 400);
      }

      // 2. Enforce Payment Pass + Strict 1 Build + 2 Re-Rolls Max Quota
      const passes = await kvRead(env, "forgePasses", {});
      const pass = passId ? passes[passId] : null;
      if (!pass) {
        return jsonResp({
          ok: false,
          needPass: true,
          checkoutUrl: (env && env.FORGE_PAYMENT_LINK) ? String(env.FORGE_PAYMENT_LINK) : "",
          error: "Unlock a Forge Pass first to run Gemini Nano Banana 3 restyling (1 Build + 2 Re-Rolls)."
        }, 402);
      }
      if ((pass.usedCount || 0) >= (pass.totalAllowed || 3)) {
        return jsonResp({
          ok: false,
          quotaLocked: true,
          passStatus: { usedCount: pass.usedCount, totalAllowed: 3, buildsLeft: 0, rerollsLeft: 0, locked: true },
          error: "This Forge Pass has used its 1 Build + 2 Re-Rolls max. Unlock a fresh pass for a new AI build!"
        }, 429);
      }

      // 3. Generate Sprite Quad via Gemini Nano Banana 3 (if GEMINI_API_KEY configured)
      let quad = null;
      const geminiKey = env && (env.GEMINI_API_KEY || env.GOOGLE_API_KEY);
      if (geminiKey) {
        quad = await generateNanoBananaSpriteQuad(geminiKey, env, title, themePrompt, baseGame);
      }

      // 4. Record credit consumption (1 Build, then Re-Roll 1, then Re-Roll 2 -> Lock)
      pass.usedCount = (pass.usedCount || 0) + 1;
      pass.lastForgedAt = Date.now();
      passes[passId] = pass;
      await kvWrite(env, "forgePasses", passes);

      const used = pass.usedCount;
      const rerollsLeft = Math.max(0, 3 - used);
      return jsonResp({
        ok: true,
        mode: quad ? "nano-banana-3" : "theme-vector-synth",
        model: quad ? quad.model : "built-in-theme-synth",
        spriteSheetDataUrl: quad ? quad.dataUrl : "",
        passStatus: {
          usedCount: used,
          totalAllowed: 3,
          buildsLeft: 0,
          rerollsLeft,
          locked: used >= 3
        }
      });
    }

    // -------------------------------------------------------------------------
    // E. TIER 3 HANDMADE BY JOSHUA — "WE TALK FIRST" TICKETS & CREATOR INBOX
    //    Supports $0 upfront tickets, up to 3 "My Eyes Only" reference photos,
    //    1-tap permanent photo wipe (by user token OR Creator PIN), and Right to Refuse.
    // -------------------------------------------------------------------------
    // -------------------------------------------------------------------------
    // UNCLE JOSH Q&A, MISTAKE SPOTTER & BUILD-TOGETHER SUGGESTIONS (/api/uncle-josh)
    // - Legally protected: requires explicit non-professional-advice & feedback-release consent,
    //   scrubs accidental PII (emails, phone numbers, SSNs) for youth/COPPA safety,
    //   and delivers private replies via anonymous random ticketId + readToken (zero email/phone stored).
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/uncle-josh") {
      const pin = request.headers.get("X-Creator-Pin") || url.searchParams.get("pin") || "";

      function scrubAccidentalPii(str) {
        return String(str || "")
          .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email-removed-for-privacy]")
          .replace(/\b\d{3}[-.\s]?\d{2}[-.\s]?\d{4}\b/g, "[id-removed]")
          .replace(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, "[phone-removed-for-privacy]");
      }

      if (request.method === "GET") {
        const notes = await kvRead(env, "uncleJoshNotes", []);
        const list = Array.isArray(notes) ? notes : [];
        if (pin && isCreatorPinValid(pin, env)) {
          return jsonResp({ ok: true, mode: "creator", notes: list });
        }
        // Anonymous user polling their own ticket(s) by ticketId:readToken pairs
        const pairsRaw = String(url.searchParams.get("tickets") || "").trim();
        if (!pairsRaw) return jsonResp({ ok: true, notes: [] });
        const allowed = {};
        pairsRaw.split(",").slice(0, 25).forEach(part => {
          const [tid, tok] = part.split(":");
          if (tid && tok) allowed[tid.trim()] = tok.trim();
        });
        const mine = list
          .filter(n => n && n.id && allowed[n.id] && allowed[n.id] === n.readToken)
          .map(n => ({
            id: n.id,
            kind: n.kind,
            nickname: n.nickname,
            message: n.message,
            createdAt: n.createdAt,
            reply: n.reply || "",
            repliedAt: n.repliedAt || null
          }));
        return jsonResp({ ok: true, notes: mine });
      }

      if (request.method === "POST") {
        let body = {};
        try { body = await request.json(); } catch (_e) {
          return jsonResp({ ok: false, error: "Invalid JSON" }, 400);
        }
        const action = String(body.action || "submit");
        let notes = await kvRead(env, "uncleJoshNotes", []);
        if (!Array.isArray(notes)) notes = [];

        if (action === "submit") {
          if (body.acceptedTerms !== true) {
            return jsonResp({ ok: false, error: "Please check the educational & safety box before sending." }, 400);
          }
          const rawMsg = String(body.message || "").trim().slice(0, 1500);
          if (rawMsg.length < 4) {
            return jsonResp({ ok: false, error: "Write a quick question, mistake, or idea first!" }, 400);
          }
          const kindRaw = String(body.kind || "question");
          const kind = (kindRaw === "mistake" || kindRaw === "suggestion") ? kindRaw : "question";
          const cleanNick = scrubAccidentalPii(String(body.nickname || "Friend").trim()).slice(0, 28) || "Friend";
          const cleanMsg = scrubAccidentalPii(rawMsg);
          const now = Date.now();
          const id = "UJ-" + Math.floor(100000 + Math.random() * 900000);
          const readToken = "rt_" + now.toString(36) + Math.random().toString(36).slice(2, 10);

          const entry = {
            id,
            readToken,
            kind,
            nickname: cleanNick,
            roomContext: String(body.roomContext || "Free Classes & CPR").slice(0, 48),
            message: cleanMsg,
            acceptedTerms: true,
            termsVersion: "2026-12-parental-educational-non-custodial-feedback-release-v2",
            createdAt: now,
            reply: "",
            repliedAt: null
          };
          notes = [entry, ...notes].slice(0, 250);
          await kvWrite(env, "uncleJoshNotes", notes);

          const fwdStatus = await forwardNoteToLaunchAndEmail(env, {
            id: entry.id,
            kind: entry.kind,
            nickname: entry.nickname,
            roomContext: entry.roomContext,
            message: entry.message,
            createdAt: entry.createdAt,
            replyCallbackUrl: url.origin + "/api/uncle-josh"
          }, url.origin);

          if (env && env.CREATOR_WEBHOOK_URL) {
            try {
              await fetch(env.CREATOR_WEBHOOK_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  event: "backroom_uncle_josh_note",
                  id: entry.id,
                  kind: entry.kind,
                  nickname: entry.nickname,
                  message: entry.message
                })
              });
            } catch (_e) {}
          }
          return jsonResp({
            forwardedToLaunch: fwdStatus.hubSaved,
            forwardedToEmail: fwdStatus.hubEmailed,
            ok: true,
            note: {
              id: entry.id,
              readToken: entry.readToken,
              kind: entry.kind,
              nickname: entry.nickname,
              message: entry.message,
              createdAt: entry.createdAt,
              reply: ""
            }
          });
        }

        if (action === "delete_own") {
          const tid = String(body.id || "");
          const tok = String(body.readToken || "");
          notes = notes.filter(n => !(n && n.id === tid && tok && n.readToken === tok));
          await kvWrite(env, "uncleJoshNotes", notes);
          return jsonResp({ ok: true });
        }

        if (!isCreatorPinValid(pin, env)) {
          return jsonResp({ ok: false, error: "Invalid Creator PIN" }, 403);
        }

        if (action === "reply") {
          const tid = String(body.id || "");
          const replyText = String(body.reply || "").trim().slice(0, 2000);
          notes = notes.map(n => (n && n.id === tid) ? Object.assign({}, n, { reply: replyText, repliedAt: Date.now() }) : n);
          await kvWrite(env, "uncleJoshNotes", notes);
          return jsonResp({ ok: true });
        }

        if (action === "creator_delete") {
          const tid = String(body.id || "");
          notes = notes.filter(n => !(n && n.id === tid));
          await kvWrite(env, "uncleJoshNotes", notes);
          return jsonResp({ ok: true });
        }
      }
    }

    if (url.pathname === "/api/custom-tickets") {
      const pin = request.headers.get("X-Creator-Pin") || url.searchParams.get("pin") || "";

      if (request.method === "GET") {
        if (!isCreatorPinValid(pin, env)) {
          return jsonResp({ ok: false, error: "Invalid Creator PIN" }, 403);
        }
        const tickets = await kvRead(env, "customTickets", []);
        return jsonResp({ ok: true, tickets: Array.isArray(tickets) ? tickets : [] });
      }

      if (request.method === "POST") {
        const rawText = await request.text().catch(() => "");
        if (!rawText || rawText.length > 2200000) {
          return jsonResp({ ok: false, error: "Request payload empty or photos exceed 2 MB limit" }, 400);
        }
        let body = {};
        try { body = JSON.parse(rawText); } catch (_e) {
          return jsonResp({ ok: false, error: "Invalid JSON" }, 400);
        }
        const action = String(body.action || "create");
        let tickets = await kvRead(env, "customTickets", []);
        if (!Array.isArray(tickets)) tickets = [];

        if (action === "create") {
          const notes = String(body.requestedChanges || "").trim().slice(0, 2000);
          if (notes.length < 4) {
            return jsonResp({ ok: false, error: "Tell Joshua what custom change(s) you want built!" }, 400);
          }
          const rawPhotos = Array.isArray(body.referencePhotos) ? body.referencePhotos.slice(0, 3) : [];
          const cleanPhotos = rawPhotos
            .filter(p => typeof p === "string" && p.startsWith("data:image/") && p.length < 750000);

          const now = Date.now();
          const ticketId = String(body.ticketId || ("BR-CUSTOM-" + Math.floor(100000 + Math.random() * 900000))).slice(0, 28);
          const wipeToken = String(body.wipeToken || ("wp_" + now.toString(36) + Math.random().toString(36).slice(2, 9))).slice(0, 36);
          const pkgMode = Number(body.packageMode) === 4 ? 4 : 1;
          const days = Math.max(1, Math.min(7, Number(body.turnaroundDays) || 7));
          const est = pkgMode === 4 ? "$49.99" : ("$" + (29.99 - ((days - 1) / 6) * 10.0).toFixed(2));

          const ticket = {
            ticketId,
            wipeToken,
            createdAt: now,
            status: "we_talk_first", // we_talk_first | talking | completed | refused
            upfrontChargedToday: "$0.00 (We Talk First)",
            privacyGuarantee: "My Eyes Only + 1-Tap Permanent Photo Wipe + Right to Refuse",
            requesterName: String(body.requesterName || "Treehouse Creator").trim().slice(0, 48),
            contactInfo: String(body.contactInfo || "").trim().slice(0, 96),
            packageMode: pkgMode,
            turnaroundDays: pkgMode === 4 ? null : days,
            priceEstimate: est,
            packageScope: pkgMode === 4 ? "Up to 4 Custom Changes ($49.99 Full Remix)" : `1 Custom Change • ${days} Day${days > 1 ? "s" : ""} (${est})`,
            targetGame: String(body.targetGame || "orbie_invaders").slice(0, 36),
            targetGameTitle: String(body.targetGameTitle || body.targetGame || "Arcade Game").slice(0, 56),
            requestedChanges: notes,
            photoCountOriginal: cleanPhotos.length,
            photosWiped: false,
            photosWipedAt: null,
            referencePhotos: cleanPhotos
          };

          tickets = [ticket, ...tickets.filter(t => t.ticketId !== ticketId)].slice(0, 180);
          await kvWrite(env, "customTickets", tickets);

          await forwardNoteToLaunchAndEmail(env, {
            id: ticket.ticketId,
            kind: "custom_ticket",
            nickname: ticket.requesterName,
            roomContext: ticket.targetGameTitle + " (" + ticket.packageScope + ")",
            message: ticket.requestedChanges + (ticket.contactInfo ? ("\nContact: " + ticket.contactInfo) : "") + (cleanPhotos.length ? ("\n[" + cleanPhotos.length + " My-Eyes-Only photo(s) stored in backRoom]") : ""),
            createdAt: ticket.createdAt,
            replyCallbackUrl: ""
          }, url.origin);

          // Optional Creator Webhook alert — NEVER forwards photos externally ("My Eyes Only"!)
          if (env && env.CREATOR_WEBHOOK_URL) {
            try {
              await fetch(env.CREATOR_WEBHOOK_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  event: "backroom_handmade_by_joshua_ticket",
                  ticketId: ticket.ticketId,
                  requesterName: ticket.requesterName,
                  contactInfo: ticket.contactInfo,
                  packageScope: ticket.packageScope,
                  targetGameTitle: ticket.targetGameTitle,
                  requestedChanges: ticket.requestedChanges,
                  attachedPhotosMyEyesOnly: cleanPhotos.length
                })
              });
            } catch (_e) {}
          }

          return jsonResp({
            ok: true,
            ticketId: ticket.ticketId,
            wipeToken: ticket.wipeToken,
            packageScope: ticket.packageScope,
            photoCount: cleanPhotos.length
          });
        }

        if (action === "wipe_photos") {
          const isCreator = isCreatorPinValid(pin, env);
          const reqIds = Array.isArray(body.ticketIds) ? body.ticketIds : (body.ticketId ? [body.ticketId] : []);
          const tokens = (body.wipeTokens && typeof body.wipeTokens === "object") ? body.wipeTokens : {};
          const singleToken = String(body.wipeToken || "");
          let wipedTickets = 0;

          tickets = tickets.map(t => {
            const idMatch = reqIds.includes(t.ticketId) || (isCreator && body.wipeAll === true);
            if (!idMatch) return t;
            const tokMatch = isCreator || (singleToken && t.wipeToken === singleToken) || (tokens[t.ticketId] && tokens[t.ticketId] === t.wipeToken);
            if (!tokMatch) return t;
            wipedTickets++;
            return Object.assign({}, t, {
              referencePhotos: [],
              photosWiped: true,
              photosWipedAt: Date.now()
            });
          });
          await kvWrite(env, "customTickets", tickets);
          return jsonResp({ ok: true, wipedTickets });
        }

        // Creator-only inbox actions: set_status (talking | completed | refused) or delete
        if (!isCreatorPinValid(pin, env)) {
          return jsonResp({ ok: false, error: "Invalid Creator PIN" }, 403);
        }
        const tid = String(body.ticketId || "");
        if (action === "delete") {
          tickets = tickets.filter(t => t.ticketId !== tid);
          await kvWrite(env, "customTickets", tickets);
          return jsonResp({ ok: true });
        }
        if (action === "set_status") {
          const nextStatus = String(body.status || "talking");
          tickets = tickets.map(t => {
            if (t.ticketId !== tid) return t;
            const autoWipe = (nextStatus === "refused");
            return Object.assign({}, t, {
              status: nextStatus,
              updatedAt: Date.now(),
              referencePhotos: autoWipe ? [] : t.referencePhotos,
              photosWiped: autoWipe ? true : t.photosWiped,
              photosWipedAt: autoWipe ? Date.now() : t.photosWipedAt
            });
          });
          await kvWrite(env, "customTickets", tickets);
          return jsonResp({ ok: true });
        }
      }
    }

    // 1. GET /api/rack-books — Approved community books on the Reading Rack
    if (url.pathname === "/api/rack-books" && request.method === "GET") {
      const books = await kvRead(env, "rackBooks", []);
      return jsonResp({ ok: true, books: Array.isArray(books) ? books : [] });
    }

    // 2. POST /api/screen-book — AI + Deterministic Kid-Safety, Anti-Spam & Weekly 45-Page Cap
    if (url.pathname === "/api/screen-book" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const title = String(body.title || "Untitled Book").trim().slice(0, 80);
      const author = String(body.author || "Reader").trim().slice(0, 40);
      const ageShelf = String(body.ageShelf || "Kids & All-Ages").trim().slice(0, 32);
      const chapters = Array.isArray(body.chapters) ? body.chapters.slice(0, 40) : [];
      const ip = request.headers.get("CF-Connecting-IP") || "local";
      const authorKey = String(body.deviceId || ip).slice(0, 64);

      let totalWords = 0;
      chapters.forEach(c => {
        totalWords += String((c && c.body) || "").trim().split(/\s+/).filter(Boolean).length;
      });
      const pageCount = Math.max(chapters.length || 1, Math.ceil(totalWords / WORDS_PER_PAGE));

      const quotas = await kvRead(env, "authorQuotas", {});
      const now = Date.now();
      const history = (Array.isArray(quotas[authorKey]) ? quotas[authorKey] : []).filter(e => (now - (e.at || 0)) < WEEK_MS);
      const serverWeeklyUsed = history.reduce((sum, e) => sum + (Number(e.pages) || 0), 0);
      const weeklyUsed = Math.max(serverWeeklyUsed, Number(body.weeklyPagesUsedClient) || 0);

      const det = runDeterministicBookScreen(title, chapters, totalWords, pageCount, weeklyUsed);
      const reasons = [...det.reasons];
      let aiSummary = "Screened by backRoom child-safety & anti-spam engine.";

      const geminiKey = env && (env.GEMINI_API_KEY || env.GOOGLE_API_KEY);
      if (geminiKey && reasons.length === 0) {
        try {
          const aiRes = await runGeminiSafetyScreen(geminiKey, title, author, ageShelf, det.fullText);
          if (aiRes && aiRes.safe === false) {
            if (Array.isArray(aiRes.reasons) && aiRes.reasons.length) {
              aiRes.reasons.forEach(r => reasons.push(String(r)));
            } else {
              reasons.push("Flagged by AI kid-safety & anti-spam review.");
            }
            aiSummary = String(aiRes.summary || "Flagged by Gemini AI safety moderator.");
          }
        } catch (_e) {}
      }

      if (reasons.length === 0) {
        history.push({ at: now, pages: pageCount, title });
        quotas[authorKey] = history;
        await kvWrite(env, "authorQuotas", quotas);

        const pubBook = {
          id: "pub_" + String(body.bookId || now.toString(36)),
          sourceBookId: String(body.bookId || ""),
          title,
          author,
          badge: ageShelf,
          pageCount,
          wordCount: totalWords,
          publishedAt: now,
          chapters
        };
        const books = await kvRead(env, "rackBooks", []);
        const updatedBooks = [pubBook, ...(Array.isArray(books) ? books : []).filter(b => b.id !== pubBook.id)].slice(0, 150);
        await kvWrite(env, "rackBooks", updatedBooks);

        return jsonResp({
          ok: true,
          approved: true,
          status: "approved",
          pageCount,
          weeklyPagesUsed: serverWeeklyUsed + pageCount
        });
      }

      const reportId = "rep_" + now.toString(36) + "_" + Math.random().toString(36).slice(2, 6);
      const report = {
        id: reportId,
        createdAt: now,
        title,
        author,
        ageShelf,
        pageCount,
        wordCount: totalWords,
        reasons,
        aiSummary,
        chapters
      };

      const reports = await kvRead(env, "reports", []);
      const updatedReports = [report, ...(Array.isArray(reports) ? reports : [])].slice(0, 200);
      await kvWrite(env, "reports", updatedReports);

      if (env && env.CREATOR_WEBHOOK_URL) {
        try {
          await fetch(env.CREATOR_WEBHOOK_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              event: "backroom_book_held_for_review",
              reportId,
              title,
              author,
              pageCount,
              wordCount: totalWords,
              reasons,
              aiSummary
            })
          });
        } catch (_e) {}
      }

      return jsonResp({
        ok: true,
        approved: false,
        status: "held_for_review",
        reportId,
        reasons,
        aiSummary
      });
    }

    // 3. GET / POST /api/review-queue — Josh's Creator Moderation Inbox
    if (url.pathname === "/api/review-queue") {
      const pin = request.headers.get("X-Creator-Pin") || url.searchParams.get("pin") || "";
      if (!isCreatorPinValid(pin, env)) {
        return jsonResp({ ok: false, error: "Invalid Creator PIN" }, 403);
      }
      if (request.method === "GET") {
        const reports = await kvRead(env, "reports", []);
        return jsonResp({ ok: true, reports: Array.isArray(reports) ? reports : [] });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const reportId = String(body.reportId || "");
        const action = String(body.action || "");
        const reports = await kvRead(env, "reports", []);
        const target = (Array.isArray(reports) ? reports : []).find(r => r.id === reportId);
        const remaining = (Array.isArray(reports) ? reports : []).filter(r => r.id !== reportId);
        await kvWrite(env, "reports", remaining);

        if (action === "approve" && target) {
          const books = await kvRead(env, "rackBooks", []);
          const pubBook = {
            id: "pub_" + target.id,
            title: target.title,
            author: target.author,
            badge: target.ageShelf || "Creator Approved",
            pageCount: target.pageCount || 1,
            wordCount: target.wordCount || 0,
            publishedAt: Date.now(),
            chapters: target.chapters || []
          };
          await kvWrite(env, "rackBooks", [pubBook, ...(Array.isArray(books) ? books : [])].slice(0, 150));
        }
        return jsonResp({ ok: true });
      }
    }

    // 4. GET / POST /api/chat — Flip Phone Multi-Phone Live Friend & Crew Chat Relay
    if (url.pathname === "/api/chat") {
      const rooms = await kvRead(env, "chatRooms", {});
      if (request.method === "GET") {
        const room = String(url.searchParams.get("room") || "ROOM:TREE-101").toUpperCase().slice(0, 64);
        return jsonResp({ ok: true, room, messages: Array.isArray(rooms[room]) ? rooms[room] : [] });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const room = String(body.room || "ROOM:TREE-101").toUpperCase().slice(0, 64);
        const m = body.message || {};
        const txt = String(m.txt || "").trim().slice(0, 500);
        if (!txt) return jsonResp({ ok: false, error: "Empty message" }, 400);
        const entry = {
          id: String(m.id || ("m_" + Date.now().toString(36))),
          sender: String(m.sender || "Friend").slice(0, 24),
          handle: String(m.handle || "BR-0000").slice(0, 20),
          txt,
          ts: Date.now()
        };
        const list = Array.isArray(rooms[room]) ? rooms[room] : [];
        if (!list.some(x => x.id === entry.id)) {
          list.push(entry);
          if (list.length > 80) list.splice(0, list.length - 80);
          rooms[room] = list;
          await kvWrite(env, "chatRooms", rooms);
        }
        return jsonResp({ ok: true, room, messages: rooms[room] });
      }
    }

    // 5. GET / POST /api/jukebox — Multi-Phone QR Coaster Vote Queue Sync
    if (url.pathname === "/api/jukebox") {
      const juke = await kvRead(env, "jukeRooms", {});
      if (request.method === "GET") {
        const room = String(url.searchParams.get("room") || "TREE-808").toUpperCase().slice(0, 24);
        const data = juke[room] || null;
        return jsonResp({ ok: true, room, now: data ? data.now : null, queue: data ? data.queue : [] });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const room = String(body.room || "TREE-808").toUpperCase().slice(0, 24);
        juke[room] = {
          now: body.now || { title: "Treehouse Mix", by: "Host" },
          queue: Array.isArray(body.queue) ? body.queue.slice(0, 60) : []
        };
        await kvWrite(env, "jukeRooms", juke);
        return jsonResp({ ok: true });
      }
    }

    // Static Asset Passthrough for Cloudflare Pages
    if (env && env.ASSETS) {
      const res = await env.ASSETS.fetch(request);
      if (url.pathname === "/" || url.pathname.endsWith(".html") || url.pathname.endsWith(".js")) {
        const headers = new Headers(res.headers);
        headers.set("Cache-Control", "public, max-age=0, must-revalidate");
        headers.set("Permissions-Policy", "camera=(self), microphone=(self), gyroscope=(self), accelerometer=(self), autoplay=(self), fullscreen=(self), clipboard-write=(self)");
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      }
      return res;
    }

    return new Response("backRoom Worker Active", { status: 200 });
  }
};
