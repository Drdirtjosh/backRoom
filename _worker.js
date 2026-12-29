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
  uncleJoshNotes: [],
  writerQuotas: {}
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


// =============================================================================
// BOOKMAKER-GRADE NOVEL WRITER & STORY BIBLE ENGINE (/api/novel-writer)
// =============================================================================
const WRITER_DAILY_TURN_CAP = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
let _brCachedGateway = "";
let _brCachedWriterModel = "";
const _brUnavailableModels = new Set();

function getBackroomGeminiKey(env) {
  if (!env || typeof env !== "object") return "";
  const direct = env.GEMINI_API_KEY || env.GOOGLE_AI_API_KEY || env.GOOGLE_API_KEY || env.GEMINI_KEY || env.API_KEY;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  for (const k of Object.keys(env)) {
    const norm = String(k || "").trim().toUpperCase();
    const val = env[k];
    if (typeof val !== "string" || !val.trim()) continue;
    const cleanVal = val.trim();
    if (norm === "GEMINI_API_KEY" || norm === "GOOGLE_AI_API_KEY" || norm === "GOOGLE_API_KEY" || norm === "GEMINI_KEY") {
      return cleanVal;
    }
    if (/^AIza[0-9A-Za-z_-]{28,}$/.test(cleanVal) || /^AQ\.[0-9A-Za-z_-]{20,}$/.test(cleanVal)) {
      return cleanVal;
    }
  }
  return "";
}

function escapeRawNewlinesInJsonStrings(str) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (esc) {
      out += ch;
      esc = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      out += ch;
      continue;
    }
    if (inStr && ch === "\n") {
      out += "\\n";
      continue;
    }
    if (inStr && ch === "\r") {
      continue;
    }
    if (inStr && ch === "\t") {
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

function parseLooseWriterJson(rawTxt) {
  if (!rawTxt || typeof rawTxt !== "string") return null;
  const cleaned = rawTxt.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const candidates = [cleaned];
  const fb = cleaned.indexOf("{");
  const lb = cleaned.lastIndexOf("}");
  if (fb !== -1 && lb > fb) candidates.push(cleaned.slice(fb, lb + 1));
  for (const cand of candidates) {
    try {
      return JSON.parse(cand);
    } catch (_e1) {
      try {
        return JSON.parse(escapeRawNewlinesInJsonStrings(cand));
      } catch (_e2) {}
    }
  }
  return null;
}

function buildWriterGenerateUrl(gateway, modelId, apiKey) {
  if (gateway === "vertex") {
    return `https://aiplatform.googleapis.com/v1beta1/publishers/google/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  }
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(apiKey)}`;
}

function getWriterGateways(apiKey) {
  if (_brCachedGateway === "vertex") return ["vertex", "aistudio"];
  if (_brCachedGateway === "aistudio") return ["aistudio", "vertex"];
  if (String(apiKey || "").startsWith("AQ.")) return ["vertex", "aistudio"];
  return ["aistudio", "vertex"];
}

async function fetchWithWriterTimeout(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, Object.assign({}, init, { signal: ctrl.signal }));
    clearTimeout(tid);
    return r;
  } catch (_e) {
    clearTimeout(tid);
    return null;
  }
}


const KIDSDESK_BRIDGE_ENDPOINTS = [
  "https://kidsdesk.alongwithyou.app/api/family-gemini-bridge",
  "https://thekidsdesk.cryptobotman.workers.dev/api/family-gemini-bridge"
];

async function callKidsDeskFamilyGeminiBridge(env, payload) {
  const customUrl = (env && env.KIDSDESK_GEMINI_BRIDGE_URL) ? String(env.KIDSDESK_GEMINI_BRIDGE_URL).trim() : "";
  const sharedSecret = (env && env.DRDIRT_FAMILY_SECRET) ? String(env.DRDIRT_FAMILY_SECRET).trim() : "drdirt-family-v1";
  const hdrs = {
    "Content-Type": "application/json",
    "X-DrDirt-Family-App": "backroom",
    "X-DrDirt-Family-Key": sharedSecret,
    "Origin": "https://backroom.alongwithyou.app"
  };

  // 1. If Cloudflare Service Binding KIDSDESK_SERVICE is attached, call zero-latency in-memory
  if (env && env.KIDSDESK_SERVICE && typeof env.KIDSDESK_SERVICE.fetch === "function") {
    try {
      const sbRes = await env.KIDSDESK_SERVICE.fetch("https://kidsdesk.alongwithyou.app/api/family-gemini-bridge", {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify(payload)
      });
      if (sbRes && sbRes.ok) {
        const j = await sbRes.json().catch(() => null);
        if (j && (j.ok || j._safetyBlocked)) return j;
      }
    } catch (_sbErr) {}
  }

  // 2. Otherwise call live kidsDesk Worker over HTTPS so backRoom reuses kidsDesk's GEMINI_API_KEY directly
  const urls = customUrl ? [customUrl, ...KIDSDESK_BRIDGE_ENDPOINTS] : KIDSDESK_BRIDGE_ENDPOINTS;
  for (const u of urls) {
    const resp = await fetchWithWriterTimeout(u, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify(payload)
    }, 26000);
    if (!resp) continue;
    if (resp.status === 404) continue; // bridge route not uploaded to kidsDesk yet
    const data = await resp.json().catch(() => null);
    if (data && (data.ok || data._safetyBlocked)) return data;
  }
  return null;
}

