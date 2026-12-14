/// <reference path="./kino.d.ts" />
// KinoraTv — cadena latina. Fetch rapido primero; navegador oculto (kino.browser.capture)
// como respaldo para los embeds con reto anti-bot (vimeos). Doc oficial:
// https://kinotvapp.github.io/kino-plugins/en/browser/
// Reglas: throw solo tras el primer await; refs opacos; streamHosts "any";
// "browser": true (apiVersion 6); devolver los headers de la captura (si no, 403).

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";
const VAPI = "https://videoapi.la";
const CINE = "https://www.cinecalidad.am";
const CUEVANAS = ["https://cuevana3b.lat", "https://cuevana3o.lat", "https://cuevana3ai.lat"];
const HLS_MIME = "application/x-mpegURL";
const MIN_MOVIE_BYTES = 50000000;
const VIMEOS_RE = /https:\/\/vimeos\.net\/embed-[A-Za-z0-9]+\.html(?:\?cf=[^"'\s]*)?/gi;
const M3U8_RE = /https?:\/\/[^"'\s<>]+\.m3u8[^"'\s<>]*/gi;
const LABELS = { videoapi: "Latino · VideoAPI", cuevana4: "Latino · Cuevana4", cinecalidad: "Latino · CineCalidad" };
const CHAIN = ["videoapi", "cuevana4", "cinecalidad"];

function log() { try { kino.log.apply(kino, arguments); } catch (e) {} }
function pack(o) { return JSON.stringify(o); }
function unpack(ref) {
  if (ref && typeof ref === "object") return ref;
  try { const o = JSON.parse(ref); return o && typeof o === "object" ? o : {}; } catch (e) { return {}; }
}
function dedupe(list) { const out = []; for (const x of list) if (out.indexOf(x) < 0) out.push(x); return out; }
async function getText(url, headers) {
  const r = await kino.fetch(url, { headers: headers || { "User-Agent": UA } });
  if (!r.ok) return null;
  return await r.text();
}
function headerOf(res, name) {
  try { if (res.headers && typeof res.headers.get === "function") return res.headers.get(name) || ""; } catch (e) {}
  return "";
}
function hasBrowser() {
  return typeof kino.browser === "object" && kino.browser && typeof kino.browser.capture === "function";
}
function mimeFor(u, fallback) {
  if (/\.m3u8/i.test(u)) return HLS_MIME;
  if (/\.mp4|\.m4v|videoplayback/i.test(u)) return "video/mp4";
  return fallback || "application/octet-stream";
}

// Navegador oculto: abre el embed, deja correr el JS del anti-bot y devuelve el video real.
async function captureVideo(url, referer, label) {
  if (!hasBrowser()) return null;
  try {
    const page = await kino.browser.capture(url, {
      timeoutMs: 20000,
      headers: { Referer: referer, "User-Agent": UA },
      match: "vimeos\\.net|hls2|\\.m3u8|\\.mp4|videoplayback"
    });
    if (!page || !page.media || !page.media.length) return null;
    const first = page.media[0];
    return {
      url: first.url,
      mime: first.mime || mimeFor(first.url),
      headers: first.headers || { Referer: referer, "User-Agent": UA }, // CRITICO: sin esto, 403
      label: label + " · navegador"
    };
  } catch (e) {
    log("capture fallo:", e && e.code ? e.code : e);
    return null; // blocked/timeout/busy/browser_unavailable -> seguir
  }
}

async function tmdb(path, params) {
  await null;
  if (typeof kino.tmdb === "function") {
    try { return await kino.tmdb(path, params || {}); }
    catch (e) { log("kino.tmdb fallo, llave propia:", e.message); }
  }
  const key = String(kino.config.get("tmdbKey") || "").trim();
  if (!key) throw kino.error("unavailable", "sin llave de TMDB", { userMessage: "Escribe tu llave de TMDB en Configurar." });
  let url = "https://api.themoviedb.org/3" + path + "?api_key=" + encodeURIComponent(key) + "&language=es-MX";
  if (params) for (const k in params) url += "&" + k + "=" + encodeURIComponent(params[k]);
  const r = await kino.fetch(url);
  if (!r.ok) throw kino.error("network", "TMDB " + r.status);
  return await r.json();
}

function toItem(r, kindForced) {
  const kind = kindForced || (r.media_type === "tv" ? "series" : "movie");
  const year = String(r.release_date || r.first_air_date || "").slice(0, 4);
  return {
    id: "t" + r.id,
    ref: pack({ k: kind, t: r.id, ti: r.title || r.name || "", ot: r.original_title || r.original_name || "" }),
    title: String(r.title || r.name || "Sin titulo"),
    kind: kind,
    year: year || undefined,
    poster: r.poster_path ? "https://image.tmdb.org/t/p/w500" + r.poster_path : undefined,
    backdrop: r.backdrop_path ? "https://image.tmdb.org/t/p/w1280" + r.backdrop_path : undefined,
    overview: r.overview || undefined,
    originalTitle: r.original_title || r.original_name || undefined,
    rating: typeof r.vote_average === "number" ? Math.round(r.vote_average * 10) / 10 : undefined,
    ids: { tmdb: r.id },
    badges: ["Latino"]
  };
}

export async function search(query) {
  const q = String(query.q || "").trim();
  if (!q) return [];
  const data = await tmdb("/search/multi", { query: q, include_adult: false });
  const out = []; const seen = {};
  for (const r of data.results || []) {
    if ((r.media_type !== "movie" && r.media_type !== "tv") || !r.id || seen[r.id]) continue;
    seen[r.id] = 1; out.push(toItem(r));
  }
  return out.slice(0, 30);
}

const ROWS = [
  { id: "trend-movie", title: "Peliculas tendencia", genre: "peliculas", path: "/trending/movie/week", kind: "movie" },
  { id: "trend-tv", title: "Series tendencia", genre: "series", path: "/trending/tv/week", kind: "series" },
  { id: "top-movie", title: "Mejor valoradas", genre: "peliculas", path: "/movie/top_rated", kind: "movie" }
];

export async function home() {
  await null; const out = [];
  for (const row of ROWS) {
    try {
      const data = await tmdb(row.path, { page: 1 });
      const items = (data.results || []).slice(0, 20).map((r) => toItem(r, row.kind));
      if (items.length) out.push({ id: row.id, title: row.title, genre: row.genre, ref: row.id, items: items });
    } catch (e) { log("home fila:", row.id, e.message); }
  }
  return out;
}

export async function browse(ref, cursor) {
  await null;
  const row = ROWS.find((r) => r.id === ref);
  if (!row) throw kino.error("not_found", "fila desconocida");
  const page = Math.max(1, Number(cursor || "1") || 1);
  const data = await tmdb(row.path, { page: page });
  const items = (data.results || []).slice(0, 20).map((r) => toItem(r, row.kind));
  return { items: items, next: items.length === 20 ? String(page + 1) : undefined };
}

export async function episodes(ref) {
  const o = unpack(ref); const t = Number(o.t); await null;
  if (!t) throw kino.error("not_found", "serie sin id");
  const show = await tmdb("/tv/" + t, {});
  const seasons = (show.seasons || []).filter((s) => s.season_number > 0).sort((a, b) => a.season_number - b.season_number).slice(0, 15);
  const perSeason = await Promise.all(seasons.map(async (s) => {
    try {
      const det = await tmdb("/tv/" + t + "/season/" + s.season_number, {});
      return (det.episodes || []).map((e) => ({
        season: s.season_number, number: e.episode_number,
        ref: pack({ k: "series", t: t, ti: show.name || "", ot: show.original_name || "", s: s.season_number, e: e.episode_number }),
        title: e.name || "Episodio " + e.episode_number,
        still: e.still_path ? "https://image.tmdb.org/t/p/w500" + e.still_path : undefined,
        overview: e.overview || undefined, airDate: e.air_date || undefined, runtimeMinutes: e.runtime || undefined
      }));
    } catch (e2) { log("temporada:", s.season_number, e2.message); return []; }
  }));
  const eps = []; for (const list of perSeason) for (const e of list) eps.push(e);
  return {
    series: { title: show.name || o.ti, poster: show.poster_path ? "https://image.tmdb.org/t/p/w500" + show.poster_path : undefined, backdrop: show.backdrop_path ? "https://image.tmdb.org/t/p/w1280" + show.backdrop_path : undefined, overview: show.overview || undefined, year: String(show.first_air_date || "").slice(0, 4) || undefined, rating: typeof show.vote_average === "number" ? Math.round(show.vote_average * 10) / 10 : undefined, ids: { tmdb: t } },
    episodes: eps
  };
}

// ---- fase rapida: fetch simple en paralelo ----
function withTimeout(promise, ms, fallback) { return Promise.race([promise, kino.sleep(ms).then(() => fallback)]); }
function firstValid(tasks) {
  return new Promise((done) => {
    let pending = tasks.length, settled = false;
    if (!pending) { done(null); return; }
    tasks.forEach((t) => t.then((res) => {
      if (settled) return;
      if (res) { settled = true; done(res); return; }
      pending -= 1; if (pending === 0) done(null);
    }));
  });
}

export async function resolve(ref) {
  const o = unpack(ref); await null;
  if (!o.t) throw kino.error("not_found", "ref sin titulo");
  const kind = o.k === "series" ? "tv" : "movie";
  const finish = (name, stream) => {
    stream.expiresInSeconds = 7200;
    if (!o.p) stream.alternatives = altsFor(name, o, kind);
    return stream;
  };
  // 1) fetch simple, en paralelo, rapido
  const order = o.p ? [o.p] : CHAIN;
  const fast = await firstValid(order.map((name) => withTimeout(
    PROVIDERS[name](o, kind, false).then((s) => (s ? { name: name, stream: s } : null)), 9000, null)));
  if (fast) return finish(fast.name, fast.stream);
  // 2) navegador oculto, SECUENCIAL (solo 1 pagina a la vez en toda la app)
  const slow = o.p ? [o.p] : ["videoapi", "cinecalidad", "cuevana4"];
  for (const name of slow) {
    try {
      const s = await PROVIDERS[name](o, kind, true);
      if (s) return finish(name, s);
    } catch (e) { log("fase browser:", name, e.message); }
  }
  throw kino.error("not_found", "sin stream", { userMessage: "Ningun servidor dio video. Reintenta o cambia de servidor en el menu del reproductor." });
}

function altsFor(done, o, kind) {
  let names = CHAIN.filter((n) => n !== done);
  if (kind === "tv") names = names.filter((n) => n === "videoapi");
  return names.map((n) => ({ label: LABELS[n], ref: pack(Object.assign({}, o, { p: n })) }));
}

// ---- provider videoapi ----
async function provVideoapi(o, kind, useBrowser) {
  const t = String(o.t), s = Number(o.s || 1), e = Number(o.e || 1);
  const heads = { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "es-419,es;q=0.9,en;q=0.8" };
  let html = await getText(kind === "movie" ? VAPI + "/e/movie/" + t : VAPI + "/e/tv/" + t + "/" + s + "/" + e, heads);
  if (!html && kind === "tv") html = await getText(VAPI + "/e/anime/" + t + "/" + s + "/" + e, heads);
  if (!html) return null;
  let embeds = dedupe(html.match(VIMEOS_RE) || []);
  if (!embeds.length) { const m = /vimeos\.net\/embed-([A-Za-z0-9]+)\.html/i.exec(html); if (m) embeds = ["https://vimeos.net/embed-" + m[1] + ".html"]; }
  if (!embeds.length) return null;
  embeds.sort((a, b) => (a.indexOf("?cf=") >= 0 ? 0 : 1) - (b.indexOf("?cf=") >= 0 ? 0 : 1));
  if (!useBrowser) {
    for (const emb of embeds.slice(0, 2)) {
      const ehtml = await getText(emb, { "User-Agent": UA, "Referer": VAPI + "/", "Origin": VAPI });
      const m3u8 = ehtml && (ehtml.match(M3U8_RE) || [])[0];
      if (m3u8) return await hlsStream(m3u8, LABELS.videoapi);
    }
  }
  return await captureVideo(embeds[0], VAPI + "/", LABELS.videoapi);
}

async function hlsStream(master, label) {
  const cap = Number(kino.config.get("quality") || "1080") || 0;
  const referer = "https://vimeos.net/";
  const body = await getText(master, { "User-Agent": UA, "Referer": referer });
  let url = master, height = 0;
  if (body) {
    const lines = body.split(/\r?\n/); let best = null;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].indexOf("#EXT-X-STREAM-INF:") !== 0) continue;
      const res = /RESOLUTION=(\d+)x(\d+)/.exec(lines[i]); const next = lines[i + 1];
      if (!next || next.indexOf("http") !== 0) continue;
      const h = res ? Number(res[2]) : 0; if (cap > 0 && h > cap) continue;
      if (!best || h > best.h) best = { h: h, url: next };
    }
    if (best) { url = best.url; height = best.h; }
  }
  return { url: url, mime: HLS_MIME, headers: { Referer: referer, "User-Agent": UA }, label: label + (height ? " · " + height + "p" : "") };
}

