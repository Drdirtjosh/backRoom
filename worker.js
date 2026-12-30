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
    reasons.push(`Exceeds the ${MAX_PAGES_PER_WEEK}-page rolling 7-day limit (${weeklyUsedBefore} pages already used this week + ${pageCount} pages here). A few kids books or weekly chapters fit easily, while full-novel dumps are held for Uncle Josh's review.`);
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

// =============================================================================
// YOUTH PII & COPPA ZERO-DOB SCRUBBER + DAILY RATE CAP HELPER
// =============================================================================
function scrubYouthPiiAndDob(raw) {
  return String(raw || "")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email-removed-for-privacy]")
    .replace(/\b\d{3}[-.\s]?\d{2}[-.\s]?\d{4}\b/g, "[id-removed]")
    .replace(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, "[phone-removed-for-privacy]")
    // Scrub full birthdates like MM/DD/YYYY or YYYY-MM-DD so zero minor DOB is ever stored
    .replace(/\b(?:0?[1-9]|1[0-2])[\/\-.](?:0?[1-9]|[12]\d|3[01])[\/\-.](?:19|20)\d{2}\b/g, "[birthdate-not-collected]")
    .replace(/\b(?:19|20)\d{2}[\/\-.](?:0?[1-9]|1[0-2])[\/\-.](?:0?[1-9]|[12]\d|3[01])\b/g, "[birthdate-not-collected]")
    .replace(/\b(?:born\s+in|born\s+on|i\s+am|i'm)\s+(?:[a-z]+\s+\d{1,2},?\s*(?:19|20)\d{2}|(?:1[0-2]|[89])\s+years?\s+old)\b/gi, "[age-not-collected]");
}

async function checkBackroomDailyFeatureCap(env, featureName, deviceKey, maxPerDay) {
  const dayKey = new Date().toISOString().slice(0, 10);
  const storeKey = "rateCap_" + featureName;
  const map = await kvRead(env, storeKey, {});
  const bucketKey = dayKey + ":" + String(deviceKey || "anon").slice(0, 56);
  const used = Number(map[bucketKey]) || 0;
  if (used >= maxPerDay) {
    return { allowed: false, used, maxPerDay };
  }
  // Prune stale days so KV stays tiny
  const fresh = {};
  for (const k of Object.keys(map)) {
    if (k.startsWith(dayKey + ":")) fresh[k] = map[k];
  }
  fresh[bucketKey] = used + 1;
  await kvWrite(env, storeKey, fresh);
  return { allowed: true, used: used + 1, maxPerDay };
}

// =============================================================================
// 1. GEMINI HOMEWORK & COLLEGE SPEED-TEST + PROMPT BUILDER (/api/homework-quiz)
// =============================================================================
async function extractTextViaGeminiVisionIfAvailable(apiKey, imageDataUrl, env) {
  if (!imageDataUrl || !imageDataUrl.startsWith("data:image/")) return "";
  if (!apiKey) {
    const bridgedOcr = await callKidsDeskFamilyGeminiBridge(env, { kind: "vision_ocr", imageDataUrl });
    if (bridgedOcr && bridgedOcr.ok && typeof bridgedOcr.text === "string" && bridgedOcr.text.trim().length >= 8) {
      return bridgedOcr.text.trim();
    }
    return "";
  }
  const commaIdx = imageDataUrl.indexOf(",");
  if (commaIdx === -1) return "";
  const header = imageDataUrl.slice(0, commaIdx);
  const b64 = imageDataUrl.slice(commaIdx + 1);
  if (b64.length > 1800000) return "";
  const mimeMatch = header.match(/data:(image\/[a-zA-Z0-9.+-]+);base64/);
  const mimeType = mimeMatch ? mimeMatch[1] : "image/jpeg";

  for (const modelId of ["gemini-2.5-flash", "gemini-2.5-flash-lite"]) {
    const url = buildWriterGenerateUrl(String(apiKey).startsWith("AQ.") ? "vertex" : "aistudio", modelId, apiKey);
    const resp = await fetchWithWriterTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          role: "user",
          parts: [
            { inlineData: { mimeType, data: b64 } },
            { text: "Transcribe all study notes, textbook paragraphs, formulas, labels, and bullet points from this image cleanly and faithfully in plain text. Preserve equations and key terms accurately." }
          ]
        }],
        generationConfig: { maxOutputTokens: 2048, temperature: 0.1 }
      })
    }, 18000);
    if (!resp || !resp.ok) continue;
    const dj = await resp.json().catch(() => null);
    const txt = dj?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("\n").trim() || "";
    if (txt.length >= 16) return txt;
  }
  const bridgedFallback = await callKidsDeskFamilyGeminiBridge(env, { kind: "vision_ocr", imageDataUrl });
  if (bridgedFallback && bridgedFallback.ok && typeof bridgedFallback.text === "string" && bridgedFallback.text.trim().length >= 8) {
    return bridgedFallback.text.trim();
  }
  return "";
}

async function handleBackroomHomeworkQuiz(request, env) {
  const body = await request.json().catch(() => ({}));
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const deviceKey = String(body.deviceId || ip).slice(0, 64);

  let notesText = String(body.notesText || "").trim().slice(0, 12000);
  const topicInput = String(body.topicInput || "").trim().slice(0, 300);
  const customPrompt = String(body.customPrompt || "").trim().slice(0, 800);
  const level = String(body.level || "high_school").trim(); // middle_high | ap_honors | college
  const qMode = String(body.qMode || "mix").trim(); // mix | tf | mc
  const focusTags = Array.isArray(body.focusTags) ? body.focusTags.map(t => String(t).slice(0, 48)).slice(0, 6) : [];
  const missedTopics = Array.isArray(body.missedTopics) ? body.missedTopics.map(t => String(t).slice(0, 140)).slice(0, 8) : [];
  const imageDataUrl = typeof body.imageDataUrl === "string" ? body.imageDataUrl : "";

  const safety = runChildSafePromptFilter(topicInput, customPrompt + " " + notesText.slice(0, 1500));
  if (!safety.safe) {
    return jsonResp({ ok: false, blocked: true, error: safety.reason }, 400);
  }

  const rate = await checkBackroomDailyFeatureCap(env, "homework_quiz", deviceKey, 45);
  if (!rate.allowed) {
    return jsonResp({ ok: false, error: "You've generated 45 AI Speed Tests today — practice your saved decks or try again tomorrow!" }, 429);
  }

  // Optional direct Gemini Vision transcription when a snapped photo is included
  const apiKey = getBackroomGeminiKey(env);
  let visionExtracted = "";
  if (imageDataUrl && notesText.length < 40) {
    visionExtracted = await extractTextViaGeminiVisionIfAvailable(apiKey, imageDataUrl, env);
    if (visionExtracted) notesText = (notesText ? (notesText + "\n" + visionExtracted) : visionExtracted).trim();
  }

  if (notesText.length < 8 && topicInput.length < 3) {
    return jsonResp({ ok: false, error: "Snap a readable page, paste your notes, or enter a class topic first!" }, 400);
  }

  const levelRubric =
    level === "college"
      ? "COLLEGE / UNIVERSITY EXAM LEVEL (Pre-Med, Upper-Division STEM, Nursing, Law/Econ, Humanities): Write rigorous professor-grade active-recall questions requiring mechanism/pathway reasoning, clinical or real-world vignettes, quantitative/formula edge cases, and subtle differential distractors that test true mastery rather than surface word-matching."
      : (level === "ap_honors"
          ? "AP / IB / HONORS EXAM LEVEL: Write synthesis and application questions modeled on AP/IB/SAT subject exams—test cause-and-effect, experimental/data reasoning, primary distinctions, and common exam misconception traps."
          : "MIDDLE & HIGH SCHOOL MASTERY LEVEL (Ages 11–17): Use clear, direct, encouraging everyday language (zero pretentious jargon unless defining a class term), testing core concepts, real-world examples, and 'why it works' understanding.");

  const focusDirective = focusTags.length
    ? ("Selected Study Focuses: " + focusTags.join(", ") + ".")
    : "Selected Study Focuses: Core concepts, common exam traps, and real-world application.";

  const formatDirective =
    qMode === "tf"
      ? "Generate 12 high-yield True/False speed-test questions (\"kind\": \"tf\", \"options\": [\"True\", \"False\"], roughly half True and half smart misconception False statements)."
      : (qMode === "mc"
          ? "Generate 12 high-yield 4-option Multiple Choice questions (\"kind\": \"mc\", \"options\": [A, B, C, D] with concise parallel options and 3 plausible misconception distractors)."
          : "Generate 14 interleaved speed-test questions mixing 9 4-option Multiple Choice (\"kind\": \"mc\") and 5 True/False (\"kind\": \"tf\") cards.");

  const assembledPrompt =
    `[${level.toUpperCase().replace("_", " / ")}] ${focusDirective}` +
    (customPrompt ? ` Student Custom Prompt: "${scrubYouthPiiAndDob(customPrompt)}".` : "") +
    (missedTopics.length ? ` Target & reinforce these previously missed concepts with fresh angles: ${missedTopics.join(" | ")}.` : "") +
    ` ${formatDirective}`;

  const systemInstruction =
    "You are an elite, deeply helpful tutor and exam designer inside backRoom Speed Quiz, helping students from middle school up through college ace real classes and retain knowledge fast. " +
    "Never copy-paste clunky half-sentences. Every question must be self-contained, sharp, accurate, and genuinely educational. " +
    "For every question, include:\n" +
    "- kind: 'mc' (4 options) or 'tf' (['True','False'])\n" +
    "- cognitiveTag: short 1-2 word badge like 'CONCEPT', 'EXAM TRAP', 'CASE VIGNETTE', 'FORMULA', 'CAUSE & EFFECT', or 'APPLICATION'\n" +
    "- stem: clear question or 1-2 sentence scenario\n" +
    "- options: array of 4 concise strings (for 'mc') or ['True','False'] (for 'tf')\n" +
    "- answerIdx: 0-based integer index of the correct option\n" +
    "- whyRight: 1-2 crisp sentences teaching WHY the right answer works and why the main trap option fails\n" +
    "- memoryHook: a short memorable 1-line mental anchor, contrast rule, or mnemonic.\n" +
    "Keep 100% appropriate and safe for youth and students. Return strict JSON ONLY: " +
    "{ \"deckTitle\": \"short 2-5 word title\", \"studyTakeaway\": \"1-sentence big-picture summary\", \"questions\": [ { \"kind\": \"mc\", \"cognitiveTag\": \"...\", \"stem\": \"...\", \"options\": [\"...\",\"...\",\"...\",\"...\"], \"answerIdx\": 0, \"whyRight\": \"...\", \"memoryHook\": \"...\" } ] }";

  const userPrompt =
    `${levelRubric}\n${assembledPrompt}\n\n` +
    (topicInput ? `CLASS / TOPIC: ${scrubYouthPiiAndDob(topicInput)}\n` : "") +
    (notesText ? `SOURCE NOTES / TEXTBOOK EXTRACT:\n${scrubYouthPiiAndDob(notesText)}` : "Generate the study blitz directly from authoritative curriculum knowledge on the stated topic.");

  const res = await callBackroomWriterJson(env, systemInstruction, userPrompt, 0.45);
  if (!res || !res.ok || !res.data || !Array.isArray(res.data.questions) || res.data.questions.length < 3) {
    return jsonResp({
      ok: false,
      fallbackOffline: true,
      assembledPrompt,
      visionExtracted,
      error: (res && res.error) || "Live Gemini tutor busy — using instant on-device speed quiz builder."
    }, 503);
  }

  const cleanQuestions = res.data.questions
    .map((q) => {
      if (!q || typeof q !== "object") return null;
      const kind = q.kind === "tf" ? "tf" : "mc";
      const opts = kind === "tf"
        ? ["True", "False"]
        : (Array.isArray(q.options) ? q.options.map(o => String(o || "").trim()).filter(Boolean).slice(0, 4) : []);
      if (kind === "mc" && opts.length < 4) return null;
      const ans = Math.max(0, Math.min(opts.length - 1, Number(q.answerIdx) || 0));
      const stem = String(q.stem || "").trim();
      if (stem.length < 8) return null;
      return {
        kind,
        cognitiveTag: String(q.cognitiveTag || (kind === "tf" ? "TRUE / FALSE" : "CONCEPT")).trim().slice(0, 24),
        stem,
        options: opts,
        answerIdx: ans,
        whyRight: String(q.whyRight || "").trim().slice(0, 360),
        memoryHook: String(q.memoryHook || "").trim().slice(0, 180),
        sourceNote: String(q.whyRight || "").trim() + (q.memoryHook ? (" 💡 " + String(q.memoryHook).trim()) : "")
      };
    })
    .filter(Boolean)
    .slice(0, 16);

  if (cleanQuestions.length < 3) {
    return jsonResp({ ok: false, fallbackOffline: true, assembledPrompt, error: "Could not parse enough valid quiz cards." }, 502);
  }

  return jsonResp({
    ok: true,
    model: res.model || "gemini-flash",
    deckTitle: String(res.data.deckTitle || topicInput || "Gemini Study Blitz").trim().slice(0, 44),
    studyTakeaway: String(res.data.studyTakeaway || "").trim().slice(0, 240),
    assembledPrompt,
    visionExtracted,
    questions: cleanQuestions
  });
}