async function callBackroomWriterJson(env, systemInstruction, userPrompt, temperature = 0.65) {
  const apiKey = getBackroomGeminiKey(env);
  const customModel = (env && env.NOVEL_WRITER_MODEL) ? String(env.NOVEL_WRITER_MODEL).trim() : "";
  const baseRoster = [customModel, "gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-flash-lite"].filter(Boolean);
  const ordered = (_brCachedWriterModel && !_brUnavailableModels.has(_brCachedWriterModel))
    ? [_brCachedWriterModel, ...baseRoster.filter(m => m !== _brCachedWriterModel)]
    : baseRoster;
  const models = ordered.filter(m => !_brUnavailableModels.has(m));
  if (!models.length) {
    _brUnavailableModels.clear();
    models.push(...baseRoster);
  }

  let lastErr = "";
  if (apiKey) {
    const gateways = getWriterGateways(apiKey);
    const deadGateways = new Set();

    for (const modelId of models) {
      const is3Plus = modelId.startsWith("gemini-3");
      const is25Flash = modelId === "gemini-2.5-flash";
      const is25Lite = modelId.startsWith("gemini-2.5-flash-lite");
      const omitTemp = modelId.startsWith("gemini-3.6") || modelId.startsWith("gemini-3.7") || modelId.startsWith("gemini-3.8") || modelId.startsWith("gemini-4");

      const genCfg = {
        maxOutputTokens: 6144,
        responseMimeType: "application/json"
      };
      if (!omitTemp && typeof temperature === "number") genCfg.temperature = temperature;
      if (is3Plus) genCfg.thinkingConfig = { thinkingLevel: "LOW" };
      else if (is25Flash) genCfg.thinkingConfig = { thinkingBudget: 256 };
      else if (is25Lite) genCfg.thinkingConfig = { thinkingBudget: 0 };

      for (const gw of gateways) {
        if (deadGateways.has(gw)) continue;
        const isVertex = gw === "vertex";
        const sysObj = isVertex
          ? { role: "system", parts: [{ text: systemInstruction }] }
          : { parts: [{ text: systemInstruction }] };
        const endpoint = buildWriterGenerateUrl(gw, modelId, apiKey);

        let resp = await fetchWithWriterTimeout(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: sysObj,
            contents: [{ role: "user", parts: [{ text: userPrompt }] }],
            generationConfig: genCfg
          })
        }, 25000);

        if (resp && resp.status === 400 && genCfg.thinkingConfig) {
          const bareCfg = omitTemp
            ? { maxOutputTokens: 6144, responseMimeType: "application/json" }
            : { temperature, maxOutputTokens: 6144, responseMimeType: "application/json" };
          resp = await fetchWithWriterTimeout(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: sysObj,
              contents: [{ role: "user", parts: [{ text: userPrompt }] }],
              generationConfig: bareCfg
            })
          }, 25000);
        }

        if (!resp) {
          lastErr = `Timed out waiting for ${modelId}`;
          continue;
        }
        if (!resp.ok) {
          const errJson = await resp.json().catch(() => null);
          const errMsg = String(errJson?.error?.message || `HTTP ${resp.status}`);
          lastErr = errMsg.slice(0, 180);
          if (resp.status === 401 || resp.status === 403 || /API_KEY_INVALID|API key not valid|PERMISSION_DENIED|credentials/i.test(errMsg)) {
            deadGateways.add(gw);
            continue;
          }
          if (resp.status === 404 || /not found|no longer available|retired|deprecated/i.test(errMsg)) {
            if (gw === (String(apiKey).startsWith("AQ.") ? "vertex" : "aistudio")) {
              _brUnavailableModels.add(modelId);
            }
          }
          continue;
        }

        const data = await resp.json().catch(() => null);
        const blockReason = data?.promptFeedback?.blockReason || "";
        const finishReason = data?.candidates?.[0]?.finishReason || "";
        if (blockReason || /^(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST)$/i.test(String(finishReason))) {
          return { _safetyBlocked: true, reason: "That scene pushed past our teen-safe story boundary—try steering the conflict a slightly different way." };
        }

        const allParts = data?.candidates?.[0]?.content?.parts || [];
        const nonThought = allParts
          .filter(p => p && !p.thought && typeof p.text === "string")
          .map(p => p.text)
          .join("\n")
          .trim();
        const parsed = parseLooseWriterJson(nonThought);
        if (parsed && typeof parsed === "object") {
          _brCachedGateway = gw;
          _brCachedWriterModel = modelId;
          parsed._model = modelId;
          return parsed;
        }
        for (let i = allParts.length - 1; i >= 0; i--) {
          const pTxt = allParts[i] && typeof allParts[i].text === "string" ? allParts[i].text : "";
          const alt = parseLooseWriterJson(pTxt);
          if (alt && typeof alt === "object") {
            _brCachedGateway = gw;
            _brCachedWriterModel = modelId;
            alt._model = modelId;
            return alt;
          }
        }
      }
    }
  }

  // Automatic Shared Bridge to kidsDesk's existing Gemini API (zero second key needed!)
  if (!apiKey) {
    const bridged = await callKidsDeskFamilyGeminiBridge(env, {
      kind: "json",
      systemInstruction,
      userPrompt,
      temperature
    });
    if (bridged && bridged._safetyBlocked) {
      return { _safetyBlocked: true, reason: bridged.reason || "That scene pushed past our teen-safe story boundary." };
    }
    if (bridged && bridged.ok && bridged.data && typeof bridged.data === "object") {
      const outObj = bridged.data;
      outObj._model = bridged.model || "kidsdesk-shared-gemini";
      return outObj;
    }
  }

  // Optional Cloudflare Workers AI fallback if bound on the Worker
  if (env && env.AI && typeof env.AI.run === "function") {
    try {
      const out = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
        messages: [
          { role: "system", content: systemInstruction + "\nRespond with ONLY valid JSON." },
          { role: "user", content: userPrompt }
        ],
        temperature: 0.6,
        max_tokens: 4096
      });
      const raw = (out && typeof out === "object" && out.response && typeof out.response === "object")
        ? out.response
        : parseLooseWriterJson(typeof out === "string" ? out : String((out && (out.response || out.result)) || ""));
      if (raw && typeof raw === "object") {
        raw._model = "cf-llama-3.3-70b";
        return raw;
      }
    } catch (_cfErr) {}
  }

  return {
    _failed: true,
    reason: !apiKey
      ? "Waiting for kidsDesk Gemini bridge (upload updated kidsDesk worker.js once so backRoom shares your kidsDesk Gemini key automatically)."
      : (lastErr || "Story writer is busy right now—try sending that again in a moment.")
  };
}

