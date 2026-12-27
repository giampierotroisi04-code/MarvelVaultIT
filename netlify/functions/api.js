import { getStore } from "@netlify/blobs";
import { getBucket, takeOps } from "../../worker/blobs-shim.js";
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { parseLink, buildLink, BOT_USERNAME } from "../../src/lib/util.js";
import { runAnniversaries } from "../../src/lib/anniv.js";

export const config = { path: "/api/*" };

// Legge le variabili d'ambiente (Netlify.env o process.env) e toglie spazi/a capo invisibili
for (const k of ["BOT_TOKEN", "OLD_BOT_TOKEN", "WEBHOOK_SECRET", "ADMIN_IDS", "BOT_USERNAME", "SITE_URL", "REQUIRED_CHANNEL", "TMDB_API_KEY", "PROTECT_CONTENT", "MAX_SENDS_PER_MIN"]) {
  let v;
  try { v = globalThis.Netlify?.env?.get(k); } catch {}
  v = v ?? process.env[k];
  if (v) process.env[k] = String(v).trim();
}

let SITE = "";
const store = () => getStore({ name: "vault", consistency: "strong" });
const json = (d, s = 200) =>
  new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json" } });
const uid = () => crypto.randomBytes(5).toString("hex");
// ---------- Monitor limiti R2 (piano gratuito: 10 GB, 1M scritture/mese, 10M letture/mese) + alert Telegram agli admin ----------
const romeDay = (t = Date.now()) => new Date(t).toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" });
const r2 = (n) => Math.round(n * 100) / 100;
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const R2_LIMITS = () => ({
  gb: num(process.env.R2_LIMIT_GB, 10),            // storage
  a: num(process.env.R2_LIMIT_A, 1_000_000),       // Class A al mese (put, list)
  b: num(process.env.R2_LIMIT_B, 10_000_000),      // Class B al mese (get)
});
const WARN_AT = [80, 95]; // soglie % per l'alert
const emptyMonth = () => ({ a: 0, b: 0, req: 0, days: {}, alerts: {} });

// Controlla le soglie: restituisce i messaggi nuovi (uno per soglia, una sola volta al mese) e li segna in d.alerts
function newR2Alerts(d, st) {
  const L = R2_LIMITS(), out = [];
  const checks = [
    ["a", "scritture (Class A)", d.a, L.a, (v) => Math.round(v).toLocaleString("it-IT")],
    ["b", "letture (Class B)", d.b, L.b, (v) => Math.round(v).toLocaleString("it-IT")],
    ["s", "spazio occupato", (st?.bytes || 0) / 1073741824, L.gb, (v) => r2(v) + " GB"],
  ];
  for (const [k, label, used, max, f] of checks) {
    const p = (used / max) * 100;
    for (const w of WARN_AT) {
      if (p >= w && !d.alerts[k + w]) {
        d.alerts[k + w] = true;
        out.push(`${w >= 95 ? "🚨" : "⚠️"} R2: ${label} al ${Math.floor(p)}% del limite gratuito (${f(used)} su ${f(max)}).`);
      }
    }
  }
  return out;
}
async function r2Notify(msgs) {
  if (!msgs.length || !process.env.BOT_TOKEN) return;
  for (const id of admins()) await tg("sendMessage", { chat_id: id, text: msgs.join("\n\n") }).catch(() => {});
}

// Chiamato a fine di ogni richiesta: salva le operazioni R2 fatte e manda l'alert se serve
async function meterTrack(req, res) {
  const [a, b] = new URL(req.url).pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  if (a === "admin" && b === "meter") return; // il monitor non conta se stesso
  const o = takeOps();
  const day = romeDay(), key = "meter:r2:" + day.slice(0, 7);
  const d = (await store().get(key, { type: "json" }).catch(() => null)) || emptyMonth();
  d.a += o.a; d.b += o.b; d.req++;
  const x = (d.days[day.slice(8)] ||= { a: 0, b: 0, req: 0, opens: 0 });
  x.a += o.a; x.b += o.b; x.req++;
  if (a === "catalog") x.opens++;
  const st = await store().get("meter:r2:storage", { type: "json" }).catch(() => null);
  const msgs = newR2Alerts(d, st);
  await store().setJSON(key, d);
  await r2Notify(msgs);
}

// Ricalcola lo spazio occupato nel bucket (cron giornaliero + pulsante nel pannello admin)
export async function r2StorageScan() {
  const bk = getBucket();
  let cursor, bytes = 0, objects = 0;
  do {
    const r = await bk.list({ cursor, limit: 1000 });
    for (const ob of r.objects) { bytes += ob.size; objects++; }
    cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);
  const st = { bytes, objects, at: Date.now() };
  const key = "meter:r2:" + romeDay().slice(0, 7);
  const d = (await store().get(key, { type: "json" }).catch(() => null)) || emptyMonth();
  const msgs = newR2Alerts(d, st);
  await store().setJSON("meter:r2:storage", st);
  await store().setJSON(key, d);
  await r2Notify(msgs);
  return st;
}
const admins = () => (process.env.ADMIN_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);

// ---------- Auth: validazione initData di Telegram ----------
function checkInitData(initData) {
  if (!initData || !process.env.BOT_TOKEN) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  p.delete("hash");
  const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(process.env.BOT_TOKEN).digest();
  const calc = crypto.createHmac("sha256", secret).update(str).digest("hex");
  if (calc !== hash) return null;
  if (Date.now() / 1000 - Number(p.get("auth_date")) > 86400) return null;
  try { return JSON.parse(p.get("user")); } catch { return null; }
}

// ---------- Telegram ----------
const wrapLast = new Map(); // anti-abuso invio foto Wrapped (in memoria, best effort)
const tg = (method, body, token = process.env.BOT_TOKEN) =>
  fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => r.json());

const flat = (m) =>
  [...(m.seasons || [])].sort((a, b) => a.number - b.number)
    .flatMap((s) => [...s.episodes].sort((a, b) => a.number - b.number))
    .filter((e) => e.visible !== false && e.source);

function keyboard(m, ep) {
  const rows = [];
  if (m.type === "series" && ep) rows.push([{ text: L("⏭ Prossimo episodio", "⏭ Next episode"), callback_data: `n:${m.id}:${ep.id}` }]);
  rows.push([{ text: L("📋 Catalogo", "📋 Catalog"), web_app: { url: SITE } }]);
  return { inline_keyboard: rows };
}

// Didascalia: NOME (+ titolo episodio se serie), riga vuota, firma del canale
const TAIL = "\n\n\u{1F9B8}\u{1F3FB}\u200D\u2642\uFE0F @MarvelStreamingBot\n#\uFE0F\u20E3 #MarvelStudios #Marvel";
function captionFor(m, ep) {
  let head = m.title || "";
  if (ep) {
    const seasons = m.seasons || [];
    const season = seasons.find((s) => s.episodes.some((e) => e.id === ep.id));
    // stagione mostrata solo se la serie ne ha più di una
    const num = seasons.length > 1 && season ? `S${season.number} · E${ep.number}` : `E${ep.number}`;
    const t = (ep.title || "").trim();
    head = `${m.title} - ${num}${t ? " · " + t : ""}`;
  }
  return head.slice(0, 1024 - TAIL.length) + TAIL;
}

// copyMessage: il bot (admin del canale) copia il video nella chat dell'utente
function sendVideo(chatId, m, ep) {
  const src = ep ? ep.source : m.source;
  if (!src?.messageId) return Promise.resolve({ ok: false, description: "Nessun link collegato" });
  return tg("copyMessage", {
    chat_id: chatId,
    from_chat_id: src.channelId,
    message_id: src.messageId,
    caption: captionFor(m, ep),
    protect_content: process.env.PROTECT_CONTENT === "true",
    reply_markup: keyboard(m, ep),
  }).then(async (r) => {
    // post cancellato dal canale: avvisa gli admin (al massimo una volta ogni ora per video)
    if (!r.ok && /message to copy not found|MESSAGE_ID_INVALID/i.test(r.description || "")) {
      const k = `${src.channelId}:${src.messageId}`, now = Date.now();
      if (!(brokenSeen.get(k) > now - 3600e3)) {
        brokenSeen.set(k, now);
        const season = ep && (m.seasons || []).find((x) => x.episodes.some((e) => e.id === ep.id));
        await notifyAdmins(`⚠️ Link rotto: il post è stato cancellato dal canale.\n${m.title}${ep ? ` · S${season?.number} E${ep.number}` : ""}`);
      }
    }
    return r;
  });
}
const brokenSeen = new Map();

// ---------- Rate limit (best effort, in memoria) ----------
const hits = new Map();
function limited(id) {
  const now = Date.now(), max = Number(process.env.MAX_SENDS_PER_MIN || 6);
  const arr = (hits.get(id) || []).filter((t) => now - t < 60000);
  if (arr.length >= max) return true;
  arr.push(now); hits.set(id, arr);
  return false;
}

// ---------- Database (Cloudflare R2, via worker/blobs-shim.js) ----------
// Catalogo per lingua: l'italiano resta "catalog" (invariato), l'inglese è un archivio a parte, "catalog-en".
// La lingua della richiesta viaggia in un contesto (AsyncLocalStorage), così tutte le funzioni che usano getDb/saveDb funzionano per entrambe.
const als = new AsyncLocalStorage();
const curLang = () => als.getStore()?.lang || "it";
const dbKey = () => (curLang() === "en" ? "catalog-en" : "catalog");
const getDb = async () => (await store().get(dbKey(), { type: "json" })) || { media: [], categories: [] };
const saveDb = (db) => store().setJSON(dbKey(), db);
// Interruttore "versione inglese": off (nessuno) · admin (solo admin) · all (tutti). Sta in un file suo, sempre lo stesso per le due lingue.
const getLangFlag = async () => (await store().get("lang:flag", { type: "json" }).catch(() => null))?.value || "off";
const L = (it, en) => (curLang() === "en" ? en : it); // testo per lingua (bot, messaggi)
const TM = () => (curLang() === "en" ? "en-US" : "it-IT"); // lingua dei dati TMDB
// lingua scelta da un utente (per il bot): italiano se la funzione non è attiva per lui
const userLang = async (uid) => {
  if (!langOn(await getLangFlag(), admins().includes(String(uid)))) return "it";
  return (await getUser(uid))?.lang === "en" ? "en" : "it";
};
const langOn = (flag, isAdmin) => flag === "all" || (flag === "admin" && isAdmin);
const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" });
const toDay = (ts) => new Date(ts).toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" });
const who = (u) => (u.username ? "@" + u.username : u.first_name || u.name || "utente");
const getStats = async () => (await store().get("stats", { type: "json" })) || { users: {}, days: {}, media: {} };
const saveStats = (s) => store().setJSON("stats", s);
const getInbox = async () => (await store().get("inbox", { type: "json" })) || { requests: [], reports: [] };
const saveInbox = (i) => store().setJSON("inbox", i);
const getFeed = async () => (await store().get("feed", { type: "json" })) || {};
// quanti contenuti guardabili ha un titolo adesso (0 se nascosto)
const playable = (m) => (m.visible === false ? 0 : m.type === "series"
  ? (m.seasons || []).reduce((n, s) => n + (s.episodes || []).filter((e) => e.visible !== false && e.source).length, 0)
  : (m.source ? 1 : 0));