// =============================================================================
// 2. FILTERED AI ROOM POSTER MAKER (/api/poster-maker)
//    Uses Uncle Josh's Server-Side Gemini Key + 3-Layer Child/Teen Safety Filter
// =============================================================================
const POSTER_STYLE_GUIDES = {
  national_park: "Vintage WPA National Park silkscreen poster illustration, bold layered flat gouache colors, dramatic mountain/forest wilderness depth, warm cream & pine palette",
  neon_arcade: "1980s retro synthwave arcade marquee illustration, crisp cel-shaded vector airbrush, glowing cyan, magenta, and electric gold rim lighting on deep midnight indigo",
  skate_zine: "90s DIY punk & skateboard risograph screenprint art, bold sumi ink halftone dots, gritty textured paper grain, punchy red, mustard gold, and charcoal ink",
  cosmic_chart: "Antique brass & deep-navy astronomical observatory star-chart engraving, glowing golden nebula geometry, celestial compass rings, fine botanical/scientific linework",
  manga_cover: "Dynamic Japanese manga tankobon cover illustration, crisp sumi-ink crosshatching with dramatic single-spot amber/crimson accent lighting, expressive cinematic composition",
  microbe_plate: "Ernst Haeckel & Dr. Dirt darkfield microscopy scientific art plate, bioluminescent emerald & gold soil microorganisms, crystalline geometry on deep forest obsidian",
  scifi_concept: "Classic 1970s retro-futuristic sci-fi concept painting, warm tungsten cockpit/observatory glow looking out onto vast planetary rings and distant moons",
  rainy_treehouse: "Cozy lo-fi rainy Pacific Northwest treehouse window illustration at night, warm amber lantern light, koa wood beams, misty evergreens and rain streaks"
};

async function generateGeminiPosterArtwork(apiKey, env, styleKey, cleanSubject, paletteNote) {
  const styleDesc = POSTER_STYLE_GUIDES[styleKey] || POSTER_STYLE_GUIDES.national_park;
  const fullPrompt =
    `Create a vertical 3:4 framed wall poster artwork in this style: ${styleDesc}. ` +
    `Subject: ${cleanSubject}. ` +
    (paletteNote ? `Color mood: ${paletteNote}. ` : "") +
    `Strictly G/PG teen-friendly artistic wall poster illustration. Clean full-bleed artwork composition, text-free (no words, no letters, no signatures, no watermarks).`;

  if (apiKey) {
    const preferred = (env && env.NANO_BANANA_MODEL) ? String(env.NANO_BANANA_MODEL).trim() : "gemini-3-pro-image-preview";
    for (const model of [preferred, "gemini-2.5-flash-image"]) {
      try {
        const resp = await fetchWithWriterTimeout(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: fullPrompt }] }],
              generationConfig: { responseModalities: ["TEXT", "IMAGE"] }
            })
          },
          26000
        );
        if (!resp || !resp.ok) continue;
        const data = await resp.json().catch(() => null);
        const parts = (((data && data.candidates) || [])[0]?.content?.parts) || [];
        for (const pt of parts) {
          const inl = pt.inlineData || pt.inline_data;
          if (inl && inl.data) {
            const mime = inl.mimeType || inl.mime_type || "image/png";
            return { dataUrl: `data:${mime};base64,${inl.data}`, model, mode: "gemini-image" };
          }
        }
      } catch (_e) {}
    }
  }

  // Fallback 1: kidsDesk Family Gemini Bridge (if updated with kind === "poster_art")
  const bridgeImg = await callKidsDeskFamilyGeminiBridge(env, {
    kind: "poster_art",
    stylePrompt: styleDesc,
    subjectPrompt: cleanSubject,
    paletteNote
  });
  if (bridgeImg && bridgeImg.ok && bridgeImg.dataUrl) {
    return { dataUrl: bridgeImg.dataUrl, model: bridgeImg.model || "kidsdesk-bridge-image", mode: "family-bridge-image" };
  }

  // Fallback 2: Use live Gemini JSON Writer (works across ALL existing bridges!) to compose a custom multi-layer SVG screenprint poster
  const svgRes = await callBackroomWriterJson(
    env,
    "You are a master screenprint poster illustrator creating rich layered SVG artwork (viewBox='0 0 600 800') with gradients, atmospheric skies, silhouettes, geometric suns/moons, stars, trees, waves, or iconic shapes matching the user's subject. Never include <script>, external links, or <text> tags inside the SVG. Use 14 to 28 rich layered <defs>/<linearGradient>/<radialGradient>/<path>/<circle>/<polygon> elements so it looks like a gallery screenprint. Return JSON ONLY: { \"svgInner\": \"<defs>...</defs><rect .../>...\" }",
    `Style: ${styleDesc}\nSubject: ${cleanSubject}\nPalette: ${paletteNote || "rich harmonious contrast"}\nCompose viewBox 0 0 600 800 SVG inner markup.`,
    0.55
  );
  if (svgRes && svgRes.ok && svgRes.data && typeof svgRes.data.svgInner === "string" && svgRes.data.svgInner.length > 80) {
    const safeInner = svgRes.data.svgInner
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/on[a-z]+\s*=/gi, "data-noop=");
    const fullSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 800" width="600" height="800">${safeInner}</svg>`;
    const b64 = btoa(unescape(encodeURIComponent(fullSvg)));
    return { dataUrl: `data:image/svg+xml;base64,${b64}`, model: svgRes.model || "gemini-svg-screenprint", mode: "gemini-svg" };
  }

  return null;
}

