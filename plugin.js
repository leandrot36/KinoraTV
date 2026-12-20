/// <reference path="./kino.d.ts" />
// KinoraTv v1.13.0 — ataca el "cargando infinito" y la lentitud:
//   * Sonda ESTRICTA multi-segmento (primero+medio) con los HEADERS EXACTOS del reproductor:
//     404/403/5xx en CUALQUIER segmento => descarta ANTES de entregar (adios Simpsons colgado).
//   * videoapi sube de prioridad: si el resolver esta caido, se intenta videoapi primero
//     (ya demuestra funcionar: "vimeos OK playback POST").
//   * Timeouts ajustados para no quemar 30-40s en hosts lentos.
//   * Mantiene: orden 1080 crudo>sintetizado>videoapi>720>master audio; cache 10min verificada; reintento.
// Reglas Kino: await null antes de throw; refs opacos; streamHosts/fetchHosts any; apiVersion 31.
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";
const PEDIA = "https://pelispedia.mov";
const HLS_MIME = "application/x-mpegURL";
const MIN_HEIGHT = 720;
const RESOLVE_DEADLINE_MS = 9000;
const DEADLINE_EXTENSION_MS = 2000;
const FETCH_MS = 2500;
const PROBE_MS = 1500;
const PEDIA_MS = 4000;
const VIDEOAPI_MS = 7000;
const MAX_BYTES_PLAYLIST = 65536;
const MAX_BYTES_PROBE = 4096;
const MAX_BYTES_HTML = 262144;
const BAD_HOST_TTL_MS = 90000;
const MAX_EMBEDS = 8;
const FIRST_WAVE = 3;
const CACHE_TTL = 10 * 60 * 1000;
const PEDIA_TTL = 10 * 60 * 1000;
const IMDB_TTL = 7 * 24 * 3600 * 1000;
const HOME_TTL = 30 * 60 * 1000;
const HOME_CONC = 4;
const LANG_LABEL = { LAT: "Latino", ESP: "Castellano", SUB: "Subtitulado" };
const SERVER_LABEL = { vidhide: "Vidhide", voe: "Voe", streamwish: "Streamwish", doodstream: "Dood", filemoon: "Filemoon", rapidvideo: "Rapid", mixdrop: "Mixdrop", streamtape: "Streamtape", okru: "Okru", vidmoly: "Vidmoly", uqload: "Uqload", supervideo: "Supervideo", vidoza: "Vidoza", mp4upload: "Mp4upload", streamlare: "Streamlare", streamvid: "Streamvid", streamhide: "Streamhide", wolfstream: "Wolfstream", lulustream: "Lulustream", fastream: "Fastream", goodstream: "Goodstream", nupload: "Nupload", vimeos: "Vimeos", zures: "Zures", videoapi: "videoapi" };
const PRIMARY_ORDER = ["vidhide", "voe", "streamwish"];
const EXTRA_ORDER = ["mixdrop", "streamtape", "okru", "vidmoly", "uqload", "supervideo", "vidoza", "mp4upload", "streamlare", "streamvid", "streamhide", "wolfstream", "lulustream", "fastream", "goodstream", "nupload", "vimeos", "zures", "filemoon", "doodstream"];
const MSG_NO_RESOLVER = "Falta el motor de reproducción de servidores. Instálalo desde Ajustes → Plugins (repo del resolvedor universal de hosters) y reintenta.";
const MSG_NEEDS_BROWSER = "Este título solo se abre con navegador web y tu aparato no lo soporta. Prueba en el celular, otro servidor u otro título.";
const VIDEOAPI_BASE = "https://videoapi.la";
const VIDEOAPI_VIMEOS_RE = /https:\/\/vimeos\.net\/embed-[A-Za-z0-9]+\.html(?:\?cf=[^"'\s]*)?/gi;
let MASTER_POOL = [];
function serverLabel(name) { return SERVER_LABEL[name] || (name ? String(name) : "Servidor"); }
function langLabelOf(lang) { return LANG_LABEL[lang] || "Latino"; }
function sleepMs(ms) { return new Promise((res) => { let left = ms; const step = () => { const chunk = Math.min(5000, left); left -= chunk; try { kino.sleep(chunk).then(() => { if (left > 0) step(); else res(); }).catch(() => res()); } catch (e) { res(); } }; step(); }); }
function withCap(p, ms, dflt) { return Promise.race([ p.catch(() => dflt), sleepMs(ms).then(() => dflt) ]); }
function log() { try { kino.log.apply(kino, arguments); } catch (e) {} }
function pack(o) { return JSON.stringify(o); }
function unpack(ref) { if (ref && typeof ref === "object") return ref; try { const o = JSON.parse(ref); return o && typeof o === "object" ? o : {}; } catch (e) { return {}; } }
function sget(k) { try { const v = kino.storage.get(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
function sset(k, v, ttl) { try { kino.storage.set(k, JSON.stringify(v), ttl ? { ttlMs: ttl } : undefined); } catch (e) {} }
function mapLimit(items, n, fn) { return new Promise((resolve) => { const out = new Array(items.length); let i = 0, active = 0, done = 0; if (!items.length) { resolve(out); return; } const next = () => { while (active < n && i < items.length) { const idx = i++; active++; Promise.resolve(fn(items[idx], idx)).then((r) => { out[idx] = r; }).catch(() => { out[idx] = null; }).then(() => { active--; done++; if (done === items.length) resolve(out); else next(); }); } }; next(); }); }
const BAD_HOSTS = {};
function hostOf(url) { try { return new URL(url).hostname; } catch (e) { return ""; } }
function isBadHost(url) { const h = hostOf(url); const t = BAD_HOSTS[h]; return !!t && (Date.now() - t) < BAD_HOST_TTL_MS; }
function markBadHost(url) { const h = hostOf(url); if (h) BAD_HOSTS[h] = Date.now(); }
function goodMap() { return sget("gh") || {}; }
function bumpGood(srv) { if (!srv) return; const g = goodMap(); g[srv] = Math.min(10, (g[srv] || 0) + 1); sset("gh", g, IMDB_TTL); }
const VIDHIDE_FAM = /morencius|vidhide|filelion|lionsflix|dhcplay|dhtpre|kravaxxa|smoothpre|dintezuvio|minochinos|callistanise/i;
const WISH_FAM = /streamwish|strwish|embedwish|wishembed|awish|dwish|mwish|wishfast|sfastwish|flaswish|obeywish|cdnwish|asnwish|flastwish|jodwish|swhoi|swdyu|wishonly|playerwish|hlswish|iplayerhls|hlsflast|ghbrisk|cybervynx|streamhg|hlsflex|hglink|hgplaycdn|vibuxer|audinifer|yuguaab/i;
const VIDHIDE_MIRRORS = ["morencius.com", "smoothpre.com", "callistanise.com"];
const WISH_MIRRORS = ["vibuxer.com", "iplayerhls.com", "playerwish.com", "embedwish.com"];
async function getText(url, headers, timeoutMs, maxBytes) { if (!/^https?:\/\//i.test(String(url))) return null; const opts = { headers: headers || { "User-Agent": UA }, timeoutMs: timeoutMs || FETCH_MS }; if (maxBytes) opts.maxBytes = maxBytes; const r = await kino.fetch(url, opts); if (!r.ok) return null; return await r.text(); }
function resolveUrl(base, ref) { if (!ref) return ""; if (/^https?:\/\//i.test(ref)) return ref; if (ref[0] === "/") { const m = /^https?:\/\/[^/]+/i.exec(base); return (m ? m[0] : "") + ref; } return base.replace(/[^/]*$/, "") + ref; }
function bytesToStr(b) { let s = ""; for (let i = 0; i < b.length; i += 1024) s += String.fromCharCode.apply(null, b.slice(i, i + 1024)); return s; }
function strToBytes(s) { const o = []; for (let i = 0; i < s.length; i++) o.push(s.charCodeAt(i) & 255); return o; }
function bytesToHex(bytes) { let o = ""; for (let i = 0; i < bytes.length; i++) o += (bytes[i] & 255).toString(16).padStart(2, "0"); return o; }
function bytesToB64(bytes) { const B = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"; let o = ""; for (let i = 0; i < bytes.length; i += 3) { const a = bytes[i] & 255, b = i + 1 < bytes.length ? bytes[i + 1] & 255 : NaN, c = i + 2 < bytes.length ? bytes[i + 2] & 255 : NaN; o += B[a >> 2] + B[(a & 3) << 4 | (b || 0) >> 4]; o += Number.isNaN(b) ? "=" : B[(b & 15) << 2 | (c || 0) >> 6]; o += Number.isNaN(c) ? "=" : B[c & 63]; } return o; }
function hexToBytes(hex) { const o = []; for (let i = 0; i < hex.length; i += 2) o.push(parseInt(hex.substr(i, 2), 16)); return o; }
function b64decode(s) { const d = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"; const out = []; s = String(s).replace(/[^A-Za-z0-9+/]/g, ""); for (let i = 0; i < s.length; i += 4) { const c0 = d.indexOf(s[i]), c1 = d.indexOf(s[i + 1]), c2 = d.indexOf(s[i + 2]), c3 = d.indexOf(s[i + 3]); const n = (c0 << 18) | (c1 << 12) | ((c2 < 0 ? 0 : c2) << 6) | (c3 < 0 ? 0 : c3); out.push((n >> 16) & 255); if (c2 >= 0) out.push((n >> 8) & 255); if (c3 >= 0) out.push(n & 255); } return out; }
function qualityCap() { let cap = Number(kino.config.get("quality") || "1080") || 0; if (cap < 720 || cap > 1080) cap = 1080; return cap; }
const SHA_K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
function rotr(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
function sha256(bytes) { const H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]; const ml = bytes.length * 8; const msg = bytes.slice(); msg.push(0x80); while (msg.length % 64 !== 56) msg.push(0); const hi = Math.floor(ml / 0x100000000), lo = ml >>> 0; msg.push((hi>>>24)&255,(hi>>>16)&255,(hi>>>8)&255,hi&255,(lo>>>24)&255,(lo>>>16)&255,(lo>>>8)&255,lo&255); for (let i = 0; i < msg.length; i += 64) { const w = new Array(64); for (let t = 0; t < 16; t++) w[t] = ((msg[i+4*t]<<24)|(msg[i+4*t+1]<<16)|(msg[i+4*t+2]<<8)|msg[i+4*t+3])>>>0; for (let t = 16; t < 64; t++) { const s0 = rotr(w[t-15],7)^rotr(w[t-15],18)^(w[t-15]>>>3), s1 = rotr(w[t-2],17)^rotr(w[t-2],19)^(w[t-2]>>>10); w[t] = (w[t-16]+s0+w[t-7]+s1)>>>0; } let a=H[0],b=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],h=H[7]; for (let t = 0; t < 64; t++) { const S1=rotr(e,6)^rotr(e,11)^rotr(e,25), ch=(e&f)^((~e)&g), t1=(h+S1+ch+SHA_K[t]+w[t])>>>0, S0=rotr(a,2)^rotr(a,13)^rotr(a,22), mj=(a&b)^(a&c)^(b&c), t2=(S0+mj)>>>0; h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0; } H[0]=(H[0]+a)>>>0;H[1]=(H[1]+b)>>>0;H[2]=(H[2]+c)>>>0;H[3]=(H[3]+d)>>>0;H[4]=(H[4]+e)>>>0;H[5]=(H[5]+f)>>>0;H[6]=(H[6]+g)>>>0;H[7]=(H[7]+h)>>>0; } const out = []; for (let t = 0; t < 8; t++) out.push((H[t]>>>24)&255,(H[t]>>>16)&255,(H[t]>>>8)&255,H[t]&255); return out; }
const SBOX = [0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16];
const RBOX = (function(){ const r = new Array(256); for (let i = 0; i < 256; i++) r[SBOX[i]] = i; return r; })();
const RCON = [0x01,0x02,0x04,0x08,0x10,0x20,0x40,0x80,0x1b,0x36];
function gmul(a, b) { let p = 0; for (let i = 0; i < 8; i++) { if (b & 1) p ^= a; const hi = a & 0x80; a = (a << 1) & 0xff; if (hi) a ^= 0x1b; b >>= 1; } return p & 0xff; }
function expandKey(key) { if (!key || key.length !== 32) return null; const w = []; for (let i = 0; i < 8; i++) w.push([key[4*i]&255,key[4*i+1]&255,key[4*i+2]&255,key[4*i+3]&255]); for (let i = 8; i < 60; i++) { let t = w[i-1].slice(); if (i % 8 === 0) { t = [SBOX[t[1]]&255,SBOX[t[2]]&255,SBOX[t[3]]&255,SBOX[t[0]]&255]; t[0] ^= RCON[i/8 - 1]; } else if (i % 8 === 4) { t = [SBOX[t[0]]&255,SBOX[t[1]]&255,SBOX[t[2]]&255,SBOX[t[3]]&255]; } w[i] = [w[i-8][0]^t[0],w[i-8][1]^t[1],w[i-8][2]^t[2],w[i-8][3]^t[3]]; } return w; }
function addRoundKey(s, w, off) { for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) s[c*4+r] ^= w[off+c][r]; }
function invSubBytes(s) { for (let i = 0; i < 16; i++) s[i] = RBOX[s[i]]; }
function invShiftRows(s) { const t = s.slice(); for (let r = 1; r < 4; r++) for (let c = 0; c < 4; c++) s[c*4+r] = t[((c - r + 4) % 4)*4 + r]; }
function invMixColumns(s) { for (let c = 0; c < 4; c++) { const a0=s[c*4],a1=s[c*4+1],a2=s[c*4+2],a3=s[c*4+3]; s[c*4]=gmul(a0,14)^gmul(a1,11)^gmul(a2,13)^gmul(a3,9); s[c*4+1]=gmul(a0,9)^gmul(a1,14)^gmul(a2,11)^gmul(a3,13); s[c*4+2]=gmul(a0,13)^gmul(a1,9)^gmul(a2,14)^gmul(a3,11); s[c*4+3]=gmul(a0,11)^gmul(a1,13)^gmul(a2,9)^gmul(a3,14); } }
function invBlock(b, w) { addRoundKey(b, w, 56); for (let r = 13; r >= 1; r--) { invSubBytes(b); invShiftRows(b); addRoundKey(b, w, r*4); invMixColumns(b); } invSubBytes(b); invShiftRows(b); addRoundKey(b, w, 0); return b; }
function aesCbcDecrypt(data, iv, w) { const out = []; let prev = iv.slice(); for (let i = 0; i + 16 <= data.length; i += 16) { const blk = data.slice(i, i+16), dec = invBlock(blk.slice(), w); for (let j = 0; j < 16; j++) out.push(dec[j] ^ prev[j]); prev = blk; } let pad = out[out.length-1]; if (pad < 1 || pad > 16) pad = 0; return out.slice(0, out.length - pad); }
function deriveKeyHex(challenge, salt) { if (kino.crypto && typeof kino.crypto.hash === "function") { try { const hex = String(kino.crypto.hash("sha256", challenge + salt, { outputEncoding: "hex" })).toLowerCase(); if (/^[0-9a-f]{64}$/.test(hex)) return hex; } catch (e) { log("crypto.hash err", e.message); } } return bytesToHex(sha256(strToBytes(challenge + salt))); }
function decryptLink(b64, keyHex) { const raw = b64decode(b64); if (!raw || raw.length < 32) { log("b64 short", raw && raw.length); return null; } const ivBytes = raw.slice(0, 16); const ctBytes = raw.slice(16); const w = expandKey(hexToBytes(keyHex)); if (w) { try { const plain = aesCbcDecrypt(ctBytes, ivBytes, w); const s = bytesToStr(plain).replace(/`/g, "").trim(); if (/^https?:\/\//i.test(s)) { log("manual OK", s.slice(0, 55)); return s; } } catch (e) { log("manual err", e.message); } } if (kino.crypto && typeof kino.crypto.decrypt === "function") { try { const plain = String(kino.crypto.decrypt("aes-256-cbc", { key: keyHex, keyEncoding: "hex", iv: bytesToHex(ivBytes), ivEncoding: "hex", data: bytesToB64(ctBytes), inputEncoding: "base64", outputEncoding: "utf8" })); const s = plain.replace(/`/g, "").trim(); if (/^https?:\/\//i.test(s)) { log("kino.crypto OK", s.slice(0, 55)); return s; } } catch (e) { log("kino.crypto err", e && e.message ? e.message : e); } } return null; }
function extractPedia(html) { const start = html.indexOf("dataLink"); if (start < 0) return null; const ob = html.indexOf("[", start); if (ob < 0) return null; let depth = 0, inStr = false, esc = false, end = -1; for (let i = ob; i < html.length; i++) { const c = html[i]; if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; } if (c === '"') { inStr = true; continue; } if (c === "[") depth++; else if (c === "]") { depth--; if (depth === 0) { end = i; break; } } } if (end < 0) return null; let arr; try { arr = JSON.parse(html.slice(ob, end + 1)); } catch (e) { log("JSON.parse:", e.message); return null; } const ch = /LINK_CHALLENGE\s*=\s*'([^']+)'/.exec(html); const sa = /LINK_SALT\s*=\s*'([^']+)'/.exec(html); const challenge = ch ? ch[1] : "b9fc7b891e8d9aa74d78f8475db3878c"; const salt = sa ? sa[1] : "6d07665b9850a0db"; return { arr: arr, keyHex: deriveKeyHex(challenge, salt) }; }
function pickEmbeds(arr, lang) { const file = arr.find((f) => f.video_language === lang) || arr[0]; if (!file || !file.sortedEmbeds) return []; const byName = {}; file.sortedEmbeds.forEach((s) => { if (s && s.servername) byName[s.servername] = s; }); const order = PRIMARY_ORDER.concat(EXTRA_ORDER); const picked = []; for (const n of order) { if (byName[n] && picked.indexOf(byName[n]) < 0) picked.push(byName[n]); } for (const s of file.sortedEmbeds) { if (picked.length >= MAX_EMBEDS) break; if (s && s.servername && picked.indexOf(s) < 0) picked.push(s); } return picked.slice(0, MAX_EMBEDS); }
function unpackPE(src) { const m = /\}\('(.*)', *(\d+|\[\]), *(\d+), *'(.*)'\.split\('\|'\), *(\d+), *(.*)\)\)/s.exec(String(src)); if (!m) return ""; const payload = m[1]; const radix = m[2] === "[]" ? 62 : parseInt(m[2], 10); const symtab = m[4].split("|"); const ALPHA = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"; function unbase(s) { if (radix <= 36) return parseInt(s, radix); let ret = 0; const rev = String(s).split("").reverse(); for (let i = 0; i < rev.length; i++) { const v = ALPHA.indexOf(rev[i]); ret += Math.pow(radix, i) * (v < 0 ? 0 : v); } return ret; } try { return payload.replace(/\b\w+\b/g, (w) => symtab[unbase(w)] || w); } catch (e) { return ""; } }
function findPackedM3u8(up) { if (!up) return null; for (const k of ["hls4", "hls3", "hls2"]) { const m = new RegExp('"' + k + '"\\s*:\\s*"(https?:[^"]+)"').exec(up); if (m) return m[1].replace(/\\\//g, "/"); } let m = /file\s*:\s*"(https?:[^"]+\.m3u8[^"]*)"/.exec(up); if (m) return m[1].replace(/\\\//g, "/"); m = /https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/.exec(up); if (m) return m[0].replace(/\\\//g, "/"); return null; }
function findM3u8(html) { let m = /https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i.exec(html); if (m) return m[0].replace(/\\\//g, "/"); m = /https?:\/\/morencius\.com\/stream\/[^"'\s\\]+/i.exec(html); if (m) return m[0].replace(/\\\//g, "/"); return null; }
function mimeGuess(u) { if (/\.m3u8/i.test(u)) return HLS_MIME; if (/\.mp4|\.m4v|videoplayback/i.test(u)) return "video/mp4"; return undefined; }
function _vimeosStreams(html) { const text = String(html || "").replace(/\\\/"/g, '"').replace(/\\"/g, '"'); const found = []; const re = /https?:\/\/[^"'\s<>\\]+\.m3u8[^"'\s<>\\]*/gi; let m; while ((m = re.exec(text)) !== null) { let u = m[0].replace(/[\\",;]+$/, ""); if (u.startsWith("http") && found.indexOf(u) < 0) found.push(u); } return found; }
function _vimeosGrant(html) { const text = String(html || "").replace(/\\\/"/g, '"').replace(/\\"/g, '"'); const m = /"credential"\s*:\s*"([0-9a-f]{64})"/i.exec(text); return m ? { "X-XVS-Playback": m[1] } : {}; }
function _vimeosForm(html) { const fm = /<form[^>]*id=["']playback["'][^>]*>[\s\S]*?<\/form>/i.exec(html || ""); if (!fm) return { action: "", data: {} }; const block = fm[0]; const am = /<form[^>]*\baction=["']([^"']+)["']/i.exec(block); if (!am) return { action: "", data: {} }; const data = {}; const inputs = block.match(/<input\b[^>]*>/gi) || []; for (const tag of inputs) { const nm = /\bname=["']([^"']+)["']/i.exec(tag); if (!nm) continue; const vm = /\bvalue=["']([^"']*)["']/i.exec(tag); data[nm[1]] = vm ? vm[1].replace(/&amp;/g, "&") : ""; } return { action: am[1].replace(/&amp;/g, "&"), data: data }; }
function _encodeForm(data) { const parts = []; for (const k in data) parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(data[k])); return parts.join("&"); }
async function resolveVimeosSource(embedUrl, referer) {
  const hdrBase = { "User-Agent": UA, "Referer": referer || "https://videoapi.la/", "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Accept-Language": "es-419,es;q=0.9,en;q=0.8" };
  try {
    const r1 = await kino.fetch(embedUrl, { headers: hdrBase, timeoutMs: VIDEOAPI_MS });
    if (r1.ok) {
      const html1 = await r1.text();
      let streams = _vimeosStreams(html1);
      if (streams.length) { log("vimeos OK (directo)"); return { streams: streams, headers: _vimeosGrant(html1) }; }
      const form = _vimeosForm(html1);
      if (form.action) {
        const postUrl = resolveUrl(embedUrl, form.action);
        try {
          const r2 = await kino.fetch(postUrl, { method: "POST", headers: Object.assign({}, hdrBase, { "Content-Type": "application/x-www-form-urlencoded", "Origin": "https://vimeos.net" }), body: _encodeForm(form.data), timeoutMs: VIDEOAPI_MS });
          if (r2.ok) { const html2 = await r2.text(); streams = _vimeosStreams(html2); if (streams.length) { log("vimeos OK (playback POST)"); return { streams: streams, headers: _vimeosGrant(html2) }; } }
        } catch (e) { log("vimeos POST fail", e && e.message); }
      }
      const nested = /https?:\/\/(?:www\.)?vimeos\.net\/embed-[A-Za-z0-9]+\.html[^"'\s<>]*/i.exec(html1);
      if (nested && nested[0] !== embedUrl) {
        try { const r3 = await kino.fetch(nested[0], { headers: Object.assign({}, hdrBase, { "Referer": embedUrl }), timeoutMs: VIDEOAPI_MS }); if (r3.ok) { const html3 = await r3.text(); const s3 = _vimeosStreams(html3); if (s3.length) { log("vimeos OK (anidado)"); return { streams: s3, headers: _vimeosGrant(html3) }; } } } catch (e) {}
      }
    } else { log("vimeos page http", r1.status); }
  } catch (e) { log("resolveVimeosSource error", e && e.message); }
  return { streams: [], headers: {} };
}
// v1.13.0: sonda ESTRICTA. GET completo pequeno con los headers del reproductor.
// 404/403/5xx => muerto. Prueba primer Y medio segmento.
async function probeSeg(abs, headers) {
  for (let a = 0; a < 2; a++) {
    try {
      const r = await kino.fetch(abs, { headers: headers, timeoutMs: PROBE_MS, maxBytes: MAX_BYTES_PROBE });
      const st = r && r.status;
      if (st >= 200 && st < 400) return true;
      if (st === 404 || st === 410 || st === 403) return false;
      if (st >= 500) return false;
      return true;
    } catch (e) {}
  }
  return false;
}
async function streamHealthy(variantUrl, headers) {
  try {
    if (isBadHost(variantUrl)) { log("host en cache mala", hostOf(variantUrl)); return false; }
    const hdrs = headers || { "User-Agent": UA };
    let body;
    try { body = await getText(variantUrl, hdrs, PROBE_MS, MAX_BYTES_PLAYLIST); } catch (e) { log("host inaccesible en sonda", hostOf(variantUrl)); markBadHost(variantUrl); return false; }
    if (!body) { markBadHost(variantUrl); return false; }
    let base = variantUrl;
    let segs = [];
    if (body.indexOf("#EXT-X-STREAM-INF:") >= 0) {
      const ls = body.split(/\r?\n/); let v = null;
      for (let i = 0; i < ls.length; i++) { if (ls[i].indexOf("#EXT-X-STREAM-INF:") === 0) { const n = ls[i+1]; if (n && n.charAt(0) !== "#") { v = n; break; } } }
      if (!v) return true;
      const vurl = resolveUrl(variantUrl, v);
      let vb; try { vb = await getText(vurl, hdrs, PROBE_MS, MAX_BYTES_PLAYLIST); } catch (e) { log("master->variante inaccesible", hostOf(vurl)); markBadHost(variantUrl); return false; }
      if (!vb) { markBadHost(variantUrl); return false; }
      body = vb; base = vurl;
    }
    const lines = body.split(/\r?\n/);
    for (const l of lines) { if (l && l.charAt(0) !== "#") segs.push(l); }
    if (!segs.length) return true;
    const toCheck = [segs[0]];
    if (segs.length > 2) toCheck.push(segs[Math.floor(segs.length / 2)]);
    for (const seg of toCheck) {
      const ok = await probeSeg(resolveUrl(base, seg), hdrs);
      if (!ok) { log("segmento muerto", base.slice(0, 40)); markBadHost(variantUrl); return false; }
    }
    return true;
  } catch (e) { return false; }
}
async function pinQuality(url, referer) {
  try {
    const cap = qualityCap();
    const body = await getText(url, { "User-Agent": UA, "Referer": referer }, FETCH_MS, MAX_BYTES_PLAYLIST);
    if (!body) return null;
    if (body.indexOf("#EXT-X-STREAM-INF:") < 0) return { url: url, height: 0, muxed: true };
    const lines = body.split(/\r?\n/); let best = null;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].indexOf("#EXT-X-STREAM-INF:") !== 0) continue;
      const res = /RESOLUTION=(\d+)x(\d+)/.exec(lines[i]); const next = lines[i+1];
      if (!next || next.indexOf("#") === 0) continue;
      const h = res ? Number(res[2]) : 0;
      if (h > cap) continue;
      if (!best || h > best.h) best = { h: h, url: resolveUrl(url, next) };
    }
    const am = /#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO[^\r\n]*URI="([^"]+)"/.exec(body);
    if (am) {
      if (best && best.h >= MIN_HEIGHT) { log("master sintetizado: video", best.h + "p", "+ audio aparte"); return { url: best.url, height: best.h, muxed: true, audio: resolveUrl(url, am[1]) }; }
      log("master REAL (audio) -> pool ultimo recurso");
      return { url: url, height: 0, muxed: false };
    }
    if (!best) return { url: url, height: 0, muxed: true };
    if (best.h < MIN_HEIGHT) { log("pin descarta lowq", best.h); return null; }
    log("pinned", best.h + "p", best.url.slice(0, 50));
    return { url: best.url, height: best.h, muxed: true };
  } catch (e) { log("pinQuality err", (e && e.message) || e); return null; }
}
function mirrorUrls(url) { let h; try { h = new URL(url).hostname.replace(/^www\./, ""); } catch (e) { return []; } const idm = /\/(?:embed|e|v|d)\/([A-Za-z0-9]+)/.exec(url); if (!idm) return []; const id = idm[1]; const out = []; if (VIDHIDE_FAM.test(h)) { for (const m of VIDHIDE_MIRRORS) { if (m !== h) { out.push("https://" + m + "/v/" + id); out.push("https://" + m + "/embed/" + id); } } } else if (WISH_FAM.test(h)) { for (const m of WISH_MIRRORS) { if (m !== h) out.push("https://" + m + "/e/" + id); } } return out.slice(0, 1); }
function streamFromPinned(pinned, referer, label, baseStream) {
  let s;
  if (baseStream) { s = baseStream; s.url = pinned.url; } else { s = { url: pinned.url, mime: HLS_MIME, headers: { Referer: referer, "User-Agent": UA } }; }
  if (!s.mime) s.mime = HLS_MIME;
  if (!s.headers) s.headers = { Referer: referer, "User-Agent": UA };
  if (pinned.audio) s.audioTracks = [{ lang: "es", url: pinned.audio, label: "Latino" }];
  if (pinned.height && pinned.audio) s.label = (label + " · " + pinned.height + "p + audio").slice(0, 48);
  else if (pinned.height) s.label = (label + " · " + pinned.height + "p").slice(0, 48);
  else if (pinned.muxed === false) s.label = (label + " · master audio").slice(0, 48);
  if (!s.label || s.label.indexOf("undefined") >= 0) s.label = (label || "Servidor").slice(0, 48);
  s._height = pinned.height; s._muxed = pinned.muxed;
  return s;
}
async function viaDirect(embedUrl, referer, label) {
  const urls = [embedUrl].concat(mirrorUrls(embedUrl));
  const cap = qualityCap();
  let best = null;
  for (const u of urls) {
    let eh = null;
    try { eh = await getText(u, { "User-Agent": UA, "Referer": referer, "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Accept-Language": "es-ES,es;q=0.9,en-US;q=0.8" }, FETCH_MS, MAX_BYTES_HTML); } catch (e) { eh = null; }
    if (!eh) continue;
    let m3u8 = findM3u8(eh);
    if (!m3u8) { const pm = /p,a,c,k,e,d[\s\S]*?<\/script>/.exec(eh); if (pm) m3u8 = findPackedM3u8(unpackPE(pm[0])); }
    if (!m3u8) continue;
    const pinned = await pinQuality(resolveUrl(u, m3u8), u);
    if (!pinned) continue;
    const hd = { "User-Agent": UA, "Referer": u };
    const s = streamFromPinned(pinned, u, label, { mime: HLS_MIME, headers: hd });
    if (pinned.muxed === false) { MASTER_POOL.push(s); continue; }
    if (!(await streamHealthy(pinned.url, hd))) { log("direct descarta host muerto", u.slice(0, 40)); continue; }
    s._healthy = true;
    if (!best || pinned.height > (best._height || 0)) best = s;
    if (best && best._height === cap) break;
  }
  if (best) { log("direct OK", best.url.slice(0, 42)); return best; }
  return null;
}
let _resolverUp = null;
async function probeResolver() { if (_resolverUp !== null) return _resolverUp; try { await kino.plugins.call("resolver", "normalizeHost", { url: "https://probe.invalid/" }); _resolverUp = true; } catch (err) { _resolverUp = !((err && err.code) === "provider_missing"); } log("resolverUp", _resolverUp); return _resolverUp; }
async function rankEmbeds(dec) { try { const urls = dec.map((x) => x.url); const r = await withCap(kino.plugins.call("resolver", "rank", { urls: urls }), 1200, null); const sc = r && Array.isArray(r.scores) ? r.scores : null; if (sc && sc.length === urls.length) { const kept = dec.map((x, i) => ({ x: x, s: typeof sc[i] === "number" ? sc[i] : 0 })).filter((o) => o.s >= 0); kept.sort((a, b) => b.s - a.s); log("rank", kept.map((o) => o.x.srv.servername + ":" + o.s).join(",")); if (kept.length) return { list: kept.map((o) => o.x), allowed: true }; } return { list: dec, allowed: true }; } catch (e) { const code = e && e.code ? e.code : ""; log("rank err", code || e.message); if (code === "not_allowed") return { list: dec, allowed: false }; return { list: dec, allowed: true }; } }
function resolverStream(s, defaultReferer, baseLabel) { if (!s || !s.url || !/^https?:\/\//i.test(s.url)) return null; if (s.kind === "bytes") { log("skip bytes stream"); return null; } const hdrs = {}; if (Array.isArray(s.headers)) for (const h of s.headers) { if (h && h.name && h.value != null) hdrs[h.name] = String(h.value); } if (s.referer && !hdrs.Referer) hdrs.Referer = s.referer; if (!hdrs.Referer) hdrs.Referer = defaultReferer; if (!hdrs["User-Agent"]) hdrs["User-Agent"] = UA; const stream = { url: s.url, headers: hdrs }; const mime = s.mime || (s.kind === "hls" ? HLS_MIME : mimeGuess(s.url)); if (mime) stream.mime = mime; let label = baseLabel; if (s.server) label += " · " + serverLabel(String(s.server).toLowerCase()); stream.label = label.slice(0, 48); return stream; }
function attachSubs(stream, res) { if (stream && res && Array.isArray(res.subtitles) && res.subtitles.length) { stream.subtitles = res.subtitles.map((x) => ({ url: x.url, lang: x.lang || "es", label: x.label || "Sub" })); } return stream; }
async function viaResolver(embedUrl, referer, label) {
  const cap = qualityCap();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await kino.plugins.call("resolver", "resolve", { url: embedUrl, referer: referer });
      if (!res || !Array.isArray(res.streams) || !res.streams.length) { log("resolver empty", (res && res.error) || "empty"); return null; }
      let best = null;
      const n = Math.min(res.streams.length, 3);
      for (let i = 0; i < n; i++) {
        const base = resolverStream(res.streams[i], referer, label);
        if (!base) continue;
        const ref2 = base.headers.Referer || referer;
        if (isBadHost(base.url)) continue;
        const pinned = await pinQuality(base.url, ref2);
        if (!pinned) continue;
        const main = streamFromPinned(pinned, ref2, label, base);
        if (pinned.muxed === false) { MASTER_POOL.push(main); continue; }
        if (!(await streamHealthy(pinned.url, base.headers))) { log("resolver descarta host muerto", hostOf(pinned.url)); continue; }
        main._healthy = true;
        if (!best || pinned.height > (best._height || 0)) best = attachSubs(main, res);
        if (best && best._height === cap) break;
      }
      if (best) { log("resolver OK", (best._height || 0) + "p", (best.url || "").slice(0, 55)); return best; }
      log("resolver sin candidatos sanos");
      return null;
    } catch (e) { const code = e && e.code ? e.code : ""; log("resolver call err", code || (e && e.message)); if (code !== "timeout" && code !== "network") return null; }
  }
  return null;
}
async function tryVideoapi(ref) {
  const o = unpack(ref); const isSeries = o.k === "series";
  const tmdbId = Number(o.t); if (!tmdbId) return null;
  log("videoapi intentando tmdb", tmdbId, isSeries ? "S" + (o.s || 1) + "E" + (o.e || 1) : "movie");
  const page = isSeries ? VIDEOAPI_BASE + "/e/tv/" + tmdbId + "/" + Number(o.s || 1) + "/" + Number(o.e || 1) : VIDEOAPI_BASE + "/e/movie/" + tmdbId;
  try {
    const r = await kino.fetch(page, { headers: { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Accept-Language": "es-419,es;q=0.9,en;q=0.8" }, timeoutMs: VIDEOAPI_MS });
    if (!r.ok) { log("videoapi page fail", r.status); return null; }
    const html = await r.text();
    const embeds = (html.match(VIDEOAPI_VIMEOS_RE) || []).map((u) => u.trim()).filter(Boolean);
    if (!embeds.length) { const mm = /vimeos\.net\/embed-([A-Za-z0-9]+)\.html/i.exec(html); if (mm) embeds.push("https://vimeos.net/embed-" + mm[1] + ".html"); }
    if (!embeds.length) { log("videoapi no embeds"); return null; }
    const sorted = embeds.sort((a, b) => (b.indexOf("?cf=") >= 0 ? 0 : 1) - (a.indexOf("?cf=") >= 0 ? 0 : 1));
    for (const emb of sorted.slice(0, 2)) {
      try {
        const got = await resolveVimeosSource(emb, page);
        if (!got.streams.length) { log("videoapi vimeos sin m3u8", emb.slice(0, 45)); continue; }
        const pinned = await pinQuality(got.streams[0], emb);
        if (!pinned) continue;
        const mergedHeaders = Object.assign({ "User-Agent": UA, "Referer": "https://vimeos.net/" }, got.headers || {});
        const s = streamFromPinned(pinned, emb, "videoapi", { mime: HLS_MIME, headers: mergedHeaders });
        if (pinned.muxed === false) { MASTER_POOL.push(s); continue; }
        if (!(await streamHealthy(pinned.url, mergedHeaders))) { log("videoapi host muerto"); continue; }
        s._healthy = true; s._server = "videoapi";
        log("videoapi OK (pineado)", (pinned.height || 0) + "p", s.url.slice(0, 50));
        return s;
      } catch (e) { log("videoapi embed fail", e && e.message); }
    }
  } catch (e) { log("videoapi error", e && e.message); }
  return null;
}
function firstAny(tasks) { return new Promise((done) => { let pending = tasks.length, settled = false; if (!pending) { done(null); return; } tasks.forEach((t) => t.then((r) => { if (settled) return; if (r) { settled = true; done(r); return; } pending -= 1; if (pending === 0) { settled = true; done(null); } }).catch(() => { pending -= 1; if (pending === 0 && !settled) { settled = true; done(null); } })); }); }
function scoreOf(res, cap) { const h = res._height || 0; const mux = res._muxed !== false; let s = 0; if (h === cap) s += 4; else if (h >= MIN_HEIGHT) s += 2; else if (h === 0) s += 1; if (mux) s += 1; return s; }
function firstValidPreferring(tasks, cap) {
  const IDEAL = 5;
  return new Promise((done) => {
    let pending = tasks.length, settled = false, fallback = null, extended = false;
    const finish = () => { if (!settled) { settled = true; done(fallback); } };
    if (!pending) { done(null); return; }
    const atDeadline = () => {
      if (settled) return;
      if (fallback && fallback._muxed === false && pending > 0 && !extended) { extended = true; log("prorroga 2s: esperando un 1080 fijo antes del master"); sleepMs(DEADLINE_EXTENSION_MS).then(atDeadline); return; }
      finish();
    };
    sleepMs(RESOLVE_DEADLINE_MS).then(atDeadline);
    tasks.forEach((t) => t.then((res) => {
      if (settled) return;
      if (res) {
        if (scoreOf(res, cap) === IDEAL) { settled = true; done(res); return; }
        if (!fallback || scoreOf(res, cap) > scoreOf(fallback, cap)) fallback = res;
      }
      pending -= 1;
      if (pending === 0) finish();
    }).catch(() => { pending -= 1; if (pending === 0 && !settled) finish(); }));
  });
}
function pickStreamFrom(list, resolverOk, ref) {
  return firstValidPreferring(list.map((x, i) => (async () => {
    const t0 = Date.now();
    const tasks = [ viaDirect(x.url, PEDIA + "/", x.label).catch(() => null) ];
    if (resolverOk) tasks.push(viaResolver(x.url, PEDIA + "/", x.label).catch(() => null));
    if (i === 0 && ref) tasks.push(tryVideoapi(ref).catch(() => null));
    const s = await firstAny(tasks);
    if (s) s._server = s._server || x.srv.servername;
    log("embed", x.srv.servername, (Date.now() - t0) + "ms");
    return s;
  })().catch(() => null)), qualityCap());
}
async function tmdb(path, params) { await null; const lang = (params && params.language) || "es-MX"; if (typeof kino.tmdb === "function") { try { return await kino.tmdb(path, params || {}); } catch (e) { log("kino.tmdb:", e.message); } } const key = String(kino.config.get("tmdbKey") || "").trim(); if (!key) throw kino.error("unavailable", "sin llave de TMDB", { userMessage: "Escribe tu llave de TMDB en Configurar." }); let url = "https://api.themoviedb.org/3" + path + "?api_key=" + encodeURIComponent(key) + "&language=" + encodeURIComponent(lang); if (params) for (const k in params) { if (k !== "language") url += "&" + k + "=" + encodeURIComponent(params[k]); } const r = await kino.fetch(url); if (!r.ok) throw kino.error("network", "TMDB " + r.status); return await r.json(); }
function toItem(r, kindForced) { const kind = kindForced || (r.media_type === "tv" ? "series" : "movie"); const year = String(r.release_date || r.first_air_date || "").slice(0, 4); return { id: "t"+r.id, ref: pack({ k: kind, t: r.id, ti: r.title||r.name||"", ot: r.original_title||r.original_name||"" }), title: String(r.title||r.name||"Sin título"), kind: kind, year: year||undefined, poster: r.poster_path ? "https://image.tmdb.org/t/p/w500"+r.poster_path : undefined, backdrop: r.backdrop_path ? "https://image.tmdb.org/t/p/w1280"+r.backdrop_path : undefined, overview: r.overview||undefined, originalTitle: r.original_title||r.original_name||undefined, rating: typeof r.vote_average==="number" ? Math.round(r.vote_average*10)/10 : undefined, ids: { tmdb: r.id }, badges: ["Latino"] }; }
export async function search(query) { const q = String(query.q || "").trim(); if (!q) return []; const data = await tmdb("/search/multi", { query: q, include_adult: false }); const res = (data.results || []).filter((r) => (r.media_type === "movie" || r.media_type === "tv") && r.id); res.sort((a, b) => (b.popularity || 0) - (a.popularity || 0)); return res.slice(0, 40).map((r) => toItem(r)); }
async function searchKind(kind, query) { const q = String(query.q || "").trim(); if (!q) return []; const data = await tmdb("/search/" + kind, { query: q, include_adult: false }); const res = (data.results || []).filter((r) => r && r.id); res.sort((a, b) => (b.popularity || 0) - (a.popularity || 0)); return res.slice(0, 40).map((r) => toItem(r, kind === "tv" ? "series" : "movie")); }
export async function scopedSearch(ref, query) { await null; const r = String(ref || ""); if (r === "all-movie") return searchKind("movie", query); if (r === "all-tv") return searchKind("tv", query); return search(query); }
const HOME_ROWS = [ { id: "all-movie", title: "Todas las películas", genre: "peliculas", path: "/discover/movie", params: { sort_by: "popularity.desc" }, kind: "movie" }, { id: "all-tv", title: "Todas las series", genre: "series", path: "/discover/tv", params: { sort_by: "popularity.desc" }, kind: "series" }, { id: "trend-movie", title: "Películas tendencia", genre: "peliculas", path: "/trending/movie/week", kind: "movie" }, { id: "now-movie", title: "Estrenos de cine", genre: "peliculas", path: "/movie/now_playing", kind: "movie" }, { id: "pop-movie", title: "Películas populares", genre: "peliculas", path: "/movie/popular", kind: "movie" }, { id: "top-movie", title: "Películas mejor valoradas", genre: "peliculas", path: "/movie/top_rated", kind: "movie" }, { id: "gen-accion", title: "Acción", genre: "peliculas", path: "/discover/movie", params: { with_genres: "28" }, kind: "movie" }, { id: "gen-aventura", title: "Aventura", genre: "peliculas", path: "/discover/movie", params: { with_genres: "12" }, kind: "movie" }, { id: "gen-anim", title: "Animación", genre: "peliculas", path: "/discover/movie", params: { with_genres: "16" }, kind: "movie" }, { id: "gen-comedia", title: "Comedia", genre: "peliculas", path: "/discover/movie", params: { with_genres: "35" }, kind: "movie" }, { id: "gen-crimen", title: "Crimen", genre: "peliculas", path: "/discover/movie", params: { with_genres: "80" }, kind: "movie" }, { id: "gen-doc", title: "Documentales", genre: "peliculas", path: "/discover/movie", params: { with_genres: "99" }, kind: "movie" }, { id: "gen-drama", title: "Drama", genre: "peliculas", path: "/discover/movie", params: { with_genres: "18" }, kind: "movie" }, { id: "gen-familia", title: "Familia", genre: "peliculas", path: "/discover/movie", params: { with_genres: "10751" }, kind: "movie" }, { id: "gen-fantasia", title: "Fantasía", genre: "peliculas", path: "/discover/movie", params: { with_genres: "14" }, kind: "movie" }, { id: "gen-historia", title: "Historia", genre: "peliculas", path: "/discover/movie", params: { with_genres: "36" }, kind: "movie" }, { id: "gen-terror", title: "Terror", genre: "peliculas", path: "/discover/movie", params: { with_genres: "27" }, kind: "movie" }, { id: "gen-misterio", title: "Misterio", genre: "peliculas", path: "/discover/movie", params: { with_genres: "9648" }, kind: "movie" }, { id: "gen-romance", title: "Romance", genre: "peliculas", path: "/discover/movie", params: { with_genres: "10749" }, kind: "movie" }, { id: "gen-scifi", title: "Ciencia ficción", genre: "peliculas", path: "/discover/movie", params: { with_genres: "878" }, kind: "movie" }, { id: "gen-thriller", title: "Thriller", genre: "peliculas", path: "/discover/movie", params: { with_genres: "53" }, kind: "movie" }, { id: "gen-guerra", title: "Guerra", genre: "peliculas", path: "/discover/movie", params: { with_genres: "10752" }, kind: "movie" }, { id: "gen-western", title: "Western", genre: "peliculas", path: "/discover/movie", params: { with_genres: "37" }, kind: "movie" }, { id: "trend-tv", title: "Series tendencia", genre: "series", path: "/trending/tv/week", kind: "series" }, { id: "pop-tv", title: "Series populares", genre: "series", path: "/tv/popular", kind: "series" }, { id: "top-tv", title: "Series mejor valoradas", genre: "series", path: "/tv/top_rated", kind: "series" }, { id: "gen-accion-tv", title: "Acción y aventura (series)", genre: "series", path: "/discover/tv", params: { with_genres: "10759" }, kind: "series" }, { id: "gen-anim-tv", title: "Animación (series)", genre: "series", path: "/discover/tv", params: { with_genres: "16" }, kind: "series" }, { id: "gen-comedia-tv", title: "Comedia (series)", genre: "series", path: "/discover/tv", params: { with_genres: "35" }, kind: "series" }, { id: "gen-crimen-tv", title: "Crimen (series)", genre: "series", path: "/discover/tv", params: { with_genres: "80" }, kind: "series" }, { id: "gen-doc-tv", title: "Documentales (series)", genre: "series", path: "/discover/tv", params: { with_genres: "99" }, kind: "series" }, { id: "gen-drama-tv", title: "Drama (series)", genre: "series", path: "/discover/tv", params: { with_genres: "18" }, kind: "series" }, { id: "gen-kids-tv", title: "Infantil (series)", genre: "series", path: "/discover/tv", params: { with_genres: "10762" }, kind: "series" }, { id: "gen-misterio-tv", title: "Misterio (series)", genre: "series", path: "/discover/tv", params: { with_genres: "9648" }, kind: "series" }, { id: "gen-scifi-tv", title: "Sci-Fi y fantasía (series)", genre: "series", path: "/discover/tv", params: { with_genres: "10765" }, kind: "series" }, { id: "gen-western-tv", title: "Western (series)", genre: "series", path: "/discover/tv", params: { with_genres: "37" }, kind: "series" } ];
async function loadRowItems(row, page) { let d = await tmdb(row.path, Object.assign({ page: page }, row.params || {})); let items = (d.results || []).slice(0, 20).map((r) => toItem(r, row.kind)); if (!items.length) { try { d = await tmdb(row.path, Object.assign({ page: page, language: "en-US" }, row.params || {})); items = (d.results || []).slice(0, 20).map((r) => toItem(r, row.kind)); } catch (e) {} } return items; }
async function loadRowCached(row) { const c = sget("home:row:" + row.id); if (c && c.at && Date.now() - c.at < HOME_TTL && Array.isArray(c.items) && c.items.length) return c.items; const items = await loadRowItems(row, 1); if (items.length) sset("home:row:" + row.id, { at: Date.now(), items: items }, HOME_TTL); return items; }
export async function home() { await null; const cached = sget("home:all"); if (cached && cached.at && Date.now() - cached.at < HOME_TTL && Array.isArray(cached.rows) && cached.rows.length) return cached.rows; const results = await mapLimit(HOME_ROWS, HOME_CONC, async (row) => { try { const items = await loadRowCached(row); if (!items.length) return null; return { id: row.id, title: row.title, genre: row.genre, ref: row.id, items: items }; } catch (e) { log("home fila:", row.id, e.message); return null; } }); const rows = results.filter(Boolean); sset("home:all", { at: Date.now(), rows: rows }, HOME_TTL); return rows; }
export async function browse(ref, cursor) { await null; const row = HOME_ROWS.find((r) => r.id === ref); if (!row) throw kino.error("not_found", "fila desconocida"); const page = Math.max(1, Number(cursor || "1") || 1); const items = await loadRowItems(row, page); return { items: items, next: items.length ? String(page + 1) : undefined }; }
export async function episodes(ref) { const o = unpack(ref); const t = Number(o.t); await null; if (!t) throw kino.error("not_found", "serie sin id"); const show = await tmdb("/tv/"+t, {}); const seasons = (show.seasons||[]).filter((s)=>s.season_number>0).sort((a,b)=>a.season_number-b.season_number).slice(0,15); const per = await mapLimit(seasons, 4, async (s)=>{ try { const det = await tmdb("/tv/"+t+"/season/"+s.season_number, {}); return (det.episodes||[]).map((e)=>({ season: s.season_number, number: e.episode_number, ref: pack({ k:"series", t: t, ti: show.name||"", ot: show.original_name||"", s: s.season_number, e: e.episode_number }), title: e.name||("Episodio "+e.episode_number), still: e.still_path ? "https://image.tmdb.org/t/p/w500"+e.still_path : undefined, overview: e.overview||undefined, airDate: e.air_date||undefined, runtimeMinutes: e.runtime||undefined })); } catch (e2) { log("temp:", s.season_number, e2.message); return []; } }); const eps = []; for (const l of per) for (const e of l) eps.push(e); return { series: { title: show.name||o.ti, poster: show.poster_path ? "https://image.tmdb.org/t/p/w500"+show.poster_path : undefined, backdrop: show.backdrop_path ? "https://image.tmdb.org/t/p/w1280"+show.backdrop_path : undefined, overview: show.overview||undefined, year: String(show.first_air_date||"").slice(0,4)||undefined, rating: typeof show.vote_average==="number" ? Math.round(show.vote_average*10)/10 : undefined, ids: { tmdb: t } }, episodes: eps }; }
function pediaPath(o, isSeries, imdb) { return isSeries ? "/vidurl/"+imdb+"-"+Number(o.s||1)+"x"+String(Number(o.e||1)).padStart(2,"0")+"/" : "/vidurl/"+imdb+"/"; }
function streamKey(path, lang, p) { return "st:" + path + ":" + lang + ":" + (p || ""); }
async function getImdb(o, isSeries) { const ck = "im:" + o.k + ":" + o.t; const c = sget(ck); if (c && c.imdb) return c.imdb; if (o.imdb) { sset(ck, { imdb: o.imdb }, IMDB_TTL); return o.imdb; } const d = isSeries ? await tmdb("/tv/"+o.t+"/external_ids", {}) : await tmdb("/movie/"+o.t, {}); const imdb = d && d.imdb_id; if (imdb) sset(ck, { imdb: imdb }, IMDB_TTL); return imdb; }
async function getPedia(path, lang) {
  const ck = "pd:" + path + ":" + lang;
  const c = sget(ck);
  if (c && c.at && Date.now() - c.at < PEDIA_TTL && Array.isArray(c.all)) return c;
  let html = null;
  try { html = await getText(PEDIA + path, { "User-Agent": UA, "Referer": PEDIA + "/", "Accept": "text/html,application/xhtml+xml" }, PEDIA_MS, MAX_BYTES_HTML); } catch (e) { html = null; }
  if (!html) return null;
  const pk = extractPedia(html);
  if (!pk) return null;
  const embeds = pickEmbeds(pk.arr, lang);
  const all = embeds.filter((s) => s && s.servername).map((srv) => ({ srv: srv, url: decryptLink(srv.link, pk.keyHex), label: serverLabel(srv.servername) + " · " + langLabelOf(lang) })).filter((x) => x.url);
  const out = { at: Date.now(), keyHex: pk.keyHex, embeds: embeds, all: all };
  sset(ck, out, PEDIA_TTL);
  return out;
}
function altsFor(done, o, embeds, lang) { const ll = langLabelOf(lang); return (embeds || []).filter((s) => s && s.servername && s.servername !== done).slice(0, 8).map((s) => ({ label: serverLabel(s.servername) + " · " + ll, ref: pack({ k: o.k, t: o.t, s: o.s, e: o.e, p: s.servername, lang: lang }) })); }
export async function prepare(ref) { try { const o = unpack(ref); if (!o.t) return; const isSeries = o.k === "series"; const lang = o.lang || "LAT"; const imdb = await getImdb(o, isSeries); if (!imdb) return; const path = pediaPath(o, isSeries, imdb); await getPedia(path, lang); log("prepare warm pedia", path); } catch (e) {} }
export async function resolve(ref) {
  const o = unpack(ref); await null;
  if (!o.t) throw kino.error("not_found", "ref sin título");
  MASTER_POOL = [];
  const isSeries = o.k === "series";
  const lang = o.lang || "LAT";
  const cap = qualityCap();
  const t0 = Date.now();
  const imdb = await getImdb(o, isSeries);
  if (!imdb) throw kino.error("not_found", "sin imdb", { userMessage: "PelisPedia no encontró el título." });
  const path = pediaPath(o, isSeries, imdb);
  const ck = streamKey(path, lang, o.p);
  const hit = sget(ck);
  if (hit && hit.stream && hit.stream.url && Date.now() - hit.at < CACHE_TTL && !isBadHost(hit.stream.url)) {
    if (await streamHealthy(hit.stream.url, hit.stream.headers)) {
      const s = Object.assign({}, hit.stream);
      s.expiresInSeconds = 7200;
      const alts = altsFor(hit.server, o, hit.embeds, lang);
      if (alts.length) s.alternatives = alts;
      log("cache HIT", hit.server || hit.src, (Date.now() - t0) + "ms");
      return s;
    }
    markBadHost(hit.stream.url);
    log("cache muerto, re-resolve", hit.server || hit.src);
  }
  let resolverOk = await probeResolver();
  const pd = await getPedia(path, lang);
  if (!pd) throw kino.error("not_found", "pedia sin html", { userMessage: "PelisPedia no respondió. Reintenta." });
  let all = pd.all;
  log("embeds", pd.embeds.map((e) => e.servername).join(","), "resolverUp", resolverOk, "cap", cap);
  if (!all.length) throw kino.error("not_found", "sin embeds descifrados", { userMessage: "PelisPedia cambió su formato. Reintenta en unos días." });
  if (resolverOk) { const rk = await rankEmbeds(all); all = rk.list; resolverOk = rk.allowed; }
  let dec = all;
  if (o.p) { const chosen = all.filter((x) => x.srv.servername === o.p); if (chosen.length) { dec = chosen; log("alternative elegida:", o.p); } }
  // v1.13.0: si el resolver esta caido, priorizar videoapi (rapido, ya funciona) antes que la carrera lenta.
  let stream = null;
  if (!resolverOk) { stream = await withCap(tryVideoapi(ref), VIDEOAPI_MS + 1000, null); if (stream) log("videoapi prioritario (resolver caido)"); }
  if (!stream) stream = await pickStreamFrom(dec.slice(0, FIRST_WAVE), resolverOk, ref);
  if (!stream && (Date.now() - t0) < 13000) { log("pausa 3s y reintento (caida transitoria)"); await sleepMs(3000); stream = await pickStreamFrom(dec.slice(0, FIRST_WAVE), resolverOk, ref); }
  if (!stream && o.p && all.length > dec.length) { log("alternative sin stream; reintento con todos"); stream = await pickStreamFrom(all.slice(0, FIRST_WAVE), resolverOk, ref); }
  if (!stream && dec.length > FIRST_WAVE) stream = await pickStreamFrom(dec.slice(FIRST_WAVE, MAX_EMBEDS), resolverOk, null);
  if (!stream && MASTER_POOL.length) {
    for (const m of MASTER_POOL) {
      if (await streamHealthy(m.url, m.headers)) { stream = m; log("master audio sano como ULTIMO recurso"); break; }
    }
  }
  if (stream) {
    const srvName = stream._server || o.p || null;
    delete stream._server; delete stream._height; delete stream._muxed;
    stream.expiresInSeconds = 7200;
    const alts = altsFor(srvName, o, pd.embeds, lang);
    if (alts.length) stream.alternatives = alts;
    bumpGood(srvName);
    sset(ck, { at: Date.now(), stream: stream, server: srvName, embeds: pd.embeds, o: o, lang: lang, src: srvName || "master" }, CACHE_TTL);
    log("servidor actual:", srvName || "(master)", "| alternatives:", alts.length, "| total:", (Date.now() - t0) + "ms");
    return stream;
  }
  throw kino.error("not_found", "sin stream " + pd.embeds.map((e) => e.servername).join(","), { userMessage: resolverOk ? MSG_NEEDS_BROWSER : MSG_NO_RESOLVER });
}