const BOOKMAKER_NOVEL_LAWS =
  "MANDATORY BOOKMAKER STORYTELLING & COMPREHENSIVE LOGIC LAWS:\n" +
  "1. PICK ONE REAL, DISTINCT STORY SHAPE (ZERO COOKIE-CUTTER TEMPLATES!): Match the user's exact world, genre, tone, and premise using the ONE narrative engine that genuinely fits:\n" +
  "   - Trail-of-Clues Mystery (spotting a concrete anomaly where each real clue logically unlocks the next discovery and raises personal cost)\n" +
  "   - High-Stakes Pursuit or Lost-and-Found (one specific target, mistake, or missing thing drives every chapter forward without wandering)\n" +
  "   - Mix-Up or Cover-Up Spiraling Sideways (trying to patch or hide an everyday slip creates bigger, logical consequences)\n" +
  "   - Building, Fixing, or Pulling Off Something Real (first try fails for an obvious physical/human reason; noticing a real detail unlocks the next move)\n" +
  "   - Rivalry, Tryout, or Pressure Test (skill, nerve, and an unexpected character turn decide the outcome)\n" +
  "   - Stepping Up for Someone Stuck or Overlooked (helping someone pulls the lead into an earned conflict)\n" +
  "   - Hidden World or Strange Discovery (crossing into an overlooked place with clear internal rules and real stakes)\n" +
  "2. STRICT CAUSE-AND-EFFECT ('Because of that...' / 'But when...'): Every scene and every chapter MUST directly cause the next. Never drop a plot thread, never repeat an earlier scene, and never materialize unintroduced props or convenient coincidences.\n" +
  "3. MANDATORY CAST & COMPANION INTRODUCTION RULE: NEVER refer to a secondary character in action or dialogue before introducing who they are and their concrete relationship to the protagonist right in prose when they first enter! Keep cast names, pronouns, relationships, and POV 100% consistent across all chapters.\n" +
  "4. PROP & DETAIL COMMON SENSE: Every item, place, or quirk the Editor mentions must play a physically believable, logical role in causing trouble or solving the problem—never pulled out and forgotten.\n" +
  "5. NATURAL SPOKEN AMERICAN ENGLISH & ZERO AI CLICHE FIREWALL: Write vivid, clean, page-turning YA / crossover fiction (ages 13–18+) in 100% natural spoken American English with all articles ('a', 'an', 'the') intact. ZERO dropped-article telegraph lines, ZERO stiff AI clichés ('little did they know', 'a wave of emotion', 'shivers down spine', 'let out a breath they didn't know they were holding', 'a testament to'), ZERO obscure tech/laptop-model/frame-rate jargon, and ZERO preachy lecturing. Keep content PG-13 / teen-safe.\n";

function formatPlotSummaryFromBible(bible) {
  if (!bible || typeof bible !== "object") return "";
  const lines = [];
  if (bible.premise) lines.push("Premise & World: " + String(bible.premise).trim());
  if (bible.protagonist) lines.push("Lead & Stakes: " + String(bible.protagonist).trim());
  if (Array.isArray(bible.cast) && bible.cast.length) {
    lines.push("Cast & Bonds: " + bible.cast.map(c => String(c || "").trim()).filter(Boolean).join(" · "));
  }
  if (bible.plotShape) {
    lines.push("Story Engine: " + String(bible.plotShape).trim() + (bible.pov === "first" ? " (First-Person Voice)" : " (Close Third-Person Voice)"));
  }
  if (Array.isArray(bible.arcBeats) && bible.arcBeats.length) {
    lines.push("Chapter-by-Chapter Story Plan:\n" + bible.arcBeats.map((b, idx) => {
      const clean = String(b || "").trim().replace(/^(?:ch(?:apter)?\s*\d+\s*[:.—-]\s*)/i, "");
      return "Ch " + (idx + 1) + ": " + clean;
    }).join("\n"));
  }
  return lines.join("\n\n");
}

function normalizeChapterProse(raw) {
  if (Array.isArray(raw)) {
    return raw.map(p => String(p || "").trim()).filter(Boolean).join("\n\n");
  }
  const txt = String(raw || "").replace(/\r\n/g, "\n").trim();
  if (!txt) return "";
  // Ensure clean double-newline paragraph breaks even if model used single newlines
  const doubleSplit = txt.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  if (doubleSplit.length >= 4) return doubleSplit.join("\n\n");
  return txt.split(/\n+/).map(p => p.trim()).filter(Boolean).join("\n\n");
}