async function handleBackroomPosterMaker(request, env) {
  const body = await request.json().catch(() => ({}));
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const deviceKey = String(body.deviceId || ip).slice(0, 64);

  const headline = String(body.headline || "").trim().slice(0, 36);
  const subtitle = String(body.subtitle || "").trim().slice(0, 48);
  const subjectPrompt = String(body.subjectPrompt || "").trim().slice(0, 280);
  const styleKey = String(body.styleKey || "national_park").trim().slice(0, 32);
  const paletteNote = String(body.paletteNote || "").trim().slice(0, 80);

  if (subjectPrompt.length < 4) {
    return jsonResp({ ok: false, noCharge: true, error: "Describe what you want on your poster first (no points used)." }, 400);
  }

  // Layer 1: Instant Deterministic Child-Safe & PII Filter (Zero API cost, Zero points deducted!)
  const detSafety = runChildSafePromptFilter(headline + " " + subtitle, subjectPrompt + " " + paletteNote);
  if (!detSafety.safe) {
    return jsonResp({
      ok: false,
      blocked: true,
      noCharge: true,
      maskedPrompt: detSafety.maskedPrompt,
      error: detSafety.reason
    }, 400);
  }

  // Layer 2: AI Nuance, Bullying, Real-Person Likeness & Youth-Safety Filter (Before Image Gen!)
  const modCheck = await callBackroomWriterJson(
    env,
    "You are the safety filter for a teen & student Treehouse Poster Maker (ages 12-18+). " +
    "Block prompts that ask for: sexual/suggestive imagery, nudity, graphic violence/gore/weapons aimed at people, self-harm, drugs/vaping/alcohol glorification, hate symbols/slurs, bullying/mocking real named classmates or real public individuals, or personal contact info. " +
    "Approve creative nature, space, skateboarding, cars, music, robotics, microscopy, animals, fantasy, sci-fi, sports, and cozy room art. " +
    "Return JSON ONLY: { \"safe\": boolean, \"reason\": \"friendly 1-sentence reason if unsafe, else empty\", \"refinedVisualPrompt\": \"vivid clean visual description if safe\" }",
    `Poster Headline: ${headline}\nSubtitle: ${subtitle}\nRequested Art: ${subjectPrompt}\nPalette: ${paletteNote}`,
    0.1
  );

  if (modCheck && modCheck.ok && modCheck.data && modCheck.data.safe === false) {
    return jsonResp({
      ok: false,
      blocked: true,
      noCharge: true,
      error: String(modCheck.data.reason || "That poster idea didn't pass the backRoom safety filter — try a creative nature, arcade, space, skate, or sci-fi scene! (No points used.)")
    }, 400);
  }

  // Layer 3: Daily Per-Device API Wallet Protection Cap
  const cap = await checkBackroomDailyFeatureCap(env, "poster_maker", deviceKey, 6);
  if (!cap.allowed) {
    return jsonResp({
      ok: false,
      noCharge: true,
      error: "You've printed 6 AI posters today — hang your favorites on your Treehouse walls and print more tomorrow! (No points used.)"
    }, 429);
  }

  const cleanVisual = (modCheck && modCheck.ok && modCheck.data && modCheck.data.refinedVisualPrompt)
    ? String(modCheck.data.refinedVisualPrompt).slice(0, 340)
    : scrubYouthPiiAndDob(subjectPrompt);

  const apiKey = getBackroomGeminiKey(env);
  const art = await generateGeminiPosterArtwork(apiKey, env, styleKey, cleanVisual, paletteNote);
  if (!art || !art.dataUrl) {
    return jsonResp({
      ok: false,
      noCharge: true,
      error: "Poster press is warming up — no points were deducted. Try again in a moment!"
    }, 503);
  }

  return jsonResp({
    ok: true,
    mode: art.mode,
    model: art.model,
    artworkDataUrl: art.dataUrl,
    cleanHeadline: scrubYouthPiiAndDob(headline),
    cleanSubtitle: scrubYouthPiiAndDob(subtitle),
    remainingToday: Math.max(0, cap.maxPerDay - cap.used)
  });
}

// =============================================================================

// =============================================================================
// 2B. AI SELFIE-TO-DUAL-ANGLE COMIC CHARACTER SHEET (/api/comic-sheet)
//     Powers manga_maker.html & toon_ink_studio.html via Server Key + kidsDesk Bridge
// =============================================================================
async function handleBackroomComicSheet(request, env) {
  const body = await request.json().catch(() => ({}));
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const deviceKey = String(body.deviceId || ip).slice(0, 64);

  const angle = String(body.angle || "front").toLowerCase() === "side" ? "side" : "front";
  const rawStyle = String(body.styleMode || "manga").toLowerCase().trim();
  const styleMode = (rawStyle === "ink30s" || rawStyle === "rubberhose")
    ? "rubberhose"
    : (rawStyle === "toon90s" ? "toon90s" : "manga");
  const characterNotes = String(body.characterNotes || "").trim().slice(0, 260);
  const customPromptText = String(body.promptText || "").trim().slice(0, 1400);
  const referenceImage = typeof body.referenceImage === "string" ? body.referenceImage.trim() : "";

  const safety = runChildSafePromptFilter(characterNotes, styleMode);
  if (!safety.safe) {
    return jsonResp({ ok: false, blocked: true, error: "#@!★?! Let's keep character traits clean and teen-safe!" }, 400);
  }
  if (customPromptText) {
    const pSafety = runChildSafePromptFilter(customPromptText.slice(0, 400), "");
    if (!pSafety.safe) {
      return jsonResp({ ok: false, blocked: true, error: "#@!★?! Let's keep character sheets clean and teen-safe!" }, 400);
    }
  }
  if (!referenceImage || !referenceImage.startsWith("data:image/")) {
    return jsonResp({ ok: false, error: "Pick or snap a selfie photo first!" }, 400);
  }

  const rate = await checkBackroomDailyFeatureCap(env, "comic_sheet", deviceKey, 16);
  if (!rate.allowed) {
    return jsonResp({ ok: false, error: "You've generated 8 full Front+Side AI character rigs today — use the $0 Custom Body & Halftone/Cel Builder or try again tomorrow!" }, 429);
  }

  const mRef = referenceImage.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!mRef || mRef[2].length > 2600000) {
    return jsonResp({ ok: false, error: "Reference image could not be read — try cropping a smaller photo." }, 400);
  }

  const viewAngleDesc = angle === "side" ? "90-degree side profile" : "straight-on front full-body";
  const styleDesc = styleMode === "rubberhose"
    ? "1930s vintage rubber-hose pie-eye black-and-white ink animation sheet on clean solid #FFFFFF white paper"
    : (styleMode === "toon90s"
      ? "1990s bold Saturday-morning cel-shaded full-color cartoon turnaround character on clean solid #FFFFFF white background"
      : "crisp black-and-white Japanese sumi-ink and halftone screentone manga character sheet on pure solid #FFFFFF white background");

  const finalPrompt = customPromptText
    ? `${customPromptText} Strictly teen-appropriate PG-13 clean character sheet on solid #FFFFFF white background, ONE standing full-body character only, zero text, zero labels.`
    : `Draw ONE single full-body standing character (${viewAngleDesc} marionette rigging pose, arms slightly clear of torso, full head to shoes visible, strictly ONE figure only, zero text, zero labels, zero borders) in ${styleDesc}. ${characterNotes ? ("Character details: " + characterNotes + ". ") : ""}Keep proportions clean and teen-appropriate.`;

  const apiKey = getBackroomGeminiKey(env);
  if (apiKey) {
    const preferred = (env && env.NANO_BANANA_MODEL) ? String(env.NANO_BANANA_MODEL).trim() : "gemini-2.5-flash-image";
    const modelsToTry = Array.from(new Set([preferred, "gemini-2.5-flash-image", "gemini-3-pro-image-preview"]));
    for (const model of modelsToTry) {
      try {
        const resp = await fetchWithWriterTimeout(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{
                role: "user",
                parts: [
                  { inlineData: { mimeType: mRef[1], data: mRef[2] } },
                  { text: finalPrompt }
                ]
              }],
              generationConfig: { responseModalities: ["TEXT", "IMAGE"] }
            })
          },
          28000
        );
        if (!resp || !resp.ok) continue;
        const data = await resp.json().catch(() => null);
        const parts = (((data && data.candidates) || [])[0]?.content?.parts) || [];
        for (const pt of parts) {
          const inl = pt.inlineData || pt.inline_data;
          if (inl && inl.data) {
            const mime = inl.mimeType || inl.mime_type || "image/png";
            return jsonResp({
              ok: true,
              mimeType: mime,
              b64: inl.data,
              dataUrl: `data:${mime};base64,${inl.data}`,
              model,
              mode: "gemini-image"
            });
          }
        }
      } catch (_e) {}
    }
  }

  // Fallback to Shared kidsDesk Family Gemini Bridge (kind: "comic_sheet")
  const bridgeImg = await callKidsDeskFamilyGeminiBridge(env, {
    kind: "comic_sheet",
    angle,
    styleMode,
    characterNotes,
    referenceImage
  });
  if (bridgeImg && bridgeImg._safetyBlocked) {
    return jsonResp({ ok: false, blocked: true, error: bridgeImg.reason || "#@!★?! Keep character traits clean and teen-safe!" }, 400);
  }
  if (bridgeImg && bridgeImg.ok && typeof bridgeImg.dataUrl === "string") {
    const bm = bridgeImg.dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (bm) {
      return jsonResp({
        ok: true,
        mimeType: bm[1],
        b64: bm[2],
        dataUrl: bridgeImg.dataUrl,
        model: bridgeImg.model || "kidsdesk-bridge-comic",
        mode: "family-bridge-image"
      });
    }
  }

  return jsonResp({ ok: false, error: "AI Comic Sheet press is busy right now — try again in a moment or build free in + Create!" }, 502);
}