// ---- provider cuevana4 ----
function slugify(title) {
  let s = String(title || "").toLowerCase();
  s = typeof s.normalize === "function" ? s.normalize("NFKD") : s;
  s = s.replace(/[\u0300-\u036f]/g, "").replace(/[''`]/g, "");
  s = s.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""); return s;
}
function vodUrls(html, base) {
  const out = [];
  function add(raw) { let u = String(raw).replace(/&amp;/g, "&"); if (u.indexOf("/") === 0) u = base + u; else if (u.indexOf("http") !== 0) u = base + "/" + u; if (out.indexOf(u) < 0) out.push(u); }
  let m; const re1 = /<video[^>]+src=["']([^"']+)["']/gi; while ((m = re1.exec(html))) add(m[1]);
  const re2 = /(https?:\/\/[^"'\s<>]+)?\/vod-movie\/v1\/[^\s"'<>]+/gi; while ((m = re2.exec(html))) add(m[0]);
  return out;
}
function qualitiesOrder() { const pref = String(kino.config.get("quality") || "1080"); const all = ["1080", "720", "480"]; if (all.indexOf(pref) < 0) return all; return [pref].concat(all.filter((q) => q !== pref)); }
function withQualities(url) { if (!/[?&]q=\d+/.test(url)) return [url]; const out = []; for (const q of qualitiesOrder()) { const u = url.replace(/([?&])q=\d+/, "$1q=" + q); if (out.indexOf(u) < 0) out.push(u); } if (out.indexOf(url) < 0) out.push(url); return out; }
async function provCuevana4(o, kind, useBrowser) {
  if (kind !== "movie") return null;
  const titles = [o.ti, o.ot].filter((x) => String(x || "").trim()); if (!titles.length) return null;
  const slugs = [], stripped = [];
  for (const t of titles) { const s = slugify(t); if (s && slugs.indexOf(s) < 0) slugs.push(s); const m = /^(el-|la-|los-|las-|the-|un-|una-)/.exec(s); if (m) { const alt = s.slice(m[1].length); if (alt && stripped.indexOf(alt) < 0) stripped.push(alt); } }
  for (const base of CUEVANAS) {
    for (const slug of slugs.concat(stripped).slice(0, 8)) {
      const pageUrl = base + "/peliculas/" + slug;
      const html = await getText(pageUrl, { "User-Agent": UA, "Referer": base + "/" });
      if (!html || html.length < 5000) continue;
      const found = vodUrls(html, base);
      if (found.length) {
        for (const u of withQualities(found[0]).slice(0, 4)) {
          let probe; try { probe = await kino.fetch(u, { method: "HEAD", headers: { "User-Agent": UA, "Referer": base + "/" } }); } catch (e) { continue; }
          if (!probe.ok) continue;
          const ct = headerOf(probe, "content-type").toLowerCase();
          if (ct && ct.indexOf("video") < 0 && ct.indexOf("mp4") < 0 && ct.indexOf("octet-stream") < 0) continue;
          const total = Number(headerOf(probe, "content-length") || "0");
          if (total > 0 && total < MIN_MOVIE_BYTES) { log("cuevana senuelo descartado:", total); continue; }
          return { url: u, mime: "video/mp4", headers: { Referer: base + "/", "User-Agent": UA }, label: LABELS.cuevana4 };
        }
      }
      if (useBrowser) { const c = await captureVideo(pageUrl, base + "/", LABELS.cuevana4); if (c) return c; }
    }
  }
  return null;
}

// ---- provider cinecalidad ----
async function provCinecalidad(o, kind, useBrowser) {
  if (kind !== "movie") return null;
  const q = String(o.ti || o.ot || "").trim(); if (!q) return null;
  const list = await getText(CINE + "/?s=" + encodeURIComponent(q), { "User-Agent": UA, "Accept-Encoding": "gzip, deflate" });
  if (!list) return null;
  const m = /href="(https?:\/\/[^"]+\/ver-pelicula\/[^"]+|\/ver-pelicula\/[^"]+)"/i.exec(list); if (!m) return null;
  const pageUrl = m[1].indexOf("http") === 0 ? m[1] : CINE + m[1];
  const html = await getText(pageUrl, { "User-Agent": UA, "Referer": CINE + "/" }); if (!html) return null;
  let emb = (html.match(VIMEOS_RE) || [])[0];
  if (!emb) { const d = /data-option=["'](https:\/\/vimeos\.net\/[^"']+)["']/i.exec(html); if (d) emb = d[1]; }
  if (!emb) return null;
  if (!useBrowser) {
    const ehtml = await getText(emb, { "User-Agent": UA, "Referer": CINE + "/", "Origin": CINE });
    const m3u8 = ehtml && (ehtml.match(M3U8_RE) || [])[0];
    if (m3u8) return await hlsStream(m3u8, LABELS.cinecalidad);
  }
  return await captureVideo(emb, CINE + "/", LABELS.cinecalidad);
}

const PROVIDERS = { videoapi: provVideoapi, cuevana4: provCuevana4, cinecalidad: provCinecalidad };