// Notifiche in-app (nessun messaggio privato): calcolate quando l'utente apre l'app.
// 1) nuovi titoli, 2) titoli in lista che sono arrivati o hanno nuovi episodi, 3) richieste/segnalazioni risolte.
async function syncNotifs(userId, db) {
  const u = await getUser(userId), now = Date.now();
  const [inbox, feed] = await Promise.all([getInbox(), getFeed()]);
  let dirty = false, feedDirty = false;
  const first = !u.ninit; // primo avvio: si fissa la situazione attuale senza generare notifiche
  const add = (n) => { u.notifs = [{ id: uid(), at: now, ...n }, ...(u.notifs || [])]; dirty = true; };
  const nf = (k) => u.settings?.[k] !== false; // notifiche scelte in Impostazioni (default: tutte attive)

  // i titoli "in arrivo" (finché non hanno un video) non contano come nuovi: lo diventano quando escono
  const vis = db.media.filter((m) => m.visible !== false && !(m.soon && playable(m) === 0));
  if (!feed.shown) { feed.shown = Object.fromEntries(vis.map((m) => [m.id, 0])); feedDirty = true; }
  else for (const m of vis) if (!(m.id in feed.shown)) { feed.shown[m.id] = now; feedDirty = true; }
  if (first) u.nlast = now;
  else {
    const fresh = vis.filter((m) => (feed.shown[m.id] || 0) > (u.nlast || 0) && !(u.watchlist || []).includes(m.id)); // chi lo ha in Lista riceve già "è arrivato"
    if (fresh.length) { if (nf("notifNew")) add({ type: "new", ids: fresh.slice(0, 8).map((m) => m.id), n: fresh.length }); u.nlast = now; }
  }

  u.nbase = u.nbase || {};
  for (const id of u.watchlist || []) {
    const m = db.media.find((x) => x.id === id);
    if (!m) continue;
    const cur = playable(m);
    if (!(id in u.nbase)) { u.nbase[id] = cur; dirty = true; continue; }
    if (cur > u.nbase[id] && nf("notifList")) add({ type: "arrived", mediaId: id, n: cur - u.nbase[id], fresh: u.nbase[id] === 0 });
    if (cur !== u.nbase[id]) { u.nbase[id] = cur; dirty = true; }
  }

  u.ndone = u.ndone || [];
  const mine = [...inbox.requests.map((r) => ({ ...r, k: "request" })), ...inbox.reports.map((r) => ({ ...r, k: "report" }))].filter((r) => r.userId === userId && r.status === "done");
  for (const r of mine) {
    if (u.ndone.includes(r.id)) continue;
    u.ndone.push(r.id); dirty = true;
    if (!first && nf(r.k === "request" ? "notifRequest" : "notifReport")) add(r.k === "request" ? { type: "request", text: r.text } : { type: "report", title: r.title, episodeLabel: r.episodeLabel || "" });
  }
  u.ndone = u.ndone.slice(-300);

  if (first) { u.ninit = true; dirty = true; }
  const keep = (u.notifs || []).filter((n) => n.at > now - 30 * 864e5).slice(0, 40);
  if (keep.length !== (u.notifs || []).length) { u.notifs = keep; dirty = true; }
  if (feedDirty) await store().setJSON("feed", feed).catch(() => {});
  if (dirty) await store().setJSON(`user:${userId}`, u).catch(() => {});
  return u;
}
// id dei titoli più guardati negli ultimi 7 giorni (solo visioni reali, admin esclusi), dal più visto
const trendingIds = async (st0) => {
  const st = st0 || (await getStats()), now = Date.now();
  const days = Array.from({ length: 7 }, (_, i) => toDay(now - i * 864e5));
  return Object.entries(st.media)
    .map(([id, x]) => [id, days.reduce((n, d) => n + (x.w?.[d] || 0), 0)])
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([id]) => id);
};
const REASONS = { no_play: "Il video non parte", audio: "Audio o sottotitoli", quality: "Qualità scadente", wrong: "Contenuto sbagliato", other: "Altro" };

const notifyAdmins = (text) =>
  Promise.all(admins().map((id) =>
    tg("sendMessage", { chat_id: id, text, reply_markup: { inline_keyboard: [[{ text: "Apri pannello admin", web_app: { url: SITE + "/?admin=1" } }]] } }).catch(() => {})));

// ---------- Iscrizione obbligatoria al canale ----------
const subCache = new Map();
// fresh = chiede a Telegram senza usare la cache (apertura app e invio video: chi esce dal canale viene fermato subito)
async function isSubscribed(userId, fresh = false) {
  const ch = process.env.REQUIRED_CHANNEL;
  if (!ch) return { ok: true };
  const c = subCache.get(userId);
  if (!fresh && c && Date.now() - c.t < 5 * 60000) return { ok: true };
  const r = await tg("getChatMember", { chat_id: ch, user_id: userId });
  if (!r.ok) { console.warn("getChatMember:", r.description); return { ok: true, error: r.description }; } // se il controllo non funziona, non blocca nessuno
  const st = r.result.status;
  const ok = ["member", "administrator", "creator"].includes(st) || (st === "restricted" && r.result.is_member);
  if (ok) subCache.set(userId, { t: Date.now() });
  else subCache.delete(userId);
  return { ok };
}

// ---------- Statistiche ----------
async function touch(user) {
  const st = await getStats(), now = Date.now(), u = st.users[user.id];
  if (u && now - u.l < 30 * 60000) return;
  st.users[user.id] = { n: user.first_name || "", u: user.username || "", f: u?.f || now, l: now, s: u?.s || 0 };
  await saveStats(st);
}
async function recordSend(user, m) {
  const st = await getStats(), now = Date.now(), d = today();
  const u = st.users[user.id] || { n: user.first_name || "", u: user.username || "", f: now, l: now, s: 0 };
  u.s++; u.l = now; st.users[user.id] = u;
  st.days[d] = { s: (st.days[d]?.s || 0) + 1 };
  const mm = st.media[m.id] || { t: m.title, s: 0 };
  mm.t = m.title; mm.s++; mm.l = now; st.media[m.id] = mm;
  // visioni per giorno (ultimi 14 giorni) per la classifica "più visti degli ultimi 7 giorni"
  mm.w = mm.w || {}; mm.w[d] = (mm.w[d] || 0) + 1;
  Object.keys(mm.w).sort().slice(0, -14).forEach((k) => delete mm.w[k]);
  Object.keys(st.days).sort().slice(0, -90).forEach((k) => delete st.days[k]);
  await saveStats(st);
}

const getUser = async (id) => (await store().get(`user:${id}`, { type: "json" })) || { watchlist: [], watched: [], recent: [], ratings: {}, plays: {}, days: [], settings: {} };

const pub = (m) => ({
  ...m,
  source: undefined,
  hasVideo: !!m.source,
  seasons: (m.seasons || []).map((s) => ({
    ...s,
    episodes: s.episodes.filter((e) => e.visible !== false).map((e) => ({ ...e, source: undefined, hasVideo: !!e.source })),
  })),
});

// Player integrato (beta): l'indirizzo del video esce solo per chi ha il permesso (spento / solo admin / tutti)
const playerView = (m, isAdmin) => {
  const p = m.player;
  if (m.type !== "movie" || !p || !/^https:\/\//.test(p.url || "")) return undefined;
  return p.mode === "all" || (p.mode === "admin" && isAdmin) ? { url: p.url } : undefined;
};

function deleteCategory(db, id, mode) {
  const cat = db.categories.find((c) => c.id === id);
  if (!cat) return;
  const removed = new Set([id]);
  if (mode === "cascade") {
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of db.categories)
        if (c.parentId && removed.has(c.parentId) && !removed.has(c.id)) { removed.add(c.id); grew = true; }
    }
  } else {
    db.categories.forEach((c) => { if (c.parentId === id) c.parentId = cat.parentId || null; });
  }
  db.categories = db.categories.filter((c) => !removed.has(c.id));
  // I contenuti NON vengono mai cancellati: passano alla categoria superiore (o restano senza categoria)
  db.media.forEach((m) => {
    m.categoryIds = [...new Set((m.categoryIds || [])
      .map((x) => (removed.has(x) ? (mode === "keep" ? cat.parentId : null) : x))
      .filter(Boolean))];
  });
}


// ---------- Collegamento automatico dei post del canale ----------
const norm = (t = "") => " " + String(t).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " e ").replace(/[^a-z0-9]+/g, " ").trim() + " ";
// versione del titolo senza il prefisso "Marvel's" (su TMDB molte serie sono "Marvel's Jessica Jones", nelle didascalie "Jessica Jones")
const core = (t) => " " + norm(t).trim().replace(/^marvel s /, "").replace(/^marvel /, "") + " ";
const titleKey = (m, nt) => [norm(m.title), core(m.title)].filter((k) => k.trim().length >= 2 && nt.includes(k)).sort((a, b) => b.length - a.length)[0];
const NOISE = new Set(["ita", "italiano", "eng", "sub", "hd", "fullhd", "uhd", "4k", "hdr", "web", "dl", "webdl", "bluray", "bdrip", "mkv", "mp4", "avi", "dvdrip", "h264", "h265", "x264", "x265", "hevc", "aac", "ac3", "stagione", "episodio", "ep", "puntata", "film", "serie", "di", "il", "la", "e", "the", "season", "episode", "titolo", "completo", "completa", "originale", "hdtv", "dub", "dubbed", "nuovo", "nuova", "stag"]);
const getPending = async () => { const d = (await store().get("autolink", { type: "json" })) || {}; return { items: d.items || [], recent: d.recent || [] }; };
const savePending = (p) => store().setJSON("autolink", { items: p.items.slice(-200), recent: (p.recent || []).slice(-15) });

// Cerca stagione/episodio nel testo: S2E3, 2x03, "stagione 2 episodio 3", "ep 3", "E3"
function parseSE(raw) {
  const t = String(raw).toLowerCase();
  let m = t.match(/\bs(\d{1,2})\s*[ ._-]?\s*e(\d{1,3})\b/) || t.match(/\b(\d{1,2})x(\d{1,3})\b/)
    || t.match(/stagione\s*(\d{1,2})\D{1,12}?episodio\s*(\d{1,3})/);
  if (m) return { season: +m[1], ep: +m[2] };
  m = t.match(/\b(?:episodio|ep|puntata)\.?\s*(\d{1,3})\b/) || t.match(/\be(\d{1,3})\b/);
  const sm = t.match(/\bstagione\s*(\d{1,2})\b/) || t.match(/\bs(\d{1,2})\b/);
  return { season: sm ? +sm[1] : null, ep: m ? +m[1] : null };
}

// Parole "in più" nella riga del titolo (esclusi S/E, anni, qualità, rumore). Se ci sono, il titolo trovato potrebbe essere
// solo l'inizio di un altro titolo (es. "Thor" dentro "Thor Ragnarok") e il collegamento non è più sicuro.
function leftover(text, k, extra = new Set()) {
  const line = String(text).split("\n").find((l) => norm(l).includes(k)) || "";
  const clean = line.toLowerCase()
    .replace(/\bs\d{1,2}\s*[ ._-]?\s*e\d{1,3}\b/g, " ").replace(/\b\d{1,2}x\d{1,3}\b/g, " ")
    .replace(/\b(?:stagione|season|stag|s)\.?\s*\d{1,2}\b/g, " ").replace(/\b(?:episodio|episode|ep|puntata|e)\.?\s*\d{1,3}\b/g, " ");
  return norm(clean).replace(k, " ").split(" ").filter((w) => w && !NOISE.has(w) && !extra.has(w) && !/^(19|20)\d\d$/.test(w) && !/^\d{3,4}p$/.test(w) && !/^(480|576|720|1080|2160)$/.test(w));
}