async function handleBackroomNovelWriter(request, env) {
  const body = await request.json().catch(() => ({}));
  const mode = String(body.mode || "plan_and_ch1").trim();
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const authorKey = String(body.deviceId || ip).slice(0, 64);
  const pin = request.headers.get("X-Creator-Pin") || "";
  const isCreator = isCreatorPinValid(pin, env);

  // Child-safe prompt check ($0 before hitting Gemini)
  const userTextToCheck = [body.world, body.hero, body.spark, body.direction, body.instruction, body.title].filter(Boolean).join(" ");
  const safety = runChildSafePromptFilter(body.title || "", userTextToCheck);
  if (!safety.safe) {
    return jsonResp({ ok: false, error: safety.reason.replace(/game theme/gi, "story").replace(/\s*—\s*no build.*$/i, "") }, 400);
  }

  // Per-author rolling 24h anti-abuse guard
  if (!isCreator) {
    const wQuotas = await kvRead(env, "writerQuotas", {});
    const now = Date.now();
    const recent = (Array.isArray(wQuotas[authorKey]) ? wQuotas[authorKey] : []).filter(ts => (now - Number(ts || 0)) < DAY_MS);
    if (recent.length >= WRITER_DAILY_TURN_CAP) {
      return jsonResp({ ok: false, error: "You've hit today's 60-chapter AI writer limit—use Dump to keep editing by hand or pick back up tomorrow!" }, 429);
    }
    recent.push(now);
    wQuotas[authorKey] = recent;
    await kvWrite(env, "writerQuotas", wQuotas);
  }

  if (mode === "plan_and_ch1") {
    const world = String(body.world || "").trim().slice(0, 600);
    const hero = String(body.hero || "").trim().slice(0, 600);
    const spark = String(body.spark || "").trim().slice(0, 600);
    const userTitle = String(body.title || "").trim().slice(0, 90);
    const wantFirstPerson = /\b(first person|1st person|\bi\s+am\b|\bmy\s+name\s+is\b)\b/i.test(world + " " + hero + " " + spark);

    const sys =
      "You are the teen Editor's dedicated YA & crossover book author inside backRoom. " +
      "Your job is to take the Editor's 3 setup answers, design a rock-solid, comprehensive multi-chapter Story Bible so the whole book makes total sense from beginning to end, AND write a gripping, complete Chapter 1.\n\n" +
      BOOKMAKER_NOVEL_LAWS +
      "CHAPTER 1 CRAFT TARGET:\n" +
      "- Write a complete, immersive Chapter 1 of roughly 950 to 1,350 words across 14 to 20 paragraphs (separated by '\\n\\n' in 'chapterText').\n" +
      "- Ground the exact world, protagonist, and want the Editor asked for right away (never substitute a generic town or random mystery if they asked for something else).\n" +
      "- Bring the Chapter 1 kickoff spark to life through concrete physical details, earned dialogue, real cause-and-effect, and a genuine chapter-ending turn that directly sets up Chapter 2 in 'arcBeats'.\n" +
      "- Return STRICT JSON ONLY with exact keys:\n" +
      "{\n" +
      '  "title": "Specific, natural book title (honor Editor title if already custom)",\n' +
      '  "storyBible": {\n' +
      '    "plotShape": "Chosen story shape + genre/tone in 4-9 words",\n' +
      '    "pov": "' + (wantFirstPerson ? "first" : "third") + '",\n' +
      '    "premise": "1-2 crisp sentences locking setting, world rules, and central conflict",\n' +
      '    "protagonist": "Name, pronouns, voice, and core motivation/stakes",\n' +
      '    "cast": ["Supporting Character Name — concrete relationship to lead & distinct personality"],\n' +
      '    "keyPropsAndRules": ["Concrete item, clue, or rule that must stay consistent"],\n' +
      '    "arcBeats": [\n' +
      '      "Chapter 1 beat (inciting turn & immediate consequence)",\n' +
      '      "Chapter 2 beat (because of Ch 1, what they try next & what complicates it)",\n' +
      '      "Chapter 3 beat (midpoint twist or reversal that raises the personal stakes)",\n' +
      '      "Chapter 4 beat (hardest jam & the concrete detail/choice that unlocks a path)",\n' +
      '      "Chapter 5 beat (climax & earned payoff)"\n' +
      '    ]\n' +
      "  },\n" +
      '  "chapterTitle": "Chapter 1: <Short Vivid Subtitle>",\n' +
      '  "chapterText": "Full 14-20 paragraph Chapter 1 prose separated by \\n\\n (prose only, no heading inside chapterText)",\n' +
      '  "chapterBeatSummary": "2-sentence factual summary of what actually happened, where they ended up, and what thread leads into Chapter 2",\n' +
      '  "writerReply": "Short 1-sentence note to the Editor inviting edits or Chapter 2"\n' +
      "}";

    const usr =
      (userTitle && userTitle !== "Untitled Novel" ? `Editor's Chosen Title: ${userTitle}\n` : "") +
      `1. World / Setting / Vibe: ${world}\n` +
      `2. Main Character & Core Want: ${hero}\n` +
      `3. What Kicks Off Chapter 1: ${spark}`;

    const out = await callBackroomWriterJson(env, sys, usr, 0.68);
    if (!out || out._failed || out._safetyBlocked) {
      return jsonResp({ ok: false, error: (out && out.reason) || "Could not generate Chapter 1 right now." }, out && out._safetyBlocked ? 400 : 502);
    }
    const chapterText = normalizeChapterProse(out.chapterText || out.text || out.paragraphs);
    if (chapterText.split(/\s+/).length < 180) {
      return jsonResp({ ok: false, error: "Writer returned an incomplete draft—tap Send once more to retry." }, 502);
    }
    const bible = (out.storyBible && typeof out.storyBible === "object") ? out.storyBible : {};
    const finalTitle = (userTitle && userTitle !== "Untitled Novel")
      ? userTitle
      : String(out.title || "Untitled Story").trim().slice(0, 90);
    const plotSummary = formatPlotSummaryFromBible(bible) || String(out.plotSummary || "").trim();

    return jsonResp({
      ok: true,
      model: out._model || "",
      title: finalTitle,
      storyBible: bible,
      plotSummary,
      chapterTitle: String(out.chapterTitle || "Chapter 1").trim().slice(0, 100),
      chapterText,
      chapterBeatSummary: String(out.chapterBeatSummary || ("Chapter 1: " + spark)).trim(),
      writerReply: String(out.writerReply || "Mapped our 5-chapter story plan and drafted Chapter 1—read through or send any edit note.").trim()
    });
  }

  if (mode === "next_chapter") {
    const chapterNum = Math.max(2, Math.min(40, Number(body.chapterNum) || 2));
    const title = String(body.title || "Untitled Story").trim().slice(0, 90);
    const bible = (body.storyBible && typeof body.storyBible === "object") ? body.storyBible : {};
    const plotSummary = String(body.plotSummary || "").trim().slice(0, 3500);
    const summaries = Array.isArray(body.chapterSummaries) ? body.chapterSummaries.slice(0, 39) : [];
    const prevTail = String(body.prevChapterTail || "").trim().slice(-2800);
    const direction = String(body.direction || "").trim().slice(0, 800);

    const sys =
      `You are co-writing Chapter ${chapterNum} of "${title}" for your teen Editor inside backRoom.\n\n` +
      BOOKMAKER_NOVEL_LAWS +
      `CONTINUITY & CHAPTER ${chapterNum} RULES:\n` +
      `- Open Chapter ${chapterNum} seamlessly from the exact ending state, location, active props, and unresolved tension at the end of Chapter ${chapterNum - 1} (shown below). NEVER repeat Chapter ${chapterNum - 1}'s scenes and NEVER contradict manual edits the Editor made!\n` +
      `- Honor the Editor's direction for Chapter ${chapterNum} 100% while advancing the Story Bible's overall arc with real cause-and-effect.\n` +
      `- If the Editor steers the plot in a fresh direction, adapt 'updatedArcBeats' cleanly so remaining chapters still build to a cohesive, satisfying payoff.\n` +
      `- Write a complete, gripping Chapter ${chapterNum} of roughly 950 to 1,350 words across 14 to 20 paragraphs separated by '\\n\\n'.\n` +
      "- Return STRICT JSON ONLY:\n" +
      "{\n" +
      `  "chapterTitle": "Chapter ${chapterNum}: <Short Vivid Subtitle>",\n` +
      '  "chapterText": "Full 14-20 paragraph chapter prose separated by \\n\\n (no chapter heading inside chapterText)",\n' +
      `  "chapterBeatSummary": "2-sentence factual summary of what happened in Chapter ${chapterNum}, any new clue/change, and the hook into Chapter ${chapterNum + 1}",\n` +
      '  "updatedArcBeats": ["Ch 1 beat...", "Ch 2 beat...", "Ch 3 beat...", "Ch 4 beat...", "Ch 5 beat..."],\n' +
      '  "writerReply": "Short 1-sentence note to the Editor"\n' +
      "}";

    const usr =
      `Book Title: ${title}\n` +
      `Story Bible JSON:\n${JSON.stringify(bible)}\n\n` +
      (plotSummary ? `Current Plot Blueprint:\n${plotSummary}\n\n` : "") +
      (summaries.length ? `What Happened in Earlier Chapters:\n${summaries.map((s, i) => `Ch ${i + 1}: ${s}`).join("\n")}\n\n` : "") +
      (prevTail ? `Closing Scene of Chapter ${chapterNum - 1} (Pick up cleanly from here!):\n${prevTail}\n\n` : "") +
      `Editor's Direction for Chapter ${chapterNum}: ${direction || "Follow the next beat in our Story Plan with strong cause-and-effect."}`;

    const out = await callBackroomWriterJson(env, sys, usr, 0.68);
    if (!out || out._failed || out._safetyBlocked) {
      return jsonResp({ ok: false, error: (out && out.reason) || `Could not draft Chapter ${chapterNum} right now.` }, out && out._safetyBlocked ? 400 : 502);
    }
    const chapterText = normalizeChapterProse(out.chapterText || out.text || out.paragraphs);
    if (chapterText.split(/\s+/).length < 180) {
      return jsonResp({ ok: false, error: "Writer returned an incomplete chapter—tap Send again to retry." }, 502);
    }
    const nextBible = Object.assign({}, bible);
    if (Array.isArray(out.updatedArcBeats) && out.updatedArcBeats.length) {
      nextBible.arcBeats = out.updatedArcBeats;
    }
    return jsonResp({
      ok: true,
      model: out._model || "",
      chapterTitle: String(out.chapterTitle || `Chapter ${chapterNum}`).trim().slice(0, 100),
      chapterText,
      chapterBeatSummary: String(out.chapterBeatSummary || (`Chapter ${chapterNum}: ` + direction)).trim(),
      storyBible: nextBible,
      plotSummary: Object.keys(nextBible).length ? formatPlotSummaryFromBible(nextBible) : plotSummary,
      writerReply: String(out.writerReply || `Chapter ${chapterNum} is ready—read through or send any edits.`).trim()
    });
  }

  if (mode === "edit_chapter") {
    const chapterNum = Math.max(1, Math.min(40, Number(body.chapterNum) || 1));
    const title = String(body.title || "Untitled Story").trim().slice(0, 90);
    const chapterTitle = String(body.chapterTitle || `Chapter ${chapterNum}`).trim().slice(0, 100);
    const bible = (body.storyBible && typeof body.storyBible === "object") ? body.storyBible : {};
    const summaries = Array.isArray(body.chapterSummaries) ? body.chapterSummaries.slice(0, 39) : [];
    const currentText = String(body.currentText || "").trim().slice(0, 16000);
    const instruction = String(body.instruction || "").trim().slice(0, 1000);

    const sys =
      `You are revising ${chapterTitle} of "${title}" per your teen Editor's exact note inside backRoom.\n\n` +
      BOOKMAKER_NOVEL_LAWS +
      "REVISION & EDITOR AUTHORITY RULES:\n" +
      "- Carry out the Editor's instruction faithfully and completely—whether tightening pacing, changing POV (fixing EVERY pronoun and verb tense cleanly), rewriting a weak scene, changing tone/humor, expanding dialogue, or redoing the chapter from scratch.\n" +
      "- Keep untouched parts of the chapter cohesive so there are ZERO stitched prompt seams and ZERO contradictions with earlier chapters.\n" +
      "- Unless the Editor explicitly asked for a shorter chapter, keep full chapter richness (~900–1,400 words across crisp paragraphs separated by '\\n\\n').\n" +
      "- Return STRICT JSON ONLY:\n" +
      "{\n" +
      '  "chapterTitle": "Updated chapter heading if needed, otherwise keep existing",\n' +
      '  "chapterText": "Complete revised chapter prose separated by \\n\\n",\n' +
      '  "chapterBeatSummary": "Updated 2-sentence factual summary of this chapter so later chapters stay 100% consistent with this edit",\n' +
      '  "updatedPov": "first or third",\n' +
      '  "writerReply": "Crisp 1-sentence confirmation of what you changed"\n' +
      "}";

    const usr =
      `Book Title: ${title}\n` +
      `Story Bible:\n${JSON.stringify(bible)}\n\n` +
      (summaries.length ? `Chapter Summaries So Far:\n${summaries.map((s, i) => `Ch ${i + 1}: ${s}`).join("\n")}\n\n` : "") +
      `Current ${chapterTitle} Manuscript:\n${currentText}\n\n` +
      `Editor's Revision Note:\n${instruction}`;

    const out = await callBackroomWriterJson(env, sys, usr, 0.55);
    if (!out || out._failed || out._safetyBlocked) {
      return jsonResp({ ok: false, error: (out && out.reason) || `Could not revise Chapter ${chapterNum} right now.` }, out && out._safetyBlocked ? 400 : 502);
    }
    const chapterText = normalizeChapterProse(out.chapterText || out.text || out.paragraphs);
    if (chapterText.split(/\s+/).length < 80) {
      return jsonResp({ ok: false, error: "Revision came back incomplete—try sending your edit note again." }, 502);
    }
    const nextBible = Object.assign({}, bible);
    if (out.updatedPov === "first" || out.updatedPov === "third") {
      nextBible.pov = out.updatedPov;
    }
    return jsonResp({
      ok: true,
      model: out._model || "",
      chapterTitle: String(out.chapterTitle || chapterTitle).trim().slice(0, 100),
      chapterText,
      chapterBeatSummary: String(out.chapterBeatSummary || "").trim(),
      storyBible: nextBible,
      writerReply: String(out.writerReply || `Updated Chapter ${chapterNum} per your note.`).trim()
    });
  }

  if (mode === "edit_plot") {
    const title = String(body.title || "Untitled Story").trim().slice(0, 90);
    const bible = (body.storyBible && typeof body.storyBible === "object") ? body.storyBible : {};
    const plotSummary = String(body.plotSummary || "").trim().slice(0, 4000);
    const summaries = Array.isArray(body.chapterSummaries) ? body.chapterSummaries.slice(0, 39) : [];
    const instruction = String(body.instruction || "").trim().slice(0, 1000);

    const sys =
      `You are updating the master Story Bible & multi-chapter roadmap for "${title}" per your teen Editor's plot note.\n\n` +
      BOOKMAKER_NOVEL_LAWS +
      "Update the Story Bible ('plotShape', 'pov', 'premise', 'protagonist', 'cast', 'keyPropsAndRules', 'arcBeats') so every future chapter follows the Editor's new plot direction with tight cause-and-effect.\n" +
      "Return STRICT JSON ONLY:\n" +
      "{\n" +
      '  "title": "Updated or existing book title",\n' +
      '  "storyBible": {\n' +
      '    "plotShape": "...",\n' +
      '    "pov": "first or third",\n' +
      '    "premise": "...",\n' +
      '    "protagonist": "...",\n' +
      '    "cast": ["..."],\n' +
      '    "keyPropsAndRules": ["..."],\n' +
      '    "arcBeats": ["Ch 1...", "Ch 2...", "Ch 3...", "Ch 4...", "Ch 5..."]\n' +
      "  },\n" +
      '  "writerReply": "Crisp 1-sentence confirmation of how the story plan was updated"\n' +
      "}";

    const usr =
      `Current Title: ${title}\n` +
      `Current Story Bible:\n${JSON.stringify(bible)}\n\n` +
      `Current Plot Overview:\n${plotSummary}\n\n` +
      (summaries.length ? `Chapters Already Written:\n${summaries.map((s, i) => `Ch ${i + 1}: ${s}`).join("\n")}\n\n` : "") +
      `Editor's Plot Direction:\n${instruction}`;

    const out = await callBackroomWriterJson(env, sys, usr, 0.55);
    if (!out || out._failed || out._safetyBlocked) {
      return jsonResp({ ok: false, error: (out && out.reason) || "Could not update the story plan right now." }, out && out._safetyBlocked ? 400 : 502);
    }
    const nextBible = (out.storyBible && typeof out.storyBible === "object") ? out.storyBible : bible;
    const nextPlot = formatPlotSummaryFromBible(nextBible) || plotSummary;
    return jsonResp({
      ok: true,
      model: out._model || "",
      title: String(out.title || title).trim().slice(0, 90),
      storyBible: nextBible,
      plotSummary: nextPlot,
      writerReply: String(out.writerReply || "Updated our Story Plan—future chapters will follow this arc.").trim()
    });
  }

  return jsonResp({ ok: false, error: "Unknown writer mode." }, 400);
}