// 3. EARNED "HANDMADE BY UNCLE JOSH" POSTER REQUESTS & CREATOR INBOX (/api/poster-requests)
//    - Earned via 500 Saved Points, 25+ Book Reads, 10+ Comments, 25+ Game Plays,
//      or COPPA-Safe Zero-DOB Annual Birthday Honor Pass (1x per 365 days, toggleable).
//    - Students can submit Poster Prompts OR a Personal Letter to Uncle Josh ("I'll do my best").
// =============================================================================
const YEAR_MS = 365 * 24 * 3600 * 1000;

async function handleBackroomCreatorMilestones(request, url, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const deviceId = String(url.searchParams.get("deviceId") || ip).trim().slice(0, 64);
  const codesRaw = String(url.searchParams.get("codes") || "").trim();
  const extraCodes = new Set(codesRaw ? codesRaw.split(",").map(c => cleanSixDigitCode(c)).filter(Boolean) : []);

  const books = await kvRead(env, "rackBooks", []);
  const myBooks = (Array.isArray(books) ? books : []).filter(b => b && b.deviceId && b.deviceId === deviceId);
  let totalBookReads = 0;
  let totalBookComments = 0;
  const bookSummaries = myBooks.map(b => {
    const r = Number(b.reads) || 0;
    const c = Array.isArray(b.comments) ? b.comments.length : 0;
    totalBookReads += r;
    totalBookComments += c;
    return { id: b.id, title: b.title, reads: r, comments: c };
  });

  const modStats = await kvRead(env, "modPlayStats", {});
  let totalGamePlays = 0;
  const gameSummaries = [];
  for (const code of Object.keys(modStats || {})) {
    const st = modStats[code];
    if (!st) continue;
    if ((st.creatorDeviceId && st.creatorDeviceId === deviceId) || extraCodes.has(code)) {
      const p = Number(st.plays) || 0;
      totalGamePlays += p;
      gameSummaries.push({ code, title: st.title || st.gameId || code, plays: p });
    }
  }

  const settings = await kvRead(env, "posterStudioSettings", { birthdayEnabled: true });
  const bdayClaims = await kvRead(env, "posterBirthdayClaims", {});
  const lastBdayAt = Number(bdayClaims[deviceId] || bdayClaims["ip:" + ip]) || 0;
  const birthdayCooldownUntil = (lastBdayAt && (Date.now() - lastBdayAt) < YEAR_MS) ? (lastBdayAt + YEAR_MS) : 0;

  return jsonResp({
    ok: true,
    totalBookReads,
    totalBookComments,
    totalGamePlays,
    books: bookSummaries,
    games: gameSummaries,
    birthdayEnabled: settings.birthdayEnabled !== false,
    birthdayCooldownUntil
  });
}

async function handleBackroomPosterRequests(request, url, env) {
  const pin = request.headers.get("X-Creator-Pin") || url.searchParams.get("pin") || "";
  const ip = request.headers.get("CF-Connecting-IP") || "local";

  if (request.method === "GET") {
    const requests = await kvRead(env, "handmadePosterRequests", []);
    const settings = await kvRead(env, "posterStudioSettings", { birthdayEnabled: true });
    const list = Array.isArray(requests) ? requests : [];

    if (pin && isCreatorPinValid(pin, env)) {
      return jsonResp({
        ok: true,
        mode: "creator",
        birthdayEnabled: settings.birthdayEnabled !== false,
        requests: list
      });
    }

    // Student polling their own earned ticket(s) via ticketId:readToken
    const pairsRaw = String(url.searchParams.get("tickets") || "").trim();
    if (!pairsRaw) {
      return jsonResp({ ok: true, birthdayEnabled: settings.birthdayEnabled !== false, requests: [] });
    }
    const allowed = {};
    pairsRaw.split(",").slice(0, 20).forEach(part => {
      const [tid, tok] = part.split(":");
      if (tid && tok) allowed[tid.trim()] = tok.trim();
    });
    const mine = list
      .filter(r => r && r.ticketId && allowed[r.ticketId] && allowed[r.ticketId] === r.readToken)
      .map(r => ({
        ticketId: r.ticketId,
        createdAt: r.createdAt,
        status: r.status,
        earnedVia: r.earnedVia,
        earnedBadge: r.earnedBadge,
        submissionMode: r.submissionMode,
        nickname: r.nickname,
        posterTitle: r.posterTitle,
        styleMood: r.styleMood,
        promptOrLetter: r.promptOrLetter,
        joshReplyNote: r.joshReplyNote || "",
        repliedAt: r.repliedAt || null,
        deliveredPosterDataUrl: r.deliveredPosterDataUrl || ""
      }));
    return jsonResp({ ok: true, birthdayEnabled: settings.birthdayEnabled !== false, requests: mine });
  }

  if (request.method === "POST") {
    const rawText = await request.text().catch(() => "");
    if (!rawText || rawText.length > 2400000) {
      return jsonResp({ ok: false, error: "Payload empty or image exceeds 2.2 MB cap." }, 400);
    }
    let body = {};
    try { body = JSON.parse(rawText); } catch (_e) {
      return jsonResp({ ok: false, error: "Invalid JSON" }, 400);
    }

    const action = String(body.action || "submit");
    let list = await kvRead(env, "handmadePosterRequests", []);
    if (!Array.isArray(list)) list = [];

    // Creator PIN actions: toggle birthday pass, reply with note, deliver finished handmade poster, or refuse/delete
    if (action === "toggle_birthday" || action === "creator_update" || action === "creator_delete") {
      if (!isCreatorPinValid(pin || String(body.pin || ""), env)) {
        return jsonResp({ ok: false, error: "Invalid Creator PIN" }, 403);
      }
      if (action === "toggle_birthday") {
        const settings = await kvRead(env, "posterStudioSettings", { birthdayEnabled: true });
        settings.birthdayEnabled = Boolean(body.birthdayEnabled);
        await kvWrite(env, "posterStudioSettings", settings);
        return jsonResp({ ok: true, birthdayEnabled: settings.birthdayEnabled });
      }
      const tid = String(body.ticketId || "").trim();
      if (action === "creator_delete") {
        list = list.filter(r => r && r.ticketId !== tid);
        await kvWrite(env, "handmadePosterRequests", list);
        return jsonResp({ ok: true, deleted: true });
      }
      const target = list.find(r => r && r.ticketId === tid);
      if (!target) return jsonResp({ ok: false, error: "Ticket not found" }, 404);
      if (typeof body.status === "string") target.status = body.status;
      if (typeof body.joshReplyNote === "string") target.joshReplyNote = body.joshReplyNote.trim().slice(0, 1500);
      if (typeof body.deliveredPosterDataUrl === "string" && body.deliveredPosterDataUrl.startsWith("data:image/")) {
        target.deliveredPosterDataUrl = body.deliveredPosterDataUrl;
        target.status = "delivered";
      }
      target.repliedAt = Date.now();
      await kvWrite(env, "handmadePosterRequests", list);
      return jsonResp({ ok: true, ticket: target });
    }

    // Student submitting an Earned Handmade Poster prompt or personal letter to Uncle Josh
    if (action === "submit") {
      const deviceId = String(body.deviceId || ip).trim().slice(0, 64);
      const earnedVia = String(body.earnedVia || "points_500").trim();
      const promptOrLetter = String(body.promptOrLetter || "").trim().slice(0, 2400);
      const posterTitle = String(body.posterTitle || "Custom Room Poster").trim().slice(0, 48);
      const nickname = String(body.nickname || "Treehouse Member").trim().slice(0, 28) || "Treehouse Member";
      const styleMood = String(body.styleMood || "Uncle Josh's Choice").trim().slice(0, 64);
      const submissionMode = body.submissionMode === "letter" ? "letter" : "prompt";

      if (promptOrLetter.length < 10) {
        return jsonResp({ ok: false, error: "Share a poster prompt or a short letter so Uncle Josh knows what to make for you!" }, 400);
      }

      const safety = runChildSafePromptFilter(posterTitle + " " + nickname, promptOrLetter);
      if (!safety.safe) {
        return jsonResp({ ok: false, blocked: true, error: safety.reason }, 400);
      }

      // Verify earned pathway on server
      const milestonesRes = await handleBackroomCreatorMilestones(request, new URL(request.url.split("?")[0] + "?deviceId=" + encodeURIComponent(deviceId) + "&codes=" + encodeURIComponent(String(body.modCodes || ""))), env);
      const ms = await milestonesRes.json().catch(() => ({}));
      const clientEarnedPts = Math.max(0, Math.min(5000, Number(body.clientEarnedPts) || 0));
      const clientActivities = Math.max(0, Number(body.clientActivityCount) || 0);

      let earnedBadge = "";
      if (earnedVia === "book_reads_25" && (Number(ms.totalBookReads) || 0) >= 25) {
        earnedBadge = `Verified ${ms.totalBookReads} Community Book Reads`;
      } else if (earnedVia === "book_comments_10" && (Number(ms.totalBookComments) || 0) >= 10) {
        earnedBadge = `Verified ${ms.totalBookComments} Reader Comments`;
      } else if (earnedVia === "game_plays_25" && (Number(ms.totalGamePlays) || 0) >= 25) {
        earnedBadge = `Verified ${ms.totalGamePlays} Unique Game Players`;
      } else if (earnedVia === "points_500" && clientEarnedPts >= 500) {
        earnedBadge = `Earned ${clientEarnedPts} Room Accomplishment Points`;
      } else if (earnedVia === "annual_birthday_pass") {
        const settings = await kvRead(env, "posterStudioSettings", { birthdayEnabled: true });
        if (settings.birthdayEnabled === false) {
          return jsonResp({ ok: false, error: "Birthday poster claims are currently paused while Uncle Josh catches up on handmade posters — you can still unlock one via Points, Reads, Comments, or Game Plays!" }, 403);
        }
        if (clientEarnedPts < 75 || clientActivities < 3) {
          return jsonResp({ ok: false, error: "Complete at least 3 real room activities (75+ pts) first so Uncle Josh knows you're an active Treehouse builder before claiming your annual Birthday Poster!" }, 403);
        }
        const bdayClaims = await kvRead(env, "posterBirthdayClaims", {});
        const lastAt = Number(bdayClaims[deviceId] || bdayClaims["ip:" + ip]) || 0;
        if (lastAt && (Date.now() - lastAt) < YEAR_MS) {
          return jsonResp({ ok: false, error: "Annual Birthday Poster already claimed within the past 365 days on this device!" }, 429);
        }
        bdayClaims[deviceId] = Date.now();
        bdayClaims["ip:" + ip] = Date.now();
        await kvWrite(env, "posterBirthdayClaims", bdayClaims);
        earnedBadge = `Annual Birthday Honor Pass (${clientEarnedPts} Active Room Pts · Zero DOB Stored)`;
      } else {
        return jsonResp({
          ok: false,
          error: "Keep building! Earn 500 Room Points, 25 Book Reads, 10 Book Comments, or 25 Game Plays (or unlock the Annual Birthday Pass after 3 room activities) to request a Handmade Poster from Uncle Josh."
        }, 403);
      }

      const now = Date.now();
      const ticketId = "BR-POSTER-" + Math.floor(100000 + Math.random() * 900000);
      const readToken = "prt_" + now.toString(36) + Math.random().toString(36).slice(2, 10);

      const cleanEntry = {
        ticketId,
        readToken,
        deviceId,
        createdAt: now,
        status: "queued_for_joshua", // queued_for_joshua | sketching | delivered | refused
        earnedVia,
        earnedBadge,
        submissionMode,
        nickname: scrubYouthPiiAndDob(nickname),
        posterTitle: scrubYouthPiiAndDob(posterTitle),
        styleMood: scrubYouthPiiAndDob(styleMood),
        promptOrLetter: scrubYouthPiiAndDob(promptOrLetter),
        clientBreakdownSummary: scrubYouthPiiAndDob(String(body.breakdownSummary || "").slice(0, 320)),
        privacyNote: "COPPA-Safe Zero-DOB / Zero-Contact-PII Anonymous Ticket",
        joshReplyNote: "",
        repliedAt: null,
        deliveredPosterDataUrl: ""
      };

      list = [cleanEntry, ...list].slice(0, 200);
      await kvWrite(env, "handmadePosterRequests", list);

      await forwardNoteToLaunchAndEmail(env, {
        id: cleanEntry.ticketId,
        kind: "earned_handmade_poster",
        nickname: cleanEntry.nickname,
        roomContext: `Earned Handmade Poster · ${cleanEntry.earnedBadge}`,
        message:
          `Title: ${cleanEntry.posterTitle}\n` +
          `Style/Mood: ${cleanEntry.styleMood}\n` +
          `Type: ${cleanEntry.submissionMode === "letter" ? "Personal Letter + Idea" : "Poster Prompt"}\n` +
          `Earned Via: ${cleanEntry.earnedBadge} (${cleanEntry.clientBreakdownSummary})\n\n` +
          cleanEntry.promptOrLetter
      }).catch(() => {});

      return jsonResp({
        ok: true,
        ticketId: cleanEntry.ticketId,
        readToken: cleanEntry.readToken,
        earnedBadge: cleanEntry.earnedBadge,
        status: cleanEntry.status
      });
    }

    return jsonResp({ ok: false, error: "Unknown poster-requests action." }, 400);
  }

  return jsonResp({ ok: false, error: "Method not allowed" }, 405);
}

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