// Ritorna { sure, mediaId, episodeId, label, reason }. "sure" = collegamento automatico.
function matchPostRaw(db, text) {
  const nt = norm(text), se = parseSE(text);
  const cands = db.media.map((m) => ({ m, k: titleKey(m, nt) })).filter((c) => c.k);
  if (!cands.length) return { sure: false, noTitle: true, reason: "Nessun titolo riconosciuto" };
  const best = Math.max(...cands.map((c) => c.k.length));
  const top = cands.filter((c) => c.k.length === best);
  if (top.length > 1) return { sure: false, mediaId: top[0].m.id, reason: "Più titoli compatibili" };
  const { m, k } = top[0];
  const rest = nt.replace(k, " ").split(" ").filter(Boolean);
  const label = (ep, sn) => (ep ? `${m.title} · S${sn.number} E${ep.number}${ep.title ? " · " + ep.title : ""}` : m.title);

  if (m.type !== "series") {
    if (m.source?.messageId) return { sure: false, mediaId: m.id, label: m.title, reason: "Questo film ha già un video collegato" };
    return { sure: true, mediaId: m.id, label: m.title };
  }

  const seasons = m.seasons || [];
  const sn = se.season != null ? seasons.find((x) => x.number === se.season) : seasons.length === 1 ? seasons[0] : null;
  let ep = null, byTitle = null;
  const inSeasons = sn ? [sn] : seasons;
  const titled = inSeasons.flatMap((x) => x.episodes.map((e) => ({ e, x }))).filter(({ e }) => norm(e.title).trim().length >= 3 && nt.includes(norm(e.title)));
  if (titled.length === 1) byTitle = titled[0];
  if (sn && se.ep != null) ep = sn.episodes.find((e) => e.number === se.ep);
  if (ep && byTitle && byTitle.e.id !== ep.id) return { sure: false, mediaId: m.id, episodeId: ep.id, label: label(ep, sn), reason: "Numero e titolo dell'episodio non coincidono" };
  if (!ep && byTitle) { ep = byTitle.e; return fin(byTitle.x); }
  if (!ep) {
    const seasonNum = se.season ?? (seasons.length === 1 ? seasons[0].number : null);
    if (se.ep != null && seasonNum != null) return { sure: false, mediaId: m.id, create: { season: seasonNum, ep: se.ep }, reason: "Episodio non ancora nel catalogo" };
    return { sure: false, mediaId: m.id, reason: "Episodio non identificato" };
  }
  return fin(sn);
  function fin(season) {
    const r = { mediaId: m.id, episodeId: ep.id, label: label(ep, season) };
    if (ep.source?.messageId) return { ...r, sure: false, reason: "Questo episodio ha già un video collegato" };
    return { ...r, sure: true };
  }
}

async function tmdbSeasonEps(id, n) {
  const key = process.env.TMDB_API_KEY;
  if (!key || !id) return null;
  const get = (l) => fetch(`https://api.themoviedb.org/3/tv/${encodeURIComponent(id)}/season/${encodeURIComponent(n)}?api_key=${key}&language=${l}`).then((x) => x.json()).catch(() => ({}));
  // Catalogo italiano: dati in italiano, con ripiego sull'inglese se manca qualcosa.
  // Catalogo inglese: solo dati in inglese (mai ripiego sull'italiano).
  const isEn = curLang() === "en";
  const [main, alt] = await Promise.all([get(isEn ? "en-US" : "it-IT"), isEn ? Promise.resolve({}) : get("en-US")]);
  if (!main.episodes && !alt.episodes) return null;
  const altBy = new Map((alt.episodes || []).map((e) => [e.episode_number, e]));
  return (main.episodes || alt.episodes).map((e) => {
    const f = altBy.get(e.episode_number) || {};
    return {
      number: e.episode_number,
      title: e.name || f.name || "",
      overview: e.overview || f.overview || "", // ripiego sull'inglese se manca in italiano (solo catalogo italiano)
      coverUrl: e.still_path || f.still_path ? `https://image.tmdb.org/t/p/w780${e.still_path || f.still_path}` : "",
      airDate: e.air_date || "",
      runtime: e.runtime || f.runtime || 0,
    };
  });
}

// Tutti i video collegati (film + episodi)
const allSources = (db) => db.media.flatMap((m) => [
  ...(m.source?.messageId ? [{ label: m.title, src: m.source }] : []),
  ...(m.seasons || []).flatMap((x) => x.episodes.filter((e) => e.source?.messageId).map((e) => ({ label: `${m.title} · S${x.number} E${e.number}${e.title ? " · " + e.title : ""}`, src: e.source }))),
]);

// Crea l'episodio mancante, ma SOLO se la serie è collegata a TMDB e TMDB conferma che stagione/episodio esistono.
async function tryCreate(db, r) {
  const m = db.media.find((x) => x.id === r.mediaId);
  const { season: sn, ep: en } = r.create;
  if (!m?.tmdbId) return { ...r, reason: "Episodio non nel catalogo e la serie non è collegata a TMDB (riseleziona la serie con il bottone TMDB)" };
  const eps = await tmdbSeasonEps(m.tmdbId, sn);
  if (!eps) return { ...r, reason: `TMDB non trova la stagione ${sn} (o non è raggiungibile)` };
  const t = eps.find((e) => e.number === en);
  if (!t) return { ...r, reason: `L'episodio ${en} non esiste su TMDB per la stagione ${sn}` };
  m.seasons = m.seasons || [];
  let season = m.seasons.find((x) => x.number === sn);
  if (!season) { season = { id: uid(), number: sn, name: "", cover: "", episodes: [] }; m.seasons.push(season); m.seasons.sort((a, b) => a.number - b.number); }
  if (season.episodes.some((e) => e.number === en)) return { ...r, reason: "Episodio già presente" };
  const ep = { id: uid(), number: en, title: t.title, overview: t.overview, cover: "", coverUrl: t.coverUrl, visible: true, source: null };
  season.episodes.push(ep);
  season.episodes.sort((a, b) => a.number - b.number);
  return { sure: true, created: true, mediaId: m.id, episodeId: ep.id, label: `${m.title} · S${sn} E${en}${t.title ? " · " + t.title : ""}` };
}

function matchPost(db, text) {
  const r = matchPostRaw(db, text);
  if (!(r.sure || r.create) || !r.mediaId) return r;
  const m = db.media.find((x) => x.id === r.mediaId);
  const epWords = new Set((m.seasons || []).flatMap((x) => x.episodes.flatMap((e) => norm(e.title).split(" "))));
  const k = titleKey(m, norm(text));
  if (!k) return r;
  const lo = leftover(text, k, epWords);
  if (!lo.length) return r;
  const { create, ...rest } = r;
  return { ...rest, sure: false, reason: `Parole in più dopo il titolo («${lo.slice(0, 3).join(" ")}»): potrebbe essere un altro titolo` };
}

// Serie non ancora nel catalogo: la crea da sola solo se (1) la didascalia ha stagione ed episodio espliciti,
// (2) su TMDB c'è UNA SOLA serie con quel nome (ignorando "Marvel's", "The", punteggiatura e spazi, es. S.H.I.E.L.D. = SHIELD),
// (3) TMDB conferma che l'episodio esiste. Altrimenti propone la serie TMDB più probabile e la crei tu con un tap.
const squash = (t) => norm(t).trim().replace(/^(marvel s|marvel|the) /, "").replace(/ /g, "");
const img = (p, w) => (p ? `https://image.tmdb.org/t/p/${w}${p}` : "");

async function buildSeries(db, t, se) {
  const ex = db.media.find((m) => m.tmdbId === t.id);
  if (ex) { // la serie c'è già nel catalogo con un altro nome: usa quella
    const e = (ex.seasons || []).find((x) => x.number === se.season)?.episodes.find((x) => x.number === se.ep);
    if (e) return e.source?.messageId ? { sure: false, mediaId: ex.id, episodeId: e.id, label: `${ex.title} · S${se.season} E${se.ep}`, reason: "Questo episodio ha già un video collegato" } : { sure: true, mediaId: ex.id, episodeId: e.id, label: `${ex.title} · S${se.season} E${se.ep}` };
    return tryCreate(db, { mediaId: ex.id, create: { season: se.season, ep: se.ep } });
  }
  const m = {
    id: uid(), type: "series", title: t.name, tmdbId: t.id, releaseDate: t.first_air_date || "", year: (t.first_air_date || "").slice(0, 4),
    overview: t.overview || "", posterUrl: img(t.poster_path, "w500"), backdropUrl: img(t.backdrop_path, "w780"),
    createdAt: Date.now(), categoryIds: [], visible: true, seasons: [], source: null,
  };
  db.media.push(m);
  const res = await tryCreate(db, { mediaId: m.id, create: { season: se.season, ep: se.ep } });
  if (!res.sure) { db.media = db.media.filter((x) => x.id !== m.id); return res; }
  return { ...res, createdSeries: true };
}

async function tryCreateSeries(db, text) {
  const key = process.env.TMDB_API_KEY;
  const se = parseSE(text);
  if (!key) return { sure: false, reason: "Nessun titolo riconosciuto (TMDB non configurato)" };
  if (se.season == null || se.ep == null) return { sure: false, reason: "Titolo non nel catalogo e manca stagione/episodio nella didascalia" };
  // il titolo è la prima riga che, tolti stagione/episodio e parole di contorno, contiene ancora del testo
  const clean = (l) => norm(l.toLowerCase()
    .replace(/\bs\d{1,2}\s*[ ._-]?\s*e\d{1,3}\b/g, " ").replace(/\b\d{1,2}x\d{1,3}\b/g, " ")
    .replace(/\b(?:stagione|season|stag|s)\.?\s*\d{1,2}\b/g, " ").replace(/\b(?:episodio|episode|ep|puntata|e)\.?\s*\d{1,3}\b/g, " "))
    .split(" ").filter((w) => w && !NOISE.has(w) && !/^\d{3,4}p$/.test(w)).join(" ");
  const cand = String(text).split("\n").map(clean).find((c) => c.length >= 2) || "";
  if (cand.length < 2) return { sure: false, reason: "Titolo non riconosciuto nella didascalia" };
  const r = await fetch(`https://api.themoviedb.org/3/search/tv?api_key=${key}&language=${TM()}&query=${encodeURIComponent(cand)}`).then((x) => x.json()).catch(() => ({}));
  const results = r.results || [], sc = squash(cand);
  const exact = results.filter((x) => squash(x.name) === sc || squash(x.original_name) === sc);
  if (exact.length === 1) return buildSeries(db, exact[0], se);
  const top = results[0];
  const suggest = top ? { tmdbSuggest: { id: top.id, name: top.name, year: (top.first_air_date || "").slice(0, 4) }, create: { season: se.season, ep: se.ep } } : {};
  return { sure: false, ...suggest, reason: exact.length ? `Più serie su TMDB con il nome «${cand}»` : top ? `Nessuna corrispondenza esatta su TMDB per «${cand}»` : `Nessuna serie TMDB trovata per «${cand}»` };
}

function applySource(db, mediaId, episodeId, src) {
  const m = db.media.find((x) => x.id === mediaId);
  if (!m) return false;
  if (episodeId) {
    const e = (m.seasons || []).flatMap((x) => x.episodes).find((x) => x.id === episodeId);
    if (!e) return false;
    e.source = src;
  } else if (m.type === "series") return false;
  else m.source = src;
  m.rev = (m.rev || 0) + 1; // serve a bloccare salvataggi fatti da schede aperte prima del collegamento
  return true;
}