// ---------------------------------------------------------------------------
// BOOKMAKER-GRADE CHOOSE-YOUR-OWN-MISSION WRITER (/api/book-writer)
// Ports kidsDesk Bookmaker's 2-Pass Story Blueprint + Page-1 Companion Grounding
// + Strict Cause-and-Effect + 99% Funny/Outlandish Interception + End-Only Moral
// ---------------------------------------------------------------------------
const BOOKMAKER_MISSION_LAWS =
  "MANDATORY BOOKMAKER CURIOSITY-MISSION STORYTELLING LAWS:\n" +
  "1. PASS-1 COMPREHENSIVE STORY BLUEPRINT (ZERO MAD-LIBS STRING PASTING!): Never treat an abstract topic as a physical door or paste raw input into boilerplate. First translate the Editor's setting, main character, and temptation/topic into:\n" +
  "   - A concrete physical container or prop that naturally belongs in that exact room ('concreteProp' & 'propShort', e.g., 'Coach Alvarez\'s zippered varsity clipboard folder' -> 'the clipboard folder').\n" +
  "   - A named secondary character ('ownerName' & 'ownerRole', e.g., older cousin Marcus, stage manager Tessa, Coach Alvarez, shift lead Priya) explicitly introduced on Page 1 with a believable 2-to-3-minute reason for stepping out ('alibiWindow'). NEVER bring footsteps or a doorknob turn into Q2/Q3 without grounding who stepped out on Page 1!\n" +
  "2. STRICT CAUSE-AND-EFFECT ESCALATION ('Because of that...'):\n" +
  "   - Opening ('p1', Text Only): Ground why the lead is legitimately in that setting, introduce 'ownerName' stepping out for 2–3 minutes, and reveal the concrete off-limits prop within arm's reach.\n" +
  "   - Choice 1 ('q1', 38% Curiosity Hook): Up-close physical clue making one two-second peek feel completely harmless while the coast is clear.\n" +
  "   - Clean-Path Second Temptation ('q_twist'): Logical consequence of resisting 'q1'—'ownerName' hurries back relieved and accidentally leaves a second, even easier clue right beside the lead while turning their back for five seconds.\n" +
  "   - Choice 2 ('q2', 84% Partial Clue): Direct physical result of clicking closer on 'q1'—uncovering 84% of a specific clue (a real header, name, or half-visible detail) at the exact second 'ownerName'\'s footsteps/keys echo back.\n" +
  "   - Choice 3 ('q3', 99% Razor's Edge): One final inch/tap away from the full reveal right as 'ownerName' grabs the door handle three feet away.\n" +
  "3. WORTH-THE-READ 99.9% FUNNY / OUTLANDISH / SURPRISING INTERCEPTION ('hit_A' & 'hit_B'): Gets right to the edge and NEVER lands on anything explicit or unsafe—interrupted half a blink before the reveal by a genuinely funny, outlandish, surprising, or slightly magical physical chain reaction native to THAT exact setting and prop so the reader laughs and feels the read was 100% worth it.\n" +
  "4. STRICT 5–9 WORD TEMPTING CHOICES & ROTATED CLEAN SLOT: Every choice button must be 5 to 9 words in natural everyday teen English (zero tech/frame-rate/laptop-model jargon, zero art-medium prose leaks mentioning ink/paper/bookplates), mixing the clean step-back choice across top, middle, and bottom positions.\n" +
  "5. END-ONLY EARNED MORAL ('moralTitle' & 'moralBody'): Never preach during the story; state the crisp, relatable moral strictly at the end.\n";