async function handleBackroomResumeWriter(request, env) {
  const body = await request.json().catch(() => ({}));
  const mode = String(body.mode || "role_summary").trim();
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const authorKey = String(body.deviceId || ip).slice(0, 64);
  const pin = request.headers.get("X-Creator-Pin") || "";
  const isCreator = isCreatorPinValid(pin, env);

  const checkStr = [
    body.roleRaw, body.dutyRaw, body.jobTitle, body.instruction, body.jobAd,
    body.resume && body.resume.roleTarget, body.resume && body.resume.summary
  ].filter(Boolean).join(" ");
  const safety = runChildSafePromptFilter("", checkStr);
  if (!safety.safe) {
    return jsonResp({ ok: false, error: "Keep resume entries clean and workplace-friendly." }, 400);
  }

  if (!isCreator) {
    const wQuotas = await kvRead(env, "writerQuotas", {});
    const now = Date.now();
    const recent = (Array.isArray(wQuotas[authorKey]) ? wQuotas[authorKey] : []).filter(ts => (now - Number(ts || 0)) < DAY_MS);
    if (recent.length >= 90) {
      return jsonResp({ ok: false, error: "Daily AI resume polish limit reached—direct edits and exports still work offline!" }, 429);
    }
    recent.push(now);
    wQuotas[authorKey] = recent;
    await kvWrite(env, "writerQuotas", wQuotas);
  }

  const RESUME_LAWS =
    "You are an expert hiring-manager resume writer and career coach for teens & young adults (ages 14-24).\n" +
    "STRICT TRUTHFULNESS & ANTI-FLUFF LAWS:\n" +
    "1. NEVER invent fake degrees, fake company names, fake certifications, fake years of experience, or made-up percentage metrics the user did not state.\n" +
    "2. Translate casual everyday teen phrasing (babysitting siblings, mowing lawns, helping parents' shop, sports teams, fast food, retail, farm/boat work, coding/art projects) into crisp, concrete, believable employer English.\n" +
    "3. Zero corporate buzzword soup ('synergized', 'spearheaded paradigm shifts'). Write punchy, active-verb lines a real local shop owner, trade foreman, or hiring manager respects immediately.\n" +
    "4. Return STRICT JSON ONLY matching the requested schema.";

  const resObj = (body.resume && typeof body.resume === "object") ? body.resume : {};
  const resumeSnapshot = JSON.stringify({
    name: String(resObj.name || "").slice(0, 80),
    city: String(resObj.city || "").slice(0, 80),
    roleTarget: String(resObj.roleTarget || "").slice(0, 100),
    summary: String(resObj.summary || "").slice(0, 450),
    jobs: Array.isArray(resObj.jobs) ? resObj.jobs.slice(0, 6) : [],
    skills: Array.isArray(resObj.skills) ? resObj.skills.slice(0, 16) : [],
    certs: Array.isArray(resObj.certs) ? resObj.certs.slice(0, 10) : [],
    education: resObj.education || {},
    availability: String(resObj.availability || "").slice(0, 120)
  });

  if (mode === "role_summary") {
    const roleRaw = String(body.roleRaw || resObj.roleTarget || "").trim().slice(0, 160);
    const city = String(resObj.city || "").trim().slice(0, 80);
    const out = await callBackroomWriterJson(
      env,
      RESUME_LAWS,
      `Target job typed by user: "${roleRaw}"\nLocation (optional): "${city}"\n` +
      `Return JSON ONLY:\n` +
      `{\n` +
      `  "cleanRole": "Clean professional job title (2-5 words, e.g. 'Charter Boat Deckhand' or 'Barista & Cafe Associate')",\n` +
      `  "summary": "Crisp 2-sentence entry-level professional summary (26-42 words) tailored to this exact role—grounded in dependability, fast learning, safety/accuracy, and relevant hands-on habits without claiming fake past titles.",\n` +
      `  "suggestedSkills": ["Skill 1", "Skill 2", "Skill 3", "Skill 4", "Skill 5", "Skill 6"]\n` +
      `}`,
      0.45
    );
    if (!out || out._failed || out._safetyBlocked) {
      return jsonResp({ ok: false, error: (out && out.reason) || "Offline fallback active" }, 200);
    }
    return jsonResp({
      ok: true,
      cleanRole: String(out.cleanRole || roleRaw).trim().slice(0, 80),
      summary: String(out.summary || "").trim().slice(0, 420),
      suggestedSkills: Array.isArray(out.suggestedSkills) ? out.suggestedSkills.map(s => String(s || "").trim()).filter(Boolean).slice(0, 8) : [],
      model: out._model || "gemini"
    });
  }

  if (mode === "job_bullets") {
    const jobTitle = String(body.jobTitle || "").trim().slice(0, 100);
    const jobOrg = String(body.jobOrg || "").trim().slice(0, 100);
    const dutyRaw = String(body.dutyRaw || "").trim().slice(0, 500);
    const roleTarget = String(resObj.roleTarget || "").trim().slice(0, 100);
    const out = await callBackroomWriterJson(
      env,
      RESUME_LAWS,
      `Target job applying for: "${roleTarget}"\n` +
      `Past job / activity title: "${jobTitle}" (${jobOrg || "Local / Independent"})\n` +
      `What the user actually did in their own words: "${dutyRaw}"\n` +
      `Return JSON ONLY:\n` +
      `{\n` +
      `  "upgradedTitle": "Clean, honest employer-ready title for this experience (keep original if already sharp)",\n` +
      `  "bullets": [\n` +
      `    "Strong past-tense/active resume bullet 1 (11-20 words) directly elevating what they described",\n` +
      `    "Strong resume bullet 2 (11-20 words) highlighting reliability, safety, accuracy, or teamwork implied by their duties",\n` +
      `    "Strong resume bullet 3 (11-20 words) connecting transferable habits to '${roleTarget || "workplace standards"}'"\n` +
      `  ]\n` +
      `}`,
      0.45
    );
    if (!out || out._failed || out._safetyBlocked || !Array.isArray(out.bullets) || !out.bullets.length) {
      return jsonResp({ ok: false, error: (out && out.reason) || "Offline fallback active" }, 200);
    }
    return jsonResp({
      ok: true,
      upgradedTitle: String(out.upgradedTitle || jobTitle).trim().slice(0, 90),
      bullets: out.bullets.map(b => String(b || "").trim().replace(/^[-•*]\s*/, "")).filter(Boolean).slice(0, 4),
      model: out._model || "gemini"
    });
  }

  if (mode === "edit_section") {
    const section = String(body.section || "summary").trim();
    const instruction = String(body.instruction || "").trim().slice(0, 350);
    const jobIdx = Number(body.jobIdx);
    const out = await callBackroomWriterJson(
      env,
      RESUME_LAWS,
      `Current resume JSON:\n${resumeSnapshot}\n\n` +
      `Selected section: "${section}" (jobIdx=${isNaN(jobIdx) ? -1 : jobIdx})\n` +
      `User's edit request: "${instruction}"\n` +
      `Apply the user's exact request cleanly and truthfully. Return JSON ONLY:\n` +
      `{\n` +
      `  "summary": "Updated summary string if editing summary (otherwise empty string)",\n` +
      `  "jobTitle": "Updated job title if editing a job (otherwise empty string)",\n` +
      `  "bullets": ["Updated bullet 1", "Updated bullet 2", "Updated bullet 3"],\n` +
      `  "skills": ["Updated full skills list ONLY if editing skills, otherwise []"],\n` +
      `  "coachNote": "Short 6-12 word confirmation of what changed"\n` +
      `}`,
      0.45
    );
    if (!out || out._failed || out._safetyBlocked) {
      return jsonResp({ ok: false, error: (out && out.reason) || "Offline fallback active" }, 200);
    }
    return jsonResp({
      ok: true,
      summary: String(out.summary || "").trim(),
      jobTitle: String(out.jobTitle || "").trim(),
      bullets: Array.isArray(out.bullets) ? out.bullets.map(b => String(b || "").trim().replace(/^[-•*]\s*/, "")).filter(Boolean).slice(0, 5) : [],
      skills: Array.isArray(out.skills) ? out.skills.map(s => String(s || "").trim()).filter(Boolean).slice(0, 16) : [],
      coachNote: String(out.coachNote || "Polished with AI.").trim().slice(0, 120),
      model: out._model || "gemini"
    });
  }

  if (mode === "cover_note") {
    const jobAd = String(body.jobAd || "").trim().slice(0, 1200);
    const out = await callBackroomWriterJson(
      env,
      RESUME_LAWS,
      `Candidate resume:\n${resumeSnapshot}\n` +
      (jobAd ? `Target job posting:\n"${jobAd}"\n` : "") +
      `Write a short, warm, non-robotic 2-paragraph application email / message (85-130 words total) ready to send to a hiring manager. Mention 1-2 real experiences/skills from their resume, any licenses/availability if listed, and how to reach them. No fake experience, no brackets like [Company Name] unless they pasted a company name.\n` +
      `Return JSON ONLY: { "coverNote": "Full ready-to-send cover message with greeting and sign-off" }`,
      0.55
    );
    if (!out || out._failed || out._safetyBlocked || !out.coverNote) {
      return jsonResp({ ok: false, error: (out && out.reason) || "Offline fallback active" }, 200);
    }
    return jsonResp({ ok: true, coverNote: String(out.coverNote).trim(), model: out._model || "gemini" });
  }

  if (mode === "tailor_job_ad") {
    const jobAd = String(body.jobAd || "").trim().slice(0, 1600);
    const out = await callBackroomWriterJson(
      env,
      RESUME_LAWS,
      `Candidate resume:\n${resumeSnapshot}\n\n` +
      `Pasted Job Ad:\n"${jobAd}"\n\n` +
      `Tailor this candidate's existing resume honestly to match the keywords and priorities in the pasted job ad WITHOUT inventing fake past employers, degrees, or licenses:\n` +
      `- Update roleTarget to match the job ad's title.\n` +
      `- Rewrite summary (2 crisp sentences) directly addressing what the ad asks for.\n` +
      `- Rewrite each existing job's bullets (keep exact same number of jobs in exact same order!) to highlight transferable duties matching the ad.\n` +
      `- Pick 6-8 honest, transferable Core Skills matching the ad.\n` +
      `Return JSON ONLY:\n` +
      `{\n` +
      `  "roleTarget": "Matched role title",\n` +
      `  "summary": "Tailored 2-sentence summary",\n` +
      `  "jobBullets": [ ["Job 0 bullet 1", "Job 0 bullet 2", "Job 0 bullet 3"] ],\n` +
      `  "skills": ["Skill 1", "Skill 2", "Skill 3", "Skill 4", "Skill 5", "Skill 6"],\n` +
      `  "matchNote": "1 crisp sentence explaining which keywords from the job ad were highlighted"\n` +
      `}`,
      0.45
    );
    if (!out || out._failed || out._safetyBlocked) {
      return jsonResp({ ok: false, error: (out && out.reason) || "Could not tailor right now." }, 200);
    }
    return jsonResp({
      ok: true,
      roleTarget: String(out.roleTarget || "").trim(),
      summary: String(out.summary || "").trim(),
      jobBullets: Array.isArray(out.jobBullets) ? out.jobBullets : [],
      skills: Array.isArray(out.skills) ? out.skills.map(s => String(s || "").trim()).filter(Boolean).slice(0, 12) : [],
      matchNote: String(out.matchNote || "Tailored your summary, bullets, and skills to match the job post!").trim(),
      model: out._model || "gemini"
    });
  }

  if (mode === "interview_prep") {
    const jobAd = String(body.jobAd || "").trim().slice(0, 1200);
    const out = await callBackroomWriterJson(
      env,
      RESUME_LAWS,
      `Candidate resume:\n${resumeSnapshot}\n` +
      (jobAd ? `Job posting:\n"${jobAd}"\n` : "") +
      `Give the 3 most likely real-world interview questions a manager will ask for "${resObj.roleTarget || "this job"}", and underneath each question give a short 1-2 sentence talking-point coach answer using THIS candidate's actual experience and skills.\n` +
      `Return JSON ONLY:\n` +
      `{\n` +
      `  "items": [\n` +
      `    { "q": "Question 1", "tip": "How to answer using your real resume" },\n` +
      `    { "q": "Question 2", "tip": "How to answer using your real resume" },\n` +
      `    { "q": "Question 3", "tip": "How to answer using your real resume" }\n` +
      `  ]\n` +
      `}`,
      0.5
    );
    if (!out || out._failed || out._safetyBlocked || !Array.isArray(out.items)) {
      return jsonResp({ ok: false, error: (out && out.reason) || "Offline fallback active" }, 200);
    }
    return jsonResp({ ok: true, items: out.items.slice(0, 3), model: out._model || "gemini" });
  }

  return jsonResp({ ok: false, error: "Unknown resume-writer mode" }, 400);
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
        const ip = request.headers.get("CF-Connecting-IP") || "local";
        const playerKey = String(url.searchParams.get("deviceId") || ip).slice(0, 64);
        const statsMap = await kvRead(env, "modPlayStats", {});
        const st = statsMap[code] || { code, creatorDeviceId: rec.creatorDeviceId || "", gameId: rec.gameId, plays: 0, playedBy: [] };
        if (!Array.isArray(st.playedBy)) st.playedBy = [];
        if (playerKey && st.creatorDeviceId !== playerKey && !st.playedBy.includes(playerKey)) {
          st.playedBy = [playerKey, ...st.playedBy].slice(0, 500);
          st.plays = (Number(st.plays) || 0) + 1;
          statsMap[code] = st;
          await kvWrite(env, "modPlayStats", statsMap);
        }
        return jsonResp({ ok: true, code, gameId: rec.gameId, payload: rec.payload, savedAt: rec.savedAt, plays: Number(st.plays) || 0 });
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
        const ip = request.headers.get("CF-Connecting-IP") || "local";
        const callerKey = String(body.deviceId || (body.payload && body.payload.creatorDeviceId) || ip).slice(0, 64);
        const code = cleanSixDigitCode(body.code || (body.payload && body.payload.twoPlayerCode));

        if (body.action === "record_play") {
          const statsMap = await kvRead(env, "modPlayStats", {});
          const entry = statsMap[code] || { code, creatorDeviceId: "", gameId: String(body.gameId || ""), plays: 0, playedBy: [] };
          if (!Array.isArray(entry.playedBy)) entry.playedBy = [];
          if (entry.creatorDeviceId !== callerKey && !entry.playedBy.includes(callerKey)) {
            entry.playedBy = [callerKey, ...entry.playedBy].slice(0, 500);
            entry.plays = (Number(entry.plays) || 0) + 1;
            statsMap[code] = entry;
            await kvWrite(env, "modPlayStats", statsMap);
          }
          return jsonResp({ ok: true, code, plays: Number(entry.plays) || 0 });
        }

        const gameId = String(body.gameId || (body.payload && body.payload.gameId) || "orbie_invaders").slice(0, 36);
        if (!body.payload || typeof body.payload !== "object") {
          return jsonResp({ ok: false, error: "Missing mod payload" }, 400);
        }
        const record = {
          code,
          gameId,
          creatorDeviceId: callerKey,
          savedAt: Date.now(),
          payload: body.payload
        };
        const persistedKv = await writeStoredMod(env, code, record);

        const statsMap = await kvRead(env, "modPlayStats", {});
        const prevStat = statsMap[code] || { plays: 0, playedBy: [] };
        statsMap[code] = {
          code,
          creatorDeviceId: callerKey,
          gameId,
          title: String((body.payload && (body.payload.customTitle || body.payload.title)) || gameId).slice(0, 48),
          plays: Number(prevStat.plays) || 0,
          playedBy: Array.isArray(prevStat.playedBy) ? prevStat.playedBy : [],
          updatedAt: Date.now()
        };
        await kvWrite(env, "modPlayStats", statsMap);

        return jsonResp({ ok: true, code, gameId, persistedKv, savedAt: record.savedAt, plays: statsMap[code].plays });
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
    // E. TIER 3 HANDMADE BY UNCLE JOSH — "WE TALK FIRST" TICKETS & CREATOR INBOX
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
            return jsonResp({ ok: false, error: "Tell Uncle Josh what custom change(s) you want built!" }, 400);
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

    // 00A. POST /api/homework-quiz — Gemini Speed-Test & Study Prompt Builder (Kids through College!)
    if (url.pathname === "/api/homework-quiz" && request.method === "POST") {
      return handleBackroomHomeworkQuiz(request, env);
    }

    // 00B. POST /api/poster-maker — Filtered AI Room Poster Maker (Uncle Josh's Server-Side Key + 3-Layer Safety Guard)
    if (url.pathname === "/api/poster-maker" && request.method === "POST") {
      return handleBackroomPosterMaker(request, env);
    }

    // 00B2. POST /api/comic-sheet — AI Selfie-to-Dual-Angle Manga/Toon/Rubber-Hose Sheet
    if (url.pathname === "/api/comic-sheet" && request.method === "POST") {
      return handleBackroomComicSheet(request, env);
    }

    // 00C. GET / POST /api/poster-requests — Earned "Handmade by Uncle Josh" Custom Poster Prompts/Letters & Creator Inbox
    if (url.pathname === "/api/poster-requests") {
      return handleBackroomPosterRequests(request, url, env);
    }

    // 00D. GET /api/creator-milestones — Live Book Reads, Filtered Comments & Game Plays Counter for Earned Posters
    if (url.pathname === "/api/creator-milestones" && request.method === "GET") {
      return handleBackroomCreatorMilestones(request, url, env);
    }

    // 0R. POST /api/resume-writer — Gemini + kidsDesk Shared-Key Resume, Job-Ad Tailor & Interview Coach
    if (url.pathname === "/api/resume-writer" && request.method === "POST") {
      return handleBackroomResumeWriter(request, env);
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
      const ip = request.headers.get("CF-Connecting-IP") || "local";
      const callerKey = String(body.deviceId || ip).slice(0, 64);
      const targetId = String(body.bookId || "").trim();
      const pubId = targetId.startsWith("pub_") ? targetId : ("pub_" + targetId);

      if (body.action === "record_read" && targetId) {
        const books = await kvRead(env, "rackBooks", []);
        const list = Array.isArray(books) ? books : [];
        let targetBook = null;
        for (const b of list) {
          if (b && (b.id === targetId || b.id === pubId || b.sourceBookId === targetId)) {
            targetBook = b;
            break;
          }
        }
        if (!targetBook) return jsonResp({ ok: true, recorded: false, reads: 0 });
        if (!Array.isArray(targetBook.readBy)) targetBook.readBy = [];
        // Don't let author inflate their own read count, and deduplicate per reader device
        if (targetBook.deviceId !== callerKey && !targetBook.readBy.includes(callerKey)) {
          targetBook.readBy = [callerKey, ...targetBook.readBy].slice(0, 500);
          targetBook.reads = (Number(targetBook.reads) || 0) + 1;
          await kvWrite(env, "rackBooks", list);
        }
        return jsonResp({
          ok: true,
          reads: Number(targetBook.reads) || 0,
          commentCount: Array.isArray(targetBook.comments) ? targetBook.comments.length : 0
        });
      }

      if (body.action === "add_comment" && targetId) {
        const rawComment = String(body.comment || "").trim().slice(0, 180);
        const readerName = String(body.readerName || "Treehouse Reader").trim().slice(0, 28) || "Treehouse Reader";
        if (rawComment.length < 3) {
          return jsonResp({ ok: false, error: "Write a short comment first (at least 3 characters)." }, 400);
        }
        const safety = runChildSafePromptFilter(readerName, rawComment);
        if (!safety.safe) {
          return jsonResp({ ok: false, blocked: true, error: safety.reason }, 400);
        }
        const books = await kvRead(env, "rackBooks", []);
        const list = Array.isArray(books) ? books : [];
        let targetBook = null;
        for (const b of list) {
          if (b && (b.id === targetId || b.id === pubId || b.sourceBookId === targetId)) {
            targetBook = b;
            break;
          }
        }
        if (!targetBook) return jsonResp({ ok: false, error: "Book not found on live Community Rack." }, 404);
        if (targetBook.deviceId && targetBook.deviceId === callerKey) {
          return jsonResp({ ok: false, error: "Authors can't comment on their own book to farm rewards!" }, 400);
        }
        if (!Array.isArray(targetBook.comments)) targetBook.comments = [];
        const existingIdx = targetBook.comments.findIndex(c => c && c.readerKey === callerKey);
        const cleanEntry = {
          id: "cmt_" + Date.now().toString(36),
          readerKey: callerKey,
          readerName: scrubYouthPiiAndDob(readerName),
          text: scrubYouthPiiAndDob(rawComment),
          at: Date.now()
        };
        if (existingIdx !== -1) {
          targetBook.comments[existingIdx] = cleanEntry;
        } else {
          targetBook.comments = [cleanEntry, ...targetBook.comments].slice(0, 120);
        }
        await kvWrite(env, "rackBooks", list);
        return jsonResp({
          ok: true,
          reads: Number(targetBook.reads) || 0,
          comments: targetBook.comments.map(c => ({ id: c.id, readerName: c.readerName, text: c.text, at: c.at }))
        });
      }

      if (body.action === "delete" && body.bookId) {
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
        const prevBook = (Array.isArray(books) ? books : []).find(b => b && b.id === pubBook.id);
        pubBook.reads = prevBook ? (Number(prevBook.reads) || 0) : 0;
        pubBook.readBy = (prevBook && Array.isArray(prevBook.readBy)) ? prevBook.readBy : [];
        pubBook.comments = (prevBook && Array.isArray(prevBook.comments)) ? prevBook.comments : [];
        const updatedBooks = [pubBook, ...(Array.isArray(books) ? books : []).filter(b => b && b.id !== pubBook.id)].slice(0, 150);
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

    // 3. GET / POST /api/review-queue — Uncle Josh's Creator Moderation Inbox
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

    // Static Asset Passthrough (maps "/" -> "/index.html" under html_handling:"none" and guarantees text/html on 200 OK)
    if (env && env.ASSETS) {
      let assetReq = request;
      let effectiveHtmlPath = url.pathname;
      if (url.pathname === "/") {
        effectiveHtmlPath = "/index.html";
        assetReq = new Request(new URL("/index.html", url.origin).toString(), { method: request.method, headers: request.headers });
      }
      let res = await env.ASSETS.fetch(assetReq);
      if (res && res.status === 404 && url.pathname !== "/" && !url.pathname.includes(".")) {
        const cleanBase = url.pathname.replace(/\/+$/, "");
        if (cleanBase) {
          const tryHtml = await env.ASSETS.fetch(new Request(new URL(cleanBase + ".html", url.origin).toString(), { method: request.method, headers: request.headers }));
          if (tryHtml && tryHtml.status !== 404) {
            res = tryHtml;
            effectiveHtmlPath = cleanBase + ".html";
          } else {
            const tryIdx = await env.ASSETS.fetch(new Request(new URL(cleanBase + "/index.html", url.origin).toString(), { method: request.method, headers: request.headers }));
            if (tryIdx && tryIdx.status !== 404) {
              res = tryIdx;
              effectiveHtmlPath = cleanBase + "/index.html";
            }
          }
        }
      }
      if (res && [301, 302, 307, 308].includes(res.status)) {
        const loc = res.headers.get("Location");
        if (loc) {
          const nextUrl = new URL(loc, url.origin);
          if (nextUrl.origin === url.origin) {
            const nextPath = nextUrl.pathname === "/" ? "/index.html" : nextUrl.pathname;
            effectiveHtmlPath = nextPath;
            res = await env.ASSETS.fetch(new Request(new URL(nextPath, url.origin).toString(), { method: request.method, headers: request.headers }));
          }
        }
      }
      if ((url.pathname === "/" || url.pathname === "/index.html") && res && res.ok) {
        let htmlTxt = await res.text();
        if (htmlTxt.indexOf('property="og:title"') === -1) {
          const ogTags =
            '\n<meta property="og:title" content="backRoom — Teen Creative Treehouse, Comic Studios &amp; Real-Life Fix-It Guides">' +
            '\n<meta property="og:description" content="30 step-by-step skate, bike, car, and home fix-it walkthroughs, posable manga &amp; 1930s ink comic studios, microscope lab, and book builders. Free in your browser, zero ads.">' +
            '\n<meta property="og:image" content="https://backroom.alongwithyou.app/icon-512.png">' +
            '\n<meta property="og:url" content="https://backroom.alongwithyou.app/">' +
            '\n<meta property="og:type" content="website">' +
            '\n<meta name="twitter:card" content="summary">' +
            '\n<meta name="description" content="30 step-by-step skate, bike, car, and home fix-it walkthroughs, posable manga &amp; 1930s ink comic studios, microscope lab, and book builders. Free in your browser, zero ads.">';
          htmlTxt = htmlTxt.replace("<head>", "<head>" + ogTags);
        }
        const headers = new Headers(res.headers);
        headers.delete("Content-Length");
        headers.set("Content-Type", "text/html; charset=utf-8");
        headers.set("Cache-Control", "public, max-age=0, must-revalidate");
        headers.set("Permissions-Policy", "camera=(self), microphone=(self), gyroscope=(self), accelerometer=(self), autoplay=(self), fullscreen=(self), clipboard-write=(self)");
        return new Response(htmlTxt, { status: 200, headers });
      }
      if (effectiveHtmlPath.endsWith(".html") || url.pathname.endsWith(".js")) {
        const headers = new Headers(res.headers);
        headers.set("Cache-Control", "public, max-age=0, must-revalidate");
        headers.set("Permissions-Policy", "camera=(self), microphone=(self), gyroscope=(self), accelerometer=(self), autoplay=(self), fullscreen=(self), clipboard-write=(self)");
        if (res.ok && effectiveHtmlPath.endsWith(".html")) {
          headers.delete("Content-Length");
          headers.set("Content-Type", "text/html; charset=utf-8");
          let modHtml = await res.text();
          // 1. Replace any dark-blue theme-color with warm walnut #18110b strictly before the first <script>
          const firstScriptIdx = modHtml.toLowerCase().indexOf("<script");
          const headOpenIdx = modHtml.toLowerCase().indexOf("<head>");
          if (/name=["']theme-color["']/i.test(firstScriptIdx !== -1 ? modHtml.slice(0, firstScriptIdx) : modHtml)) {
            modHtml = modHtml.replace(/(<meta[^>]*name=["']theme-color["'][^>]*content=["'])#[0-9a-fA-F]{3,8}(["'][^>]*>)/i, "$1#18110b$2");
          } else if (headOpenIdx !== -1 && (firstScriptIdx === -1 || headOpenIdx < firstScriptIdx)) {
            modHtml = modHtml.slice(0, headOpenIdx + 6) + '\n<meta name="theme-color" content="#18110b">' + modHtml.slice(headOpenIdx + 6);
          }
          // 2. Inject Universal Back-Button Guard strictly at the FINAL closing </body> AFTER all </script> blocks
          //    (NEVER inside a <script> template string like mission_book_studio.html's HTML exporter!)
          const lowerHtml = modHtml.toLowerCase();
          const lastBodyIdx = lowerHtml.lastIndexOf("</body>");
          const lastScriptCloseIdx = lowerHtml.lastIndexOf("</script>");
          if (modHtml.indexOf("br-edge-back-guard") === -1 && lastBodyIdx !== -1 && lastBodyIdx > lastScriptCloseIdx) {
            const edgeGuard = `<script id="br-edge-back-guard">
(function(){
  var inFrame = false;
  try { inFrame = (window.self !== window.top); } catch(_e) { inFrame = true; }
  function goBackToRoom(ev){
    if (ev) { ev.preventDefault(); ev.stopPropagation(); }
    if (inFrame) {
      try { window.parent.postMessage({ type: 'BACKROOM_CLOSE_APP' }, '*'); } catch(_e){}
      try { if (window.parent && typeof window.parent.closeBackroomApp === 'function') window.parent.closeBackroomApp(); } catch(_e){}
    } else {
      window.location.href = './';
    }
  }
  // Unhide ⚡ Manga style button in toon_ink_studio & bridge cleanly to manga_maker!
  var animeBtn = document.getElementById('btnStyleAnime');
  if (animeBtn && /toon_ink_studio/i.test(location.pathname)) {
    animeBtn.style.display = '';
    animeBtn.textContent = '⚡ Manga';
    animeBtn.onclick = function(ev){
      if (ev) { ev.preventDefault(); ev.stopPropagation(); }
      if (inFrame) {
        try { window.parent.postMessage({ type: 'BACKROOM_OPEN_APP', appId: 'manga_maker' }, '*'); return; } catch(_e){}
      }
      window.location.href = './manga_maker.html';
    };
  }
  // Ensure existing data-br-back / #brBackToRoomBtn / #backBtn links close iframe cleanly instead of nesting index.html
  document.querySelectorAll('[data-br-back], a[href="index.html"]').forEach(function(a){
    a.addEventListener('click', goBackToRoom);
  });
  function hasNativeVisibleBack(){
    var sel = '#brBackToRoomBtn, #backBtn, #obs-back-btn, #exitRoomBtn, #btn-room-back, [data-br-back], a[href="index.html"]';
    var list = document.querySelectorAll(sel);
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.15) continue;
      var r = el.getBoundingClientRect();
      if (r.width >= 20 && r.height >= 18 && r.bottom > 4 && r.top < 140 && r.right > 4 && r.left < 220) return true;
    }
    var btns = document.querySelectorAll('button, a');
    for (var j = 0; j < btns.length; j++) {
      var b = btns[j];
      if (b.id === 'br-edge-back-btn') continue;
      var t = (b.textContent || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
      if (!/(←|‹|\\bback\\b|\\broom\\b|\\btreehouse\\b|\\bexit\\b)/i.test(t)) continue;
      var cs2 = window.getComputedStyle(b);
      if (cs2.display === 'none' || cs2.visibility === 'hidden' || parseFloat(cs2.opacity) < 0.15) continue;
      var r2 = b.getBoundingClientRect();
      if (r2.width >= 20 && r2.height >= 18 && r2.top >= -4 && r2.top < 130 && r2.left >= -4 && r2.left < 200) return true;
    }
    return false;
  }
  var pill = document.createElement('button');
  pill.id = 'br-edge-back-btn';
  pill.type = 'button';
  pill.textContent = '← Room';
  pill.setAttribute('aria-label', 'Back to Treehouse');
  pill.style.cssText = 'position:fixed;top:max(10px,env(safe-area-inset-top,10px));left:10px;z-index:2147483644;height:36px;padding:0 12px;border-radius:999px;border:1.5px solid rgba(251,191,36,0.72);background:rgba(24,17,11,0.94);color:#fef3c7;font:800 13px/1 -apple-system,BlinkMacSystemFont,sans-serif;display:none;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 6px 16px rgba(0,0,0,0.6);';
  pill.addEventListener('click', goBackToRoom);
  document.body.appendChild(pill);
  function syncBackPill(){
    // When inside index.html iframe, parent #br-host-back already watches child visibility;
    // when opened standalone (or if parent host back isn't active), show #br-edge-back-btn whenever no native back is visible!
    if (inFrame) {
      pill.style.display = 'none';
      return;
    }
    pill.style.display = hasNativeVisibleBack() ? 'none' : 'inline-flex';
  }
  syncBackPill();
  setInterval(syncBackPill, 450);
  window.addEventListener('resize', syncBackPill);
})();
<\/script>`;
            modHtml = modHtml.slice(0, lastBodyIdx) + edgeGuard + "\n" + modHtml.slice(lastBodyIdx);
          }
          return new Response(modHtml, { status: res.status, statusText: res.statusText, headers });
        }
        if (res.ok && url.pathname.endsWith(".js")) {
          headers.set("Content-Type", "application/javascript; charset=utf-8");
        }
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      }
      return res;
    }

    return new Response("backRoom Worker Active", { status: 200 });
  }
};