// Il bot legge i post SOLO dai canali del tuo catalogo: quelli in AUTOLINK_CHANNELS (se impostata),
// altrimenti i canali già usati dai video collegati. Qualsiasi altro canale dove il bot è admin viene ignorato.
async function channelAllowed(chat) {
  const keys = [String(chat.id), chat.username ? "@" + chat.username : ""].filter(Boolean).map((x) => x.toLowerCase());
  const env = (process.env.AUTOLINK_CHANNELS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const list = env.length ? env : (await Promise.all(["catalog", "catalog-en"].map((k) => store().get(k, { type: "json" }).catch(() => null)))).flatMap((d) => (d ? allSources(d) : [])).map((x) => String(x.src.channelId).toLowerCase());
  return keys.some((k) => list.includes(k));
}

// Lingua di un post del canale: se nella didascalia (o nel nome del file) c'è ENG / ENGLISH o una bandiera inglese va nel catalogo inglese.
// "SUB ENG" (sottotitoli) non conta e se c'è anche ITA vince l'italiano. I canali in AUTOLINK_CHANNELS_EN sono sempre inglesi.
function postLang(chat, text) {
  const keys = [String(chat.id), chat.username ? "@" + chat.username : ""].filter(Boolean).map((x) => x.toLowerCase());
  const en = (process.env.AUTOLINK_CHANNELS_EN || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (keys.some((k) => en.includes(k))) return "en";
  const t = String(text).replace(/(^|[^a-z])subs?[^a-z]*(eng|english)(?![a-z])/gi, " ").replace(/(^|[^a-z])(eng|english)[^a-z]*subs?(?![a-z])/gi, " ");
  if (/(^|[^a-z])ita(liano)?(?![a-z])/i.test(t)) return "it";
  return /(^|[^a-z])(eng|english)(?![a-z])|🇬🇧|🇺🇸/i.test(t) ? "en" : "it";
}

async function channelPost(post) {
  const text = post.caption || post.video?.file_name || post.document?.file_name || "";
  return als.run({ lang: postLang(post.chat, text) }, () => channelPostIn(post));
}

async function channelPostIn(post) {
  const hasFile = post.video || post.document || post.animation || post.video_note;
  if (!hasFile) return;
  if (!(await channelAllowed(post.chat))) return;
  const text = post.caption || post.video?.file_name || post.document?.file_name || "";
  if (!text.trim()) return;
  const channelId = post.chat.username ? "@" + post.chat.username : post.chat.id;
  const src = { link: buildLink(channelId, post.message_id), channelId, messageId: post.message_id };
  const db = await getDb();
  // già collegato? ignora
  const used = db.media.some((m) => (m.source?.messageId === src.messageId && String(m.source.channelId) === String(channelId)) ||
    (m.seasons || []).some((x) => x.episodes.some((e) => e.source?.messageId === src.messageId && String(e.source.channelId) === String(channelId))));
  if (used) return;
  let r = matchPost(db, text);
  if (r.create) r = await tryCreate(db, r);
  else if (r.noTitle) r = await tryCreateSeries(db, text);
  let note;
  if (r.sure && applySource(db, r.mediaId, r.episodeId, src)) {
    await saveDb(db);
    const chk = await getDb(), mm = chk.media.find((x) => x.id === r.mediaId);
    const saved = r.episodeId ? (mm?.seasons || []).some((x) => x.episodes.some((e) => e.id === r.episodeId && e.source?.messageId === src.messageId)) : mm?.source?.messageId === src.messageId;
    const p = await getPending();
    p.recent.push({ lang: curLang(), label: r.label, link: src.link, at: Date.now(), saved });
    await savePending(p);
    note = saved ? `${r.createdSeries ? "🆕 Serie e episodio creati da TMDB e collegati (ricorda di assegnare la categoria)" : r.created ? "🆕 Episodio creato da TMDB e collegato" : "✅ Collegato e salvato"}:\n${r.label}` : `⚠️ Collegato ma NON salvato:\n${r.label}`;
  } else {
    const p = await getPending();
    if (p.items.some((x) => x.messageId === src.messageId && String(x.channelId) === String(channelId))) return;
    p.items.push({ id: uid(), lang: curLang(), ...src, text: text.slice(0, 200), mediaId: r.mediaId || null, episodeId: r.episodeId || null, tmdbSuggest: r.tmdbSuggest || null, create: r.tmdbSuggest ? r.create : null, label: r.label || "", reason: r.reason || "", createdAt: Date.now() });
    await savePending(p);
    note = `⏳ Da confermare in Admin → Da collegare:\n«${text.slice(0, 80)}»${r.reason ? "\n" + r.reason : ""}`;
  }
  await Promise.all(admins().map((id) => tg("sendMessage", { chat_id: id, text: (curLang() === "en" ? "🇬🇧 EN · " : "") + note }).catch(() => {})));
}


// ---------- Backup / ripristino ----------
async function sendBackup(chatId) {
  const data = {
    version: 1,
    at: new Date().toISOString(),
    catalog: await getDb(),
    ratings: (await store().get("ratings", { type: "json" })) || {},
    inbox: await getInbox(),
  };
  const fd = new FormData();
  fd.append("chat_id", String(chatId));
  fd.append("caption", `Backup ${new Date().toLocaleDateString("it-IT")} · ${data.catalog.media.length} titoli.\nPer ripristinarlo rimanda questo file al bot con la didascalia /ripristina`);
  fd.append("document", new Blob([JSON.stringify(data)], { type: "application/json" }), `backup-${new Date().toISOString().slice(0, 10)}.json`);
  return fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendDocument`, { method: "POST", body: fd }).then((r) => r.json());
}

async function restoreBackup(msg) {
  const say = (text) => tg("sendMessage", { chat_id: msg.chat.id, text }).catch(() => {});
  try {
    const f = await tg("getFile", { file_id: msg.document.file_id });
    if (!f.ok) return say("Non riesco a leggere il file.");
    const data = await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${f.result.file_path}`).then((r) => r.json());
    const c = data?.catalog;
    if (!c || !Array.isArray(c.media) || !Array.isArray(c.categories)) return say("File non valido: non è un backup.");
    await store().setJSON(dbKey() + "-prev", await getDb()); // copia di sicurezza di quello che stai sostituendo
    await saveDb(c);
    if (data.ratings) await store().setJSON("ratings", data.ratings);
    if (data.inbox) await saveInbox(data.inbox);
    say(`✅ Backup ripristinato: ${c.media.length} titoli, ${c.categories.length} categorie.\n(Il catalogo di prima è stato conservato come copia di sicurezza.)`);
  } catch { say("Ripristino non riuscito: file non leggibile."); }
}

// ---------- Bot webhook ----------
async function bot(req) {
  if (req.headers.get("x-telegram-bot-api-secret-token") !== process.env.WEBHOOK_SECRET)
    return json({ ok: false }, 403);
  try {
    const u = await req.json();
    const uid = u.message?.from?.id || u.callback_query?.from?.id;
    const lang = uid ? await userLang(uid) : "it"; // chi ha scelto l'inglese riceve testi e catalogo inglesi
    await als.run({ lang }, () => botUpdate(u));
  } catch (e) { console.error("bot error", e); }
  return json({ ok: true });
}

async function botUpdate(u) {
    if (u.channel_post) await channelPost(u.channel_post);
    const msg = u.message;
    if (msg?.document && admins().includes(String(msg.from.id)) && /^\/ripristina/i.test(msg.caption || "")) await restoreBackup(msg);
    if (msg?.text) {
      const chat = msg.chat.id;
      if (msg.text.startsWith("/start"))
        await tg("sendMessage", {
          chat_id: chat,
          // il messaggio di start è sempre in inglese, per tutti
          text: "🦸 Welcome to MARVEL STREAMING!\nOpen the catalog below.",
          reply_markup: { inline_keyboard: [[{ text: "▶ Open Marvel Streaming", web_app: { url: SITE } }]] },
        });
      else if (msg.text.startsWith("/admin") && admins().includes(String(msg.from.id)))
        await tg("sendMessage", {
          chat_id: chat,
          text: "⚙️ Pannello admin",
          reply_markup: { inline_keyboard: [[{ text: "Apri Admin", web_app: { url: SITE + "/?admin=1" } }]] },
        });
    }
    const cb = u.callback_query;
    if (cb?.data?.startsWith("n:")) {
      const [, mid, eid] = cb.data.split(":");
      const db = await getDb();
      const m = db.media.find((x) => x.id === mid);
      const eps = m ? flat(m) : [];
      const i = eps.findIndex((e) => e.id === eid);
      const next = i >= 0 ? eps[i + 1] : null;
      if (!next) await tg("answerCallbackQuery", { callback_query_id: cb.id, text: L("Era l'ultimo episodio 🎬", "That was the last episode 🎬") });
      else if (limited(cb.from.id)) await tg("answerCallbackQuery", { callback_query_id: cb.id, text: L("Piano! Riprova tra poco", "Easy! Try again shortly") });
      else if (!admins().includes(String(cb.from.id)) && !(await isSubscribed(cb.from.id, true)).ok)
        await tg("answerCallbackQuery", { callback_query_id: cb.id, text: L("Iscriviti al canale per continuare", "Join the channel to continue"), show_alert: true });
      else {
        await tg("answerCallbackQuery", { callback_query_id: cb.id });
        const r = await sendVideo(cb.from.id, m, next);
        if (r.ok && !admins().includes(String(cb.from.id))) await recordSend(cb.from, m).catch(() => {});
      }
    }
}