async function handleBackroomMissionWriter(request, env) {
  const body = await request.json().catch(() => ({}));
  const mode = String(body.mode || "mission_plan").trim();
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const authorKey = String(body.deviceId || ip).slice(0, 64);
  const pin = request.headers.get("X-Creator-Pin") || "";
  const isCreator = isCreatorPinValid(pin, env);

  const checkBlob = [
    body.seedPlace,
    body.seedHero,
    body.seedTemptation,
    body.editorNote,
    body.moralTitle,
    body.moralBody
  ].filter(Boolean).join(" ");

  const safety = runChildSafePromptFilter("", checkBlob);
  if (!safety.safe) {
    return jsonResp({
      ok: false,
      error: "Let's keep this mission PG-13 and teen-safe—pick a mysterious off-limits prop we can build suspense around!"
    }, 400);
  }

  if (!isCreator) {
    const wQuotas = await kvRead(env, "writerQuotas", {});
    const now = Date.now();
    const recent = (Array.isArray(wQuotas[authorKey]) ? wQuotas[authorKey] : []).filter(ts => (now - Number(ts || 0)) < DAY_MS);
    if (recent.length >= WRITER_DAILY_TURN_CAP) {
      return jsonResp({ ok: false, error: "You've reached today's AI story writer limit—use Dump to keep editing by hand or pick back up tomorrow!" }, 429);
    }
    recent.push(now);
    wQuotas[authorKey] = recent;
    await kvWrite(env, "writerQuotas", wQuotas);
  }

  const age = body.age === "15-18" ? "15-18" : "12-14";

  if (mode === "mission_plan") {
    const seedPlace = String(body.seedPlace || "").trim().slice(0, 300);
    const seedHero = String(body.seedHero || "").trim().slice(0, 160);
    const seedTemptation = String(body.seedTemptation || "").trim().slice(0, 300);

    const sys =
      `You are the teen Editor's master Choose-Your-Own-Mission author inside backRoom (target shelf: Ages ${age}, close third-person prose). ` +
      "First construct a complete Story Blueprint so every character, prop, alibi window, escalation beat, funny 99.9% interception, and end-only moral connects with 100% logical cause-and-effect, then write all 9 branching nodes.\n\n" +
      BOOKMAKER_MISSION_LAWS +
      "Return STRICT JSON ONLY matching this exact structure:\n" +
      "{\n" +
      '  "title": "Punchy paperback mission title",\n' +
      '  "hero": "Clean main character first name",\n' +
      '  "scene": "One of: car | screen | lockbox | button | crate | door",\n' +
      '  "concreteProp": "Exact physical off-limits object in the room",\n' +
      '  "moralTitle": "Crisp 3-to-6-word takeaway title",\n' +
      '  "moralBody": "1-to-2 crisp, non-preachy everyday sentences stating the earned moral",\n' +
      '  "blueprint": {\n' +
      '    "hero": "Main character name",\n' +
      '    "ownerName": "Secondary character introduced on Page 1",\n' +
      '    "ownerRole": "Relationship/role to hero",\n' +
      '    "place": "Grounded setting",\n' +
      '    "alibiWindow": "Why owner stepped out for 2-3 minutes",\n' +
      '    "concreteProp": "Tangible prop",\n' +
      '    "propShort": "Short noun handle like the glovebox",\n' +
      '    "scene": "car | screen | lockbox | button | crate | door"\n' +
      "  },\n" +
      '  "plotSummary": "5 short numbered lines summarizing Setting & Cast, Concrete Prop, 38%->84%->99% Escalation, 99.9% Funny Block, and End-Only Moral separated by \\n\\n",\n' +
      '  "pages": {\n' +
      '    "p1": { "text": "2 vivid opening paragraphs separated by \\n\\n grounding hero arrival, ownerName stepping out, and concreteProp discovery" },\n' +
      '    "q1": { "text": "Up-close 38% hook paragraph (45-75 words)", "prompt": "Short tension question?", "choices": [ { "label": "5-9 word choice.", "next": "q2" }, { "label": "5-9 word clean step-back choice.", "next": "q_twist" }, { "label": "5-9 word tempting choice.", "next": "q2" } ] },\n' +
      '    "q2": { "text": "84% partial-clue reveal + ownerName returning sound cue (45-75 words)", "prompt": "Short urgent question?", "choices": [ { "label": "5-9 word bail-out choice.", "next": "end_bailed" }, { "label": "5-9 word push-further choice.", "next": "q3" }, { "label": "5-9 word quick-photo/peek choice.", "next": "q3" } ] },\n' +
      '    "q3": { "text": "99% razor-edge reveal right as ownerName grabs the handle three feet away (45-75 words)", "prompt": "Half-second left question?", "choices": [ { "label": "5-9 word hold-on choice.", "next": "hit_A" }, { "label": "5-9 word snap-blind-shot choice.", "next": "hit_B" }, { "label": "5-9 word drop-hands-clean choice.", "next": "end_bailed" } ] },\n' +
      '    "q_twist": { "text": "Owner returns relieved and accidentally drops an even easier second clue beside hero while turning away for 5 seconds (45-75 words)", "prompt": "Short second-temptation question?", "choices": [ { "label": "5-9 word quick-glance choice.", "next": "hit_A" }, { "label": "5-9 word stay-solid-twice choice.", "next": "end_clean" }, { "label": "5-9 word tilt-closer choice.", "next": "hit_B" } ] },\n' +
      '    "hit_A": { "kicker": "Intercepted at 99.9%", "headline": "Funny/outlandish interception headline!", "text": "55-85 word hilarious/surprising physical chain-reaction block native to the setting right before ownerName opens the door" },\n' +
      '    "hit_B": { "kicker": "Last-Millisecond Backfire", "headline": "Funny flash/grab backfire headline!", "text": "50-75 word comedic backfire ending" },\n' +
      '    "end_bailed": { "kicker": "Two-Second Getaway", "headline": "Narrow escape & unspoiled truth headline!", "text": "50-75 word satisfying narrow escape revealing what the surprise really was" },\n' +
      '    "end_clean": { "kicker": "Earned the Real Keys", "headline": "VIP trust payoff headline!", "text": "50-75 word earned reward where ownerName invites hero in legitimately" }\n' +
      "  }\n" +
      "}";

    const usr =
      `Target Shelf: Ages ${age}\n` +
      `Where the Mission Happens: ${seedPlace}\n` +
      `Main Character: ${seedHero}\n` +
      `What Tempts Them / Topic: ${seedTemptation}`;

    const out = await callBackroomWriterJson(env, sys, usr, 0.64);
    if (!out || out._failed || out._safetyBlocked || !out.pages) {
      return jsonResp({ ok: false, error: (out && out.reason) || "Could not plan mission right now." }, out && out._safetyBlocked ? 400 : 502);
    }
    return jsonResp({
      ok: true,
      model: out._model || "",
      title: out.title,
      hero: out.hero,
      scene: out.scene,
      concreteProp: out.concreteProp,
      moralTitle: out.moralTitle,
      moralBody: out.moralBody,
      blueprint: out.blueprint,
      plotSummary: out.plotSummary,
      pages: out.pages
    });
  }

  if (mode === "mission_revise") {
    const bp = (body.blueprint && typeof body.blueprint === "object") ? body.blueprint : {};
    const curPg = (body.currentPage && typeof body.currentPage === "object") ? body.currentPage : {};
    const pageKind = String(body.pageKind || curPg.kind || "choice");
    const editorNote = String(body.editorNote || "").trim().slice(0, 500);

    const sys =
      `You are revising one page of an interactive Choose-Your-Own-Mission paperback (Ages ${age}, close third-person prose) inside backRoom while keeping 100% continuity with the locked Story Blueprint.\n\n` +
      BOOKMAKER_MISSION_LAWS +
      "Keep existing choice 'next' targets unchanged when revising a choice page, and keep every choice label strictly 5 to 9 words.\n" +
      "Return STRICT JSON ONLY:\n" +
      "{\n" +
      '  "page": { "text": "Revised page prose", "prompt": "Updated question if choice page", "headline": "Updated headline if ending page", "choices": [ { "label": "5-9 word choice.", "next": "existing_next" } ] },\n' +
      '  "moralTitle": "Optional updated moral title if ending/moral note",\n' +
      '  "moralBody": "Optional updated moral body if ending/moral note"\n' +
      "}";

    const usr =
      `Story Blueprint: ${JSON.stringify(bp)}\n` +
      `Page Type: ${pageKind} (${String(body.pageId || "")})\n` +
      `Current Page JSON: ${JSON.stringify({ text: curPg.text, prompt: curPg.prompt, headline: curPg.headline, choices: curPg.choices })}\n` +
      `Current Moral: ${String(body.moralTitle || "")} — ${String(body.moralBody || "")}\n` +
      `Editor's Note: ${editorNote}`;

    const out = await callBackroomWriterJson(env, sys, usr, 0.62);
    if (!out || out._failed || out._safetyBlocked || !out.page) {
      return jsonResp({ ok: false, error: (out && out.reason) || "Could not revise page right now." }, out && out._safetyBlocked ? 400 : 502);
    }
    const mergedPage = {};
    if (out.page.text) mergedPage.text = String(out.page.text).trim();
    if (pageKind === "choice") {
      if (out.page.prompt) mergedPage.prompt = String(out.page.prompt).trim();
      if (Array.isArray(out.page.choices) && Array.isArray(curPg.choices) && out.page.choices.length === curPg.choices.length) {
        mergedPage.choices = curPg.choices.map((oldCh, idx) => ({
          label: String((out.page.choices[idx] && out.page.choices[idx].label) || oldCh.label).trim(),
          next: oldCh.next
        }));
      }
    } else if (pageKind === "end" && out.page.headline) {
      mergedPage.headline = String(out.page.headline).trim();
    }

    return jsonResp({
      ok: true,
      model: out._model || "",
      page: mergedPage,
      moralTitle: out.moralTitle ? String(out.moralTitle).trim() : undefined,
      moralBody: out.moralBody ? String(out.moralBody).trim() : undefined
    });
  }

  return jsonResp({ ok: false, error: "Unknown mission writer mode." }, 400);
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
      const geminiKey = getBackroomGeminiKey(env);
      if (geminiKey) {
        quad = await generateNanoBananaSpriteQuad(geminiKey, env, title, themePrompt, baseGame);
      } else {
        const bImg = await callKidsDeskFamilyGeminiBridge(env, { kind: "sprite_quad", title, themePrompt, baseGame });
        if (bImg && bImg.ok && bImg.dataUrl) {
          quad = { model: bImg.model || "kidsdesk-nano-banana", dataUrl: bImg.dataUrl };
        }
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

    // 0. POST /api/novel-writer — Bookmaker-Grade Story Bible & Chapter Co-Writer
    if (url.pathname === "/api/novel-writer" && request.method === "POST") {
      return handleBackroomNovelWriter(request, env);
    }

    // 0B. POST /api/book-writer — Bookmaker-Grade 2-Pass Choose-Your-Own-Mission Strategist & Co-Writer
    if ((url.pathname === "/api/book-writer" || url.pathname === "/api/mission-writer") && request.method === "POST") {
      return handleBackroomMissionWriter(request, env);
    }

    // 1. GET / POST /api/rack-books — Approved community books on the Reading Rack (+ Author Self-Delete)
    if (url.pathname === "/api/rack-books" && request.method === "GET") {
      const books = await kvRead(env, "rackBooks", []);
      return jsonResp({ ok: true, books: Array.isArray(books) ? books : [] });
    }
    if (url.pathname === "/api/rack-books" && (request.method === "POST" || request.method === "DELETE")) {
      const body = await request.json().catch(() => ({}));
      if (body.action === "delete" && body.bookId) {
        const targetId = String(body.bookId);
        const pubId = targetId.startsWith("pub_") ? targetId : ("pub_" + targetId);
        const ip = request.headers.get("CF-Connecting-IP") || "local";
        const callerKey = String(body.deviceId || ip).slice(0, 64);
        const pin = request.headers.get("X-Creator-Pin") || "";
        const isCreator = isCreatorPinValid(pin, env);
        const books = await kvRead(env, "rackBooks", []);
        const filtered = (Array.isArray(books) ? books : []).filter(b => {
          if (!b) return false;
          const matches = (b.id === targetId || b.id === pubId || b.sourceBookId === targetId);
          if (!matches) return true;
          if (isCreator || !b.deviceId || b.deviceId === callerKey) return false;
          return true;
        });
        await kvWrite(env, "rackBooks", filtered);
        return jsonResp({ ok: true, deleted: true });
      }
      return jsonResp({ ok: false, error: "Invalid rack-books action." }, 400);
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

      const geminiKey = getBackroomGeminiKey(env);
      if (reasons.length === 0) {
        try {
          const aiRes = geminiKey
            ? await runGeminiSafetyScreen(geminiKey, title, author, ageShelf, det.fullText)
            : ((await callKidsDeskFamilyGeminiBridge(env, {
                kind: "json",
                temperature: 0.1,
                systemInstruction: "You are a teen-safe community book moderator for ages 12-18. Block hate speech, explicit sexual content, self-harm, doxxing/personal phone/address info, or gibberish spam. Return JSON ONLY: { \"safe\": boolean, \"reasons\": string[], \"summary\": string }",
                userPrompt: `Title: ${title}\nAuthor: ${author}\nShelf: ${ageShelf}\nText:\n${String(det.fullText || "").slice(0, 12000)}`
              })) || {}).data;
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
          deviceId: authorKey,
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