// ---------- Router ----------
const handler = async (req) => {
  const url = new URL(req.url);
  SITE = (process.env.SITE_URL || url.origin).replace(/\/$/, "");
  const [a, b, c, d] = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);

  if (a === "bot") return bot(req);

  if (a === "setup") { // apri UNA volta: /api/setup?key=WEBHOOK_SECRET
    if (url.searchParams.get("key") !== process.env.WEBHOOK_SECRET)
      return json({ error: "forbidden", secretSet: !!process.env.WEBHOOK_SECRET, secretLength: (process.env.WEBHOOK_SECRET || "").length, keyLength: (url.searchParams.get("key") || "").length, tokenSet: !!process.env.BOT_TOKEN }, 403);
    const w = await tg("setWebhook", { url: SITE + "/api/bot", secret_token: process.env.WEBHOOK_SECRET, allowed_updates: ["message", "callback_query", "channel_post"] });
    const mb = await tg("setChatMenuButton", { menu_button: { type: "web_app", text: "Marvel Streaming", web_app: { url: SITE } } });
    return json({ webhook: w, menu: mb });
  }

  if (a === "img" && b) { // le immagini sono pubbliche (servono ai tag <img>)
    if (!/^[a-f0-9]{10}$/.test(b)) return json({ error: "bad id" }, 400);
    const r = await store().getWithMetadata(`img:${b}`, { type: "arrayBuffer" });
    if (!r) return new Response("not found", { status: 404 });
    return new Response(r.data, { headers: { "content-type": r.metadata?.type || "image/jpeg", "cache-control": "public, max-age=31536000, immutable" } });
  }

  const user = checkInitData(req.headers.get("x-init-data"));
  if (!user) return json({ error: "unauthorized" }, 401);
  const isAdmin = admins().includes(String(user.id));

  if (a === "me") {
    const sub = isAdmin ? { ok: true } : await isSubscribed(user.id, true);
    if (!isAdmin) await touch(user).catch(() => {});
    const on = langOn(await getLangFlag(), isAdmin); // la scelta lingua compare solo a chi ha la funzione attiva
    const lang = on ? (await getUser(user.id)).lang || null : null;
    return json({ user: { id: user.id, name: user.first_name }, isAdmin, langOn: on, lang, botUsername: String(process.env.BOT_USERNAME || BOT_USERNAME).trim().replace(/^@/, ""), appName: process.env.BOT_APP_NAME || "", subscribed: sub.ok, channel: process.env.REQUIRED_CHANNEL || "" });
  }

  // foto profilo più recente, letta da Telegram (data URL, perché <img> non può inviare l'header di autenticazione)
  if (a === "avatar") {
    try {
      const ph = await tg("getUserProfilePhotos", { user_id: user.id, limit: 1 });
      const sizes = ph?.result?.photos?.[0];
      if (!sizes?.length) return json({ photo: "" });
      const pick = sizes.find((x) => x.width >= 160) || sizes[sizes.length - 1];
      const f = await tg("getFile", { file_id: pick.file_id });
      if (!f?.result?.file_path) return json({ photo: "" });
      const buf = Buffer.from(await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${f.result.file_path}`).then((r) => r.arrayBuffer()));
      return json({ photo: `data:image/jpeg;base64,${buf.toString("base64")}` });
    } catch { return json({ photo: "" }); }
  }

  // scelta della lingua (una volta per utente; si può cambiare dal Profilo)
  if (a === "lang" && req.method === "POST") {
    const { lang, reset } = await req.json();
    // test: un admin azzera la scelta lingua del SOLO proprio profilo (user.id viene da Telegram)
    if (reset) {
      if (!isAdmin) return json({ error: "forbidden" }, 403);
      const me = await getUser(user.id);
      delete me.lang;
      await store().setJSON(`user:${user.id}`, me);
      return json({ ok: true });
    }
    if (!["it", "en"].includes(lang)) return json({ error: "bad request" }, 400);
    if (!langOn(await getLangFlag(), isAdmin)) return json({ error: "forbidden" }, 403);
    const u = await getUser(user.id);
    u.lang = lang;
    await store().setJSON(`user:${user.id}`, u);
    return json({ ok: true, lang });
  }

  // tutto il resto richiede l'iscrizione al canale (gli admin sono esclusi)
  if (!isAdmin && !(await isSubscribed(user.id, a === "watch")).ok) return json({ error: "not_subscribed" }, 403);

  if (a === "catalog") {
    const db = await getDb();
    const rt = (await store().get("ratings", { type: "json" })) || {};
    const st = await getStats().catch(() => ({ media: {} }));
    const feats = Object.fromEntries(["timeline", "doom", "stats", "wrap", "coffee", "novita"].map((k) => { const v = db.features?.[k] ?? (k === "wrap" || k === "coffee" ? "off" : "admin"); return [k, k === "stats" || k === "doom" || v === "all" || (v === "admin" && isAdmin)]; })); // statistiche e Doomsday sono sempre pubbliche
    return json({
      media: db.media.filter((m) => m.visible !== false).map((m) => ({ ...pub(m), player: playerView(m, isAdmin), views: st.media?.[m.id]?.s || 0, rating: rt[m.id]?.count ? { avg: Math.round((rt[m.id].sum / rt[m.id].count) * 10) / 10, count: rt[m.id].count } : null })),
      categories: db.categories.filter((x) => x.visible !== false),
      // novità con interruttore: "off" nascosta, "admin" solo admin (default; Wrap e Caffè partono nascosti), "all" tutti
      features: feats,
      coffee: feats.coffee && /^https:\/\//.test(db.coffee?.url || "") ? { url: db.coffee.url, text: db.coffee.text || "" } : null, // BuyMeACoffee
      timeline: db.timeline || [],
      timelineOut: db.timelineOut || [],
      doomsday: db.doomsday || { ids: [], minutes: {}, date: "2026-12-16" },
      trending: await trendingIds(st).catch(() => []),
      user: await syncNotifs(user.id, db),
    });
  }

  // impostazioni personali (es. modalità anti-spoiler)
  if (a === "settings" && req.method === "POST") {
    const { key, value } = await req.json();
    let val;
    if (key === "antispoiler") val = !!value;
    else if (key === "haptics") val = !!value;
    else if (["notifNew", "notifList", "notifRequest", "notifReport"].includes(key)) val = !!value;
    else if (key === "spoilerHide" && ["cover", "desc", "both"].includes(value)) val = value;
    else return json({ error: "bad request" }, 400);
    const u = await getUser(user.id);
    u.settings = { ...(u.settings || {}), [key]: val };
    await store().setJSON(`user:${user.id}`, u);
    return json(u);
  }

  // foto del Wrapped: l'app la crea sul telefono, il bot la manda nella chat (da lì si salva o si inoltra)
  if (a === "wrapped-photo" && req.method === "POST") {
    const { image } = await req.json().catch(() => ({}));
    const raw = String(image || "");
    const m = raw.length < 4_500_000 && /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(raw);
    if (!m) return json({ error: "bad request" }, 400);
    const t = Date.now();
    if (t - (wrapLast.get(user.id) || 0) < 8000) return json({ error: "rate" }, 429);
    wrapLast.set(user.id, t);
    const fd = new FormData();
    fd.append("chat_id", String(user.id));
    fd.append("photo", new Blob([Buffer.from(m[2], "base64")], { type: "image/" + m[1] }), "mcu-wrapped." + (m[1] === "png" ? "png" : "jpg"));
    fd.append("caption", L("Il tuo MCU Wrapped. Salvalo o inoltralo a chi vuoi.", "Your MCU Wrapped. Save it or forward it to anyone you like."));
    const r = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: fd }).then((x) => x.json()).catch(() => ({ ok: false }));
    if (!r.ok) return json({ error: r.error_code === 403 ? "start_required" : "send_failed" }, 400);
    return json({ ok: true });
  }

  // episodi con spoiler sbloccati a mano: restano sbloccati
  if (a === "unlock" && req.method === "POST") {
    const { id } = await req.json();
    if (!id || String(id).length > 64) return json({ error: "bad request" }, 400);
    const u = await getUser(user.id);
    u.unlocked = [...new Set([...(u.unlocked || []), String(id)])].slice(-1500);
    await store().setJSON(`user:${user.id}`, u);
    return json({ ok: true });
  }

  // le mie richieste e segnalazioni, con lo stato
  if (a === "mine" && req.method === "GET") {
    const inbox = await getInbox();
    return json({
      requests: inbox.requests.filter((r) => r.userId === user.id).map((r) => ({ id: r.id, text: r.text, status: r.status, createdAt: r.createdAt })),
      reports: inbox.reports.filter((r) => r.userId === user.id).map((r) => ({ id: r.id, title: r.title, episodeLabel: r.episodeLabel, reason: r.reason, status: r.status, createdAt: r.createdAt })),
    });
  }

  // campanellino: segna come lette / svuota
  if (a === "notifs" && req.method === "POST") {
    const { action } = await req.json();
    if (!["read", "clear"].includes(action)) return json({ error: "bad request" }, 400);
    const u = await getUser(user.id);
    u.nread = Date.now();
    if (action === "clear") u.notifs = [];
    await store().setJSON(`user:${user.id}`, u);
    return json({ ok: true });
  }

  // toglie un titolo da "Continua a guardare" (non tocca i titoli segnati come visti)
  if (a === "recent-remove" && req.method === "POST") {
    const { mediaId } = await req.json();
    if (!mediaId || String(mediaId).length > 64) return json({ error: "bad request" }, 400);
    const u = await getUser(user.id);
    u.recent = (u.recent || []).filter((x) => x.mediaId !== mediaId);
    await store().setJSON(`user:${user.id}`, u);
    return json({ ok: true });
  }

  if (a === "toggle" && req.method === "POST") {
    const { kind, id } = await req.json();
    if (!["watchlist", "watched"].includes(kind) || !id) return json({ error: "bad request" }, 400);
    const u = await getUser(user.id);
    const set = new Set(u[kind]);
    set.has(id) ? set.delete(id) : set.add(id);
    u[kind] = [...set];
    if (kind === "watchlist") { // fotografia di cosa è già guardabile: serve per avvisarti quando arriva qualcosa di nuovo
      u.nbase = u.nbase || {};
      if (set.has(id)) { const m = (await getDb()).media.find((x) => x.id === id); u.nbase[id] = m ? playable(m) : 0; }
      else delete u.nbase[id];
    }
    await store().setJSON(`user:${user.id}`, u);
    return json(u);
  }

  // Segna/toglie più "visti" in un colpo (es. le stagioni scelte di una serie)
  if (a === "watched-set" && req.method === "POST") {
    const { add = [], remove = [] } = await req.json();
    const ok = (x) => Array.isArray(x) && x.length <= 3000 && x.every((i) => typeof i === "string");
    if (!ok(add) || !ok(remove)) return json({ error: "bad request" }, 400);
    const u = await getUser(user.id);
    const set = new Set(u.watched || []);
    remove.forEach((i) => set.delete(i));
    add.forEach((i) => set.add(i));
    u.watched = [...set];
    await store().setJSON(`user:${user.id}`, u);
    return json(u);
  }

  // Voto da 1 a 5 stelle (0 = toglie il voto). Un voto per utente, la media si aggiorna subito.
  if (a === "rate" && req.method === "POST") {
    const { mediaId, value } = await req.json();
    const v = Math.round(Number(value));
    if (!mediaId || !(v >= 0 && v <= 5)) return json({ error: "bad request" }, 400);
    const db = await getDb();
    if (!db.media.some((m) => m.id === mediaId && m.visible !== false)) return json({ error: "not_found" }, 404);
    const u = await getUser(user.id);
    u.ratings = u.ratings || {};
    const rt = (await store().get("ratings", { type: "json" })) || {};
    const r = rt[mediaId] || { sum: 0, count: 0 };
    if (u.ratings[mediaId]) { r.sum -= u.ratings[mediaId]; r.count -= 1; }
    if (v) { r.sum += v; r.count += 1; u.ratings[mediaId] = v; } else delete u.ratings[mediaId];
    rt[mediaId] = r;
    await Promise.all([store().setJSON("ratings", rt), store().setJSON(`user:${user.id}`, u)]);
    return json({ user: u, rating: r.count ? { avg: Math.round((r.sum / r.count) * 10) / 10, count: r.count } : null });
  }

  if (a === "watch" && req.method === "POST") {
    const { mediaId, episodeId } = await req.json();
    const db = await getDb();
    const m = db.media.find((x) => x.id === mediaId && (x.visible !== false || isAdmin));
    const ep = episodeId ? m?.seasons?.flatMap((s) => s.episodes).find((e) => e.id === episodeId) : null;
    if (!m || (episodeId && !ep)) return json({ error: "not_found" }, 404);
    if (limited(user.id)) return json({ error: "rate" }, 429);
    const r = await sendVideo(user.id, m, ep);
    if (!r.ok) return json({ error: r.error_code === 403 ? "start_required" : "send_failed", detail: r.description }, 400);
    if (!isAdmin) await recordSend(user, m).catch(() => {});
    // ricorda cosa sta guardando (per "Continua a guardare"): un solo posto per titolo, il più recente per primo
    const u = await getUser(user.id);
    // segna come visto in automatico (si può togliere a mano); la serie risulta vista quando lo sono tutti gli episodi con video
    const w = new Set(u.watched || []);
    w.add(ep ? ep.id : m.id);
    if (ep && (m.seasons || []).flatMap((x) => x.episodes).filter((e) => e.visible !== false && e.source).every((e) => w.has(e.id))) w.add(m.id);
    u.watched = [...w];
    // statistiche personali: quante volte hai guardato ogni titolo/episodio e in quali giorni (fuso orario Italia)
    const pk = ep ? ep.id : m.id, day = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" });
    u.plays = { ...(u.plays || {}), [pk]: ((u.plays || {})[pk] || 0) + 1 };
    if (!(u.days || []).includes(day)) u.days = [...(u.days || []), day].slice(-800);
    u.recent = [{ mediaId: m.id, episodeId: ep?.id || null, at: Date.now() }, ...(u.recent || []).filter((x) => x.mediaId !== m.id)].slice(0, 12);
    await store().setJSON(`user:${user.id}`, u).catch(() => {});
    return json({ ok: true });
  }

  // ---------- Richiesta titolo ----------
  if (a === "request" && req.method === "POST") {
    const { text } = await req.json();
    const t = String(text || "").trim().slice(0, 120);
    if (t.length < 2) return json({ error: "bad request" }, 400);
    const inbox = await getInbox(), now = Date.now();
    if (inbox.requests.filter((r) => r.userId === user.id && now - r.createdAt < 864e5).length >= 5) return json({ error: "limit" }, 429);
    inbox.requests.unshift({ id: uid(), userId: user.id, name: user.first_name || "", username: user.username || "", text: t, lang: curLang(), status: "open", createdAt: now });
    inbox.requests = inbox.requests.slice(0, 300);
    await saveInbox(inbox);
    await notifyAdmins(`Nuova richiesta\n"${t}"\nda ${who(user)}`);
    return json({ ok: true });
  }

  // ---------- Segnalazione problema ----------
  if (a === "report" && req.method === "POST") {
    const { mediaId, episodeId, reason, note } = await req.json();
    if (!REASONS[reason]) return json({ error: "bad request" }, 400);
    const db = await getDb();
    const m = db.media.find((x) => x.id === mediaId);
    if (!m) return json({ error: "not_found" }, 404);
    let epLabel = "";
    if (episodeId) for (const s of m.seasons || []) { const e = s.episodes.find((x) => x.id === episodeId); if (e) epLabel = `S${s.number} E${e.number}${e.title ? " – " + e.title : ""}`; }
    const inbox = await getInbox(), now = Date.now();
    if (inbox.reports.filter((r) => r.userId === user.id && now - r.createdAt < 864e5).length >= 10) return json({ error: "limit" }, 429);
    const n = String(note || "").trim().slice(0, 300);
    inbox.reports.unshift({ id: uid(), userId: user.id, name: user.first_name || "", username: user.username || "", mediaId, title: m.title, episodeId: episodeId || "", episodeLabel: epLabel, reason, note: n, lang: curLang(), status: "open", createdAt: now });
    inbox.reports = inbox.reports.slice(0, 300);
    await saveInbox(inbox);
    await notifyAdmins(`Segnalazione: ${m.title}${epLabel ? " (" + epLabel + ")" : ""}\nMotivo: ${REASONS[reason]}${n ? "\nNota: " + n : ""}\nda ${who(user)}`);
    return json({ ok: true });
  }

  // ---------- SOLO ADMIN (controllo nel backend) ----------
  if (a === "admin") {
    if (!isAdmin) { console.warn("admin negato per", user.id); return json({ error: "forbidden" }, 403); }

    if (b === "meter") {
      if (req.method === "POST") { // "Ricalcola spazio"
        const st = await r2StorageScan();
        return json({ ok: true, storage: st });
      }
      const day = romeDay(), month = day.slice(0, 7);
      const d = (await store().get("meter:r2:" + month, { type: "json" }).catch(() => null)) || emptyMonth();
      const st = await store().get("meter:r2:storage", { type: "json" }).catch(() => null);
      const days = Object.entries(d.days).sort().map(([k, v]) => ({ d: `${month}-${k}`, ...v }));
      return json({ limits: R2_LIMITS(), warnAt: WARN_AT, month: { a: d.a, b: d.b, req: d.req }, storage: st, days, alerts: d.alerts });
    }
    if (b === "catalog") {
      const db = await getDb();
      return json({ ...db, lang: curLang(), features: { ...(db.features || {}), lang: await getLangFlag() } });
    }
    if (b === "autolink" && req.method === "GET") { // ogni catalogo vede i suoi post da collegare
      const p = await getPending(), lg = curLang();
      return json({ items: p.items.filter((x) => (x.lang || "it") === lg), recent: p.recent.filter((x) => (x.lang || "it") === lg) });
    }
    if (b === "autolink-confirm" && req.method === "POST") {
      const { id, mediaId, episodeId, createFromTmdb } = await req.json();
      const p = await getPending(), it = p.items.find((x) => x.id === id);
      if (!it) return json({ error: "Non trovato" }, 404);
      const db = await getDb();
      const src = { link: it.link, channelId: it.channelId, messageId: it.messageId };
      if (createFromTmdb) { // crea la serie suggerita da TMDB e collega
        if (!it.tmdbSuggest || !it.create) return json({ error: "Nessun suggerimento TMDB" }, 400);
        const t = await fetch(`https://api.themoviedb.org/3/tv/${it.tmdbSuggest.id}?api_key=${process.env.TMDB_API_KEY}&language=${TM()}`).then((x) => x.json()).catch(() => null);
        if (!t?.id) return json({ error: "TMDB non raggiungibile" }, 400);
        const r = await buildSeries(db, t, it.create);
        if (!r.mediaId || !r.episodeId) return json({ error: r.reason || "Impossibile creare" }, 400);
        applySource(db, r.mediaId, r.episodeId, src);
      } else if (!applySource(db, mediaId, episodeId || null, src))
        return json({ error: "Scegli un film o un episodio" }, 400);
      await saveDb(db);
      p.items = p.items.filter((x) => x.id !== id);
      await savePending(p);
      return json({ ok: true });
    }
    if (b === "autolink-dismiss" && req.method === "POST") {
      const { id } = await req.json();
      const p = await getPending();
      p.items = p.items.filter((x) => x.id !== id);
      await savePending(p);
      return json({ ok: true });
    }


    if (b === "verify" && req.method === "POST") {
      const { link } = await req.json();
      const p = parseLink(link);
      if (!p) return json({ ok: false, error: "Link non valido" });
      const r = await tg("copyMessage", { chat_id: user.id, from_chat_id: p.channelId, message_id: p.messageId });
      if (r.ok) return json({ ok: true });
      const d = r.description || "";
      const error = /chat not found/i.test(d) ? "Il bot non è admin del canale"
        : /message to copy not found|MESSAGE_ID_INVALID/i.test(d) ? "Messaggio inesistente o cancellato"
        : /can't initiate|Forbidden/i.test(d) ? "Premi START sul bot e riprova" : d;
      return json({ ok: false, error });
    }

    if (b === "media" && req.method === "POST") {
      const body = await req.json();
      const db = await getDb();
      const i = db.media.findIndex((x) => x.id === body.id);
      if (i >= 0 && (db.media[i].rev || 0) !== (body.rev || 0))
        return json({ error: "Questo contenuto è cambiato (collegamento automatico di un video). Chiudi la scheda e riaprila prima di salvare." }, 409);
      const m = {
        ...body,
        rev: (i >= 0 ? db.media[i].rev || 0 : 0) + 1,
        id: body.id || uid(),
        createdAt: i >= 0 ? db.media[i].createdAt : Date.now(),
        categoryIds: body.categoryIds || [],
        seasons: body.type === "series" ? body.seasons || [] : [],
        source: body.type === "movie" ? body.source || null : null,
        player: body.type === "movie" && /^https:\/\//.test(body.player?.url || "")
          ? { url: body.player.url.trim(), mode: ["off", "admin", "all"].includes(body.player.mode) ? body.player.mode : "off" }
          : undefined,
        trailer: /^[A-Za-z0-9_-]{11}$/.test(body.trailer || "") ? body.trailer : undefined, // chiave del video YouTube
      };
      if (m.featured) db.media.forEach((x) => { if (x.id !== m.id) x.featured = false; }); // un solo "in evidenza"
      i >= 0 ? (db.media[i] = m) : db.media.push(m);
      await saveDb(db);
      return json(m);
    }
    if (b === "media" && c && req.method === "DELETE") {
      const db = await getDb();
      db.media = db.media.filter((x) => x.id !== c);
      await saveDb(db);
      return json({ ok: true });
    }

    if (b === "category" && req.method === "POST") {
      const body = await req.json();
      if (!String(body.name || "").trim()) return json({ error: "Nome mancante" }, 400);
      const db = await getDb();
      const i = db.categories.findIndex((x) => x.id === body.id);
      const cat = {
        id: body.id || uid(),
        parentId: body.parentId || null,
        name: String(body.name).trim().slice(0, 60),
        emoji: body.emoji || "",
        cover: body.cover || "",
        showInHome: !!body.showInHome,
        visible: body.visible !== false,
        mediaOrder: Array.isArray(body.mediaOrder) ? body.mediaOrder.filter((x) => typeof x === "string") : (i >= 0 ? db.categories[i].mediaOrder || [] : []),
        order: i >= 0 ? db.categories[i].order : Math.max(0, ...db.categories.map((x) => x.order || 0)) + 1,
      };
      i >= 0 ? (db.categories[i] = cat) : db.categories.push(cat);
      await saveDb(db);
      return json(cat);
    }
    if (b === "category" && c && req.method === "DELETE") {
      const db = await getDb();
      deleteCategory(db, c, url.searchParams.get("mode") === "cascade" ? "cascade" : "keep");
      await saveDb(db);
      return json({ ok: true });
    }
    if (b === "reorder" && req.method === "POST") {
      const { ids } = await req.json();
      const db = await getDb();
      ids.forEach((id, n) => { const x = db.categories.find((k) => k.id === id); if (x) x.order = n; });
      await saveDb(db);
      return json({ ok: true });
    }

    if (b === "image" && req.method === "POST") {
      const { dataUrl } = await req.json();
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(dataUrl || "");
      if (!m) return json({ error: "Formato non valido" }, 400);
      const buf = Buffer.from(m[2], "base64");
      if (buf.length > 4 * 1024 * 1024) return json({ error: "Immagine troppo grande" }, 400);
      const id = uid();
      await store().set(`img:${id}`, buf, { metadata: { type: m[1] } });
      return json({ id });
    }

    if (b === "stats") {
      const st = await getStats(), inbox = await getInbox(), now = Date.now(), DAY = 864e5, d0 = today();
      const us = Object.values(st.users);
      const days = [];
      for (let i = 6; i >= 0; i--) {
        const k = toDay(now - i * DAY);
        days.push({ d: k, sends: st.days[k]?.s || 0, newUsers: us.filter((u) => toDay(u.f) === k).length });
      }
      let subscription = { state: "off" };
      if (process.env.REQUIRED_CHANNEL) {
        const r = await tg("getChatMember", { chat_id: process.env.REQUIRED_CHANNEL, user_id: user.id });
        subscription = r.ok ? { state: "ok", channel: process.env.REQUIRED_CHANNEL } : { state: "error", channel: process.env.REQUIRED_CHANNEL, detail: r.description };
      }
      return json({
        users: us.length,
        activeToday: us.filter((u) => toDay(u.l) === d0).length,
        active7: us.filter((u) => now - u.l < 7 * DAY).length,
        newToday: us.filter((u) => toDay(u.f) === d0).length,
        sendsToday: st.days[d0]?.s || 0,
        sends7: days.reduce((n, x) => n + x.sends, 0),
        sendsTotal: us.reduce((n, u) => n + (u.s || 0), 0),
        days,
        top: Object.entries(st.media).sort((x, y) => y[1].s - x[1].s).slice(0, 10).map(([id, x]) => ({ id, title: x.t, sends: x.s })),
        openRequests: inbox.requests.filter((r) => r.status === "open").length,
        openReports: inbox.reports.filter((r) => r.status === "open").length,
        subscription,
      });
    }

    if (b === "inbox" && !c && req.method === "GET") return json({ ...(await getInbox()), reasons: REASONS });
    if (b === "inbox" && c === "status" && req.method === "POST") {
      const { kind, id, status } = await req.json();
      const inbox = await getInbox();
      const it = (kind === "report" ? inbox.reports : inbox.requests).find((x) => x.id === id);
      if (!it || !["open", "done"].includes(status)) return json({ error: "not_found" }, 404);
      const target = status === "done" && it.status !== "done" ? await getUser(it.userId).catch(() => ({})) : null;
      if (target && target.settings?.[kind === "report" ? "notifReport" : "notifRequest"] !== false)
        await tg("sendMessage", { chat_id: it.userId, text: it.lang === "en" ? (kind === "report" ? `We've resolved your report on "${it.title}". Thank you!` : `The title you requested, "${it.text}", has been added. Find it in the app!`) : kind === "report" ? `Abbiamo risolto la segnalazione su "${it.title}". Grazie!` : `Il titolo che hai richiesto, "${it.text}", è stato aggiunto. Cercalo nell'app!` }).catch(() => {});
      it.status = status;
      await saveInbox(inbox);
      return json({ ok: true });
    }
    if (b === "inbox" && (c === "request" || c === "report") && d && req.method === "DELETE") {
      const inbox = await getInbox();
      const key = c === "report" ? "reports" : "requests";
      inbox[key] = inbox[key].filter((x) => x.id !== d);
      await saveInbox(inbox);
      return json({ ok: true });
    }

    if (b === "tmdb") {
      const key = process.env.TMDB_API_KEY;
      if (!key) return json({ error: "TMDB non configurato" }, 400);
      const q = url.searchParams.get("q") || "";
      const r = await fetch(`https://api.themoviedb.org/3/search/multi?api_key=${key}&language=${TM()}&query=${encodeURIComponent(q)}`).then((x) => x.json());
      const img = (p, w) => (p ? `https://image.tmdb.org/t/p/${w}${p}` : "");
      return json({
        results: (r.results || []).filter((x) => x.media_type === "movie" || x.media_type === "tv").slice(0, 8).map((x) => ({
          title: x.title || x.name,
          tmdbId: x.id,
          releaseDate: x.release_date || x.first_air_date || "",
          year: (x.release_date || x.first_air_date || "").slice(0, 4),
          overview: x.overview,
          type: x.media_type === "movie" ? "movie" : "series",
          posterUrl: img(x.poster_path, "w500"),
          backdropUrl: img(x.backdrop_path, "w780"),
        })),
      });
    }

    // Importa lista timeline: abbina titoli INGLESI a quelli già nel catalogo (titolo uguale oppure tramite TMDB)
    if (b === "timeline-match" && req.method === "POST") {
      const { items } = await req.json();
      if (!Array.isArray(items) || items.length > 12) return json({ error: "bad request" }, 400);
      const db = await getDb(), key = process.env.TMDB_API_KEY;
      const yearOf = (m) => Number(String(m.releaseDate || m.year || "").slice(0, 4)) || 0;
      const best = (c, y) => (!c.length ? null : y ? [...c].sort((p, q) => Math.abs(yearOf(p) - y) - Math.abs(yearOf(q) - y))[0] : c[0]);
      const tm = (path, lang, q) => fetch(`https://api.themoviedb.org/3/${path}?api_key=${key}&language=${lang}${q ? "&query=" + encodeURIComponent(q) : ""}`).then((x) => x.json()).catch(() => ({}));
      const yr = (x) => Number((x.release_date || x.first_air_date || "").slice(0, 4)) || 0;
      const results = await Promise.all(items.map(async (it) => {
        const q = String(it.q || "").trim().slice(0, 150), y = Number(it.year) || 0;
        const out = { q, year: y || null, id: null, how: null, tmdb: null };
        if (!q) return out;
        let m = best(db.media.filter((x) => norm(x.title) === norm(q)), y);
        if (m) return { ...out, id: m.id, how: "titolo" };
        if (!key) return out;
        const s = await tm("search/multi", "en-US", q);
        const cands = (s.results || []).filter((x) => x.media_type === "movie" || x.media_type === "tv");
        const sorted = y ? [...cands].sort((p, q) => Math.abs(yr(p) - y) - Math.abs(yr(q) - y)) : cands;
        if (!sorted.length) return out;
        const typeOf = (c) => (c.media_type === "movie" ? "movie" : "series");
        // il primo risultato conta sempre; gli altri solo se il titolo inglese è identico a quello scritto
        const top = [sorted[0], ...sorted.slice(1, 5).filter((c) => norm(c.title || c.name) === norm(q))];
        for (const c of top) {
          const en = c.title || c.name;
          const names = new Set([norm(en), norm(c.original_title || c.original_name || "")].filter((n) => n.trim()));
          const hit = best(db.media.filter((x) => x.type === typeOf(c) && (String(x.tmdbId) === String(c.id) || names.has(norm(x.title)))), yr(c) || y);
          if (hit) return { ...out, id: hit.id, how: String(hit.tmdbId) === String(c.id) ? "TMDB" : "titolo", tmdb: { id: c.id, type: typeOf(c), title: en, it: "", year: yr(c) || null } };
        }
        // ultimo tentativo: titolo italiano del primo risultato
        const R = sorted[0], type = typeOf(R), en = R.title || R.name;
        const d = await tm(`${R.media_type}/${R.id}`, TM());
        const itTitle = d.title || d.name || "";
        out.tmdb = { id: R.id, type, title: en, it: itTitle, year: yr(R) || null };
        m = best(db.media.filter((x) => x.type === type && norm(x.title) === norm(itTitle)), yr(R) || y);
        if (m) { out.id = m.id; out.how = "titolo italiano"; }
        return out;
      }));
      return json({ results, tmdbOn: !!key });
    }

    if (b === "features" && req.method === "POST") {
      const { key, value } = await req.json();
      if (key === "lang") { // versione inglese: vale per tutta l'app, non per un solo catalogo
        if (!["off", "admin", "all"].includes(value)) return json({ error: "bad request" }, 400);
        await store().setJSON("lang:flag", { value });
        return json({ ok: true });
      }
      if (!["timeline", "doom", "stats", "wrap", "coffee", "novita"].includes(key) || !["off", "admin", "all"].includes(value)) return json({ error: "bad request" }, 400);
      const db = await getDb();
      db.features = { ...(db.features || {}), [key]: value };
      await saveDb(db);
      return json({ ok: true });
    }

    // BuyMeACoffee: indirizzo e testo della card (la visibilità si decide con l'interruttore "coffee")
    if (b === "coffee" && req.method === "POST") {
      const { url = "", text = "" } = await req.json();
      let ok = false;
      try { const u = new URL(String(url).trim()); ok = u.protocol === "https:" && String(url).length <= 300; } catch {}
      if (url && !ok) return json({ error: "bad url" }, 400);
      const db = await getDb();
      db.coffee = { url: String(url).trim(), text: String(text).trim().slice(0, 60) };
      await saveDb(db);
      return json({ ok: true });
    }

    // Durate in minuti dei titoli (servono per le "ore viste" nelle statistiche)
    if (b === "runtimes" && req.method === "POST") {
      const { runtimes = {} } = await req.json();
      const db = await getDb();
      for (const m of db.media) if (runtimes[m.id] != null) m.runtime = Math.max(0, Math.min(100000, Math.round(Number(runtimes[m.id]) || 0)));
      await saveDb(db);
      return json({ ok: true });
    }

    // Ordine cronologico della storia (lista di id in ordine)
    if (b === "timeline" && req.method === "POST") {
      const { ids, out = [] } = await req.json();
      if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string") || !Array.isArray(out)) return json({ error: "bad request" }, 400);
      const db = await getDb();
      // una voce è un titolo intero ("mediaId") oppure una singola stagione di una serie ("mediaId~seasonId")
      const has = (key) => {
        const [mid, sid] = String(key).split("~");
        const m = db.media.find((x) => x.id === mid);
        return !!m && (!sid || (m.type === "series" && (m.seasons || []).some((s) => s.id === sid)));
      };
      db.timeline = [...new Set(ids.filter(has))];
      db.timelineOut = out.filter((x) => typeof x === "string" && has(x)); // voci escluse dalla Timeline Marvel
      await saveDb(db);
      return json({ ok: true });
    }

    // Road to Doomsday: progetti scelti (in ordine), durate in minuti e data di uscita
    if (b === "doomsday" && req.method === "POST") {
      const { ids, minutes = {}, date } = await req.json();
      if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) return json({ error: "bad request" }, 400);
      const db = await getDb();
      const has = (id) => db.media.some((m) => m.id === id);
      const mins = {};
      for (const id of ids.filter(has)) mins[id] = Math.max(0, Math.min(100000, Math.round(Number(minutes[id]) || 0)));
      db.doomsday = { ids: ids.filter(has), minutes: mins, date: /^\d{4}-\d{2}-\d{2}$/.test(date || "") ? date : "2026-12-16" };
      await saveDb(db);
      return json({ ok: true });
    }

    // Durata totale da TMDB (film: runtime; serie: somma dei minuti di tutti gli episodi).
    // Se c'è un id TMDB lo usa; altrimenti cerca direttamente per titolo (e anno): il titolo non deve essere già collegato a TMDB nel catalogo.
    if (b === "tmdb-runtime") {
      const key = process.env.TMDB_API_KEY, type = url.searchParams.get("type");
      if (!key) return json({ error: "TMDB non configurato (serve TMDB_API_KEY)" }, 400);
      const tm = (path, lang, q) => fetch(`https://api.themoviedb.org/3/${path}?api_key=${key}&language=${lang}${q ? "&query=" + encodeURIComponent(q) : ""}`).then((x) => x.json()).catch(() => ({}));
      const kind = type === "series" ? "tv" : "movie";
      let id = url.searchParams.get("id");
      if (!id) {
        const q = String(url.searchParams.get("q") || "").trim().slice(0, 150), y = Number(url.searchParams.get("year")) || 0;
        if (!q) return json({ error: "Titolo mancante" }, 400);
        const yr = (x) => Number((x.release_date || x.first_air_date || "").slice(0, 4)) || 0;
        const find = async (lang) => {
          const r = (await tm(`search/${kind}`, lang, q)).results || [];
          return y ? [...r].sort((p, c) => Math.abs(yr(p) - y) - Math.abs(yr(c) - y)) : r;
        };
        const hit = (await find(TM()))[0] || (await find("en-US"))[0];
        if (!hit) return json({ error: "Titolo non trovato su TMDB: scrivi la durata a mano" }, 404);
        id = String(hit.id);
      }
      if (kind === "movie") {
        const d = await tm(`movie/${encodeURIComponent(id)}`, TM());
        return d.runtime ? json({ minutes: d.runtime, tmdbId: id }) : json({ error: "Durata non trovata" }, 404);
      }
      const d = await tm(`tv/${encodeURIComponent(id)}`, TM());
      const nums = (d.seasons || []).filter((x) => x.season_number > 0).map((x) => x.season_number);
      if (!nums.length) return json({ error: "Serie non trovata su TMDB" }, 404);
      const all = await Promise.all(nums.map((n) => tmdbSeasonEps(id, n)));
      const avg = (d.episode_run_time || [])[0] || 45; // se un episodio non ha durata si usa la media
      const minutes = all.flat().filter(Boolean).reduce((t, e) => t + (e.runtime || avg), 0);
      return minutes ? json({ minutes, tmdbId: id }) : json({ error: "Durata non trovata" }, 404);
    }

    // cerca su TMDB le date di uscita mancanti; se il titolo non è collegato a TMDB prova prima a collegarlo (per titolo + anno)
    if (b === "tmdb-dates" && req.method === "POST") {
      const key = process.env.TMDB_API_KEY;
      if (!key) return json({ error: "TMDB non configurato" }, 400);
      const full = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      const yr = (d) => Number(String(d || "").slice(0, 4)) || 0;
      const db = await getDb();
      const todo = db.media.filter((m) => !full(m.releaseDate));
      const batch = todo.slice(0, 120); // se sono tanti, rilancia: continua dai rimanenti
      const updated = [], linked = [], failed = [], unsure = [];
      const tmdb = (path, q = "") => fetch(`https://api.themoviedb.org/3/${path}?api_key=${key}&language=${TM()}${q}`).then((x) => x.json()).catch(() => null);
      const link = async (m) => { // trova il titolo su TMDB solo se la corrispondenza è sicura
        const kind = m.type === "series" ? "tv" : "movie";
        const my = yr(m.releaseDate) || yr(m.year), nt = norm(m.title);
        const r = await tmdb(`search/${kind}`, `&query=${encodeURIComponent(m.title)}`);
        const c = (r?.results || []).slice(0, 8).map((x) => {
          const names = [x.title, x.name, x.original_title, x.original_name].filter(Boolean).map(norm);
          const y = yr(x.release_date || x.first_air_date);
          return { x, y, exact: names.includes(nt), near: names.some((n) => n.includes(nt) || nt.includes(n)), yearOk: !my || Math.abs(y - my) <= 1 };
        });
        const hit = c.find((z) => z.exact && z.yearOk) || (my ? c.find((z) => z.near && z.yearOk) : null);
        return hit?.x.id || null;
      };
      for (let i = 0; i < batch.length; i += 8) {
        await Promise.all(batch.slice(i, i + 8).map(async (m) => {
          let id = m.tmdbId, wasLinked = false;
          if (!id) { id = await link(m); if (!id) return unsure.push(m.title); wasLinked = true; }
          const d = await tmdb(`${m.type === "series" ? "tv" : "movie"}/${encodeURIComponent(id)}`);
          const date = d?.release_date || d?.first_air_date || "";
          if (wasLinked) { m.tmdbId = id; linked.push(m.title); }
          if (!full(date)) return failed.push(m.title);
          m.releaseDate = date;
          if (!m.year) m.year = date.slice(0, 4);
          updated.push({ title: m.title, date });
        }));
      }
      if (updated.length || linked.length) await saveDb(db);
      return json({ ok: true, updated, linked, failed, unsure, remaining: Math.max(0, todo.length - batch.length) });
    }

    // Messaggio a tutti gli utenti (con pulsante verso il bot). Si invia a blocchi: l'app richiama finché "done" è true.
    // test: lo manda solo a chi lo sta inviando · countOnly: restituisce solo il numero di destinatari.
    // Furbetti: controlla tutti gli utenti e a chi non è nel canale manda la richiesta di iscrizione.
    // A blocchi di 10 (limite di richieste del Worker): l'app richiama finché "done" è true.
    if (b === "check-subs" && req.method === "POST") {
      const ch = process.env.REQUIRED_CHANNEL;
      if (!ch) return json({ error: "Nessun canale obbligatorio (REQUIRED_CHANNEL)" }, 400);
      const { offset = 0 } = await req.json().catch(() => ({}));
      const ids = Object.keys((await getStats()).users || {}).filter((id) => !admins().includes(id)).sort();
      const start = Math.max(0, Number(offset) || 0), batch = ids.slice(start, start + 10);
      const flag = await getLangFlag();
      let out = 0, warned = 0, errors = 0, detail = "";
      await Promise.all(batch.map(async (id) => {
        const s = await isSubscribed(Number(id), true);
        if (s.error) { errors++; detail = s.error; return; }
        if (s.ok) return;
        out++;
        const en = langOn(flag, false) && (await getUser(id).catch(() => null))?.lang === "en";
        const r = await tg("sendMessage", {
          chat_id: id,
          text: en ? "⚠️ You're not in our channel. Join it to keep using Marvel English Streaming." : "⚠️ Non risulti iscritto al canale. Iscriviti per continuare a usare Marvel Italia Streaming.",
          reply_markup: { inline_keyboard: [
            [{ text: en ? "Join the channel" : "Iscriviti al canale", url: `https://t.me/${ch.replace("@", "")}` }],
            [{ text: en ? "✅ I've joined" : "✅ Mi sono iscritto", web_app: { url: SITE } }],
          ] },
        }).catch(() => null);
        if (r?.ok) warned++;
      }));
      const next = start + batch.length;
      return json({ done: next >= ids.length, next, total: ids.length, out, warned, errors, detail });
    }

    if (b === "broadcast" && req.method === "POST") {
      const { text = "", textEn = "", test = false, countOnly = false, offset = 0 } = await req.json().catch(() => ({}));
      const clean = (t) => String(t || "").trim().slice(0, 4000);
      const it = clean(text), en = clean(textEn);
      const ids = Object.keys((await getStats()).users || {}).sort();
      if (countOnly) return json({ total: ids.length });
      if (!it) return json({ error: "Scrivi il messaggio" }, 400);
      const bot = String(process.env.BOT_USERNAME || BOT_USERNAME).trim().replace(/^@/, "");
      const kb = (lang) => ({ inline_keyboard: [[{ text: lang === "en" ? "Open the new bot" : "Apri il nuovo bot", url: `https://t.me/${bot}` }]] });
      // Se c'è OLD_BOT_TOKEN il messaggio parte dal VECCHIO bot (quello che gli utenti hanno già avviato), con il pulsante verso il nuovo.
      const fromToken = process.env.OLD_BOT_TOKEN || process.env.BOT_TOKEN;
      const sendTo = async (id) => {
        const lang = en ? await userLang(id).catch(() => "it") : "it";
        const r = await tg("sendMessage", { chat_id: id, text: lang === "en" ? en : it, reply_markup: kb(lang), disable_web_page_preview: true }, fromToken).catch(() => null);
        return r?.ok ? "ok" : r?.error_code === 429 ? "rate:" + (r.parameters?.retry_after || 5) : r?.error_code === 403 ? "blocked" : "failed";
      };
      if (test) { const r = await sendTo(String(user.id)); return json({ ok: r === "ok", result: r }); }
      const start = Math.max(0, Number(offset) || 0), batch = ids.slice(start, start + 20);
      let sent = 0, blocked = 0, failed = 0, retry = 0;
      for (let i = 0; i < batch.length && !retry; i += 10) {
        const res = await Promise.all(batch.slice(i, i + 10).map(sendTo));
        res.forEach((r) => { if (r === "ok") sent++; else if (r === "blocked") blocked++; else if (r.startsWith("rate:")) retry = Math.max(retry, Number(r.slice(5)) || 5); else failed++; });
        if (retry) { // Telegram chiede di rallentare: si rifà questo blocco dopo l'attesa
          return json({ ok: true, done: false, next: start, sent: 0, blocked: 0, failed: 0, total: ids.length, retry });
        }
      }
      const next = start + batch.length;
      return json({ ok: true, done: next >= ids.length, next, sent, blocked, failed, total: ids.length });
    }

    // Trailer da TMDB: salva solo la chiave del video YouTube (nessun file). Prende prima la lingua del catalogo, poi l'inglese.
    if (b === "tmdb-trailers" && req.method === "POST") {
      const key = process.env.TMDB_API_KEY;
      if (!key) return json({ error: "TMDB non configurato" }, 400);
      const { force = false } = await req.json().catch(() => ({}));
      const db = await getDb();
      const todo = db.media.filter((m) => m.tmdbId && !m.trailer && (force || !m.trailerNone));
      const noLink = db.media.filter((m) => !m.tmdbId && !m.trailer).map((m) => m.title);
      const batch = todo.slice(0, 60); // se sono tanti, rilancia: continua dai rimanenti
      const rank = (v) => (v.type === "Trailer" ? 0 : v.type === "Teaser" ? 2 : 9) + (v.official ? 0 : 1);
      const pick = (list) => (list || []).filter((v) => v.site === "YouTube" && /^[A-Za-z0-9_-]{11}$/.test(v.key || "") && (v.type === "Trailer" || v.type === "Teaser"))
        .sort((a, b) => rank(a) - rank(b) || String(b.published_at || "").localeCompare(String(a.published_at || "")))[0];
      const vids = (m, lang) => fetch(`https://api.themoviedb.org/3/${m.type === "series" ? "tv" : "movie"}/${encodeURIComponent(m.tmdbId)}/videos?api_key=${key}&language=${lang}`).then((x) => x.json()).then((d) => d.results).catch(() => null);
      const found = [], missing = [];
      for (let i = 0; i < batch.length; i += 8) {
        await Promise.all(batch.slice(i, i + 8).map(async (m) => {
          const v = pick(await vids(m, TM())) || (TM() !== "en-US" ? pick(await vids(m, "en-US")) : null);
          if (v) { m.trailer = v.key; delete m.trailerNone; found.push(m.title); }
          else { m.trailerNone = true; missing.push(m.title); }
        }));
      }
      if (batch.length) await saveDb(db);
      return json({ ok: true, found, missing, noLink, remaining: Math.max(0, todo.length - batch.length) });
    }

    // forza la ricerca degli anniversari di oggi (ignora il "già inviato oggi") e manda il risultato agli admin
    if (b === "anniv" && req.method === "POST") {
      const r = await runAnniversaries({ store: store(), tg, admins: admins(), site: SITE, bot: process.env.BOT_USERNAME || BOT_USERNAME, force: true, lang: curLang() });
      return json({ ok: true, day: r.day, found: r.found });
    }

    if (b === "backup" && req.method === "POST") {
      const r = await sendBackup(user.id);
      return r.ok ? json({ ok: true }) : json({ error: r.description || "Invio non riuscito (hai premuto START sul bot?)" }, 400);
    }

    if (b === "tmdb-season") {
      if (!process.env.TMDB_API_KEY) return json({ error: "TMDB non configurato" }, 400);
      const episodes = await tmdbSeasonEps(url.searchParams.get("id"), url.searchParams.get("season") || "1");
      return episodes ? json({ episodes }) : json({ error: "Stagione non trovata su TMDB" }, 404);
    }

    // Controlla a blocchi se i video collegati esistono ancora (copia nella chat dell'admin e subito cancella la copia)
    if (b === "check-links" && req.method === "POST") {
      const { from = 0, count = 4 } = await req.json();
      const all = allSources(await getDb());
      const broken = [];
      for (const it of all.slice(from, from + count)) {
        let r = await tg("copyMessage", { chat_id: user.id, from_chat_id: it.src.channelId, message_id: it.src.messageId });
        if (r.error_code === 429) { await new Promise((z) => setTimeout(z, Math.min((r.parameters?.retry_after || 2) * 1000, 3000))); r = await tg("copyMessage", { chat_id: user.id, from_chat_id: it.src.channelId, message_id: it.src.messageId }); }
        if (r.ok) { if (r.result?.message_id) await tg("deleteMessage", { chat_id: user.id, message_id: r.result.message_id }).catch(() => {}); }
        else {
          const d = r.description || "";
          broken.push({ label: it.label, link: it.src.link, error: /message to copy not found|MESSAGE_ID_INVALID/i.test(d) ? "Post cancellato" : /can't initiate|Forbidden/i.test(d) ? "Premi START sul bot" : d });
        }
        await new Promise((z) => setTimeout(z, 250));
      }
      return json({ total: all.length, next: from + count, broken });
    }
  }

  return json({ error: "not_found" }, 404);
};

// Lingua della richiesta: l'app manda x-lang. L'inglese vale per gli admin (che preparano il catalogo) e, a funzione pubblica, per tutti.
const langOf = async (req) => {
  if (req.headers.get("x-lang") !== "en") return "it";
  const u = checkInitData(req.headers.get("x-init-data"));
  if (!u) return "it";
  return admins().includes(String(u.id)) || (await getLangFlag()) === "all" ? "en" : "it";
};

export default async (req, context) => {
  const lang = await langOf(req);
  return als.run({ lang }, async () => {
    const res = await handler(req, context);
    try { await meterTrack(req, res); } catch {} // il tracker non deve mai rompere una risposta
    return res;
  });
};
