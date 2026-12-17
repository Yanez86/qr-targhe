/*
 * QR Targhe — server per NAS (Docker).
 * Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
 *
 *  - serve l'app (solo i file elencati in STATIC_*)
 *  - conserva l'archivio cifrato db.json (stesso formato dell'app) con uno
 *    storico delle versioni precedenti
 *  - alla lettura di un QR verifica il codice di accesso, consegna targa,
 *    codice carta e PIN e registra l'accesso; se la registrazione non
 *    riesce, il PIN non viene consegnato
 *
 * Nessuna dipendenza esterna: solo moduli di Node.js (>= 20).
 */
import http from 'node:http';
import path from 'node:path';
import { promises as fsp, createReadStream } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/* ------------------------------ configurazione ------------------------------ */

const env = process.env;
const PORT = Number(env.PORT || 8765);
const DATA_DIR = path.resolve(env.DATA_DIR || '/data');
const PUBLIC_DIR = path.resolve(env.PUBLIC_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const ADMIN_TOKEN = env.ADMIN_TOKEN || '';
const PUBLIC_URL = env.PUBLIC_URL ? env.PUBLIC_URL.trim().replace(/\/*$/, '/') : '';
const LOG_RETENTION_DAYS = Math.max(1, Number(env.LOG_RETENTION_DAYS || 365));
const HISTORY_KEEP = Math.max(1, Number(env.HISTORY_KEEP || 200));
const TRUST_CLOUDFLARE = env.TRUST_CLOUDFLARE !== '0';

const DB_FILE = path.join(DATA_DIR, 'db.json');
const LOG_FILE = path.join(DATA_DIR, 'accessi.jsonl');
const HISTORY_DIR = path.join(DATA_DIR, 'versioni');
const MAX_DB_BYTES = 5 * 1024 * 1024;

if (ADMIN_TOKEN.length < 20) {
  console.error('ADMIN_TOKEN mancante o troppo corto: servono almeno 20 caratteri (vedi .env).');
  process.exit(1);
}
if (PUBLIC_URL && !/^https:\/\/[^/\s]+\//i.test(PUBLIC_URL)) {
  console.error(`PUBLIC_URL deve iniziare con https:// (ricevuto: ${PUBLIC_URL})`);
  process.exit(1);
}

const VERSION = await fsp.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
  .then((html) => html.match(/app\.js\?v=([\w.-]+)/)?.[1] || 'sconosciuta')
  .catch(() => 'sconosciuta');

/* ------------------------------ crittografia (come nell'app) ------------------------------ */

const { subtle } = globalThis.crypto;
const te = new TextEncoder();
const td = new TextDecoder();
const APP = 'qr-targhe';
const fromB64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const concat = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };

async function pbkdf2(password, salt, iterations) {
  const base = await subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256));
}
async function hkdf(ikm, info, bits = 256) {
  const base = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: te.encode(APP), info: te.encode(info) }, base, bits));
}
async function unseal(rawKey, box, aad) {
  const key = await subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(box.iv), additionalData: te.encode(aad) }, key, fromB64(box.ct));
  return JSON.parse(td.decode(pt));
}
const lookupId = async (secret) => b64url(await hkdf(secret, 'lookup', 96));
const entryKey = (secret, accessKey) => hkdf(accessKey ? concat(secret, accessKey) : secret, 'entry');
/** Impronta del codice usato: la gestione la ricollega al codice e alla sua nota. */
const codeTag = async (codeKey) => b64url(await hkdf(codeKey, 'tag', 72));
const normCode = (s) => String(s ?? '').toUpperCase().replace(/[\s\-._]+/g, '');

/* ------------------------------ archivio ------------------------------ */

let db = null;
let dbText = null;
let dbEtag = null;
const codeKeys = new Map(); // `${salt}|${codice}` -> chiave, solo per codici verificati

const etagOf = (text) => `"${createHash('sha256').update(text).digest('hex').slice(0, 32)}"`;
/** Cloudflare, quando comprime le risposte, trasforma l'ETag "x" in W/"x": per il confronto conta solo "x". */
const sameVersion = (header) => !!header && String(header).trim().replace(/^W\//, '') === dbEtag;
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

async function loadDb() {
  try {
    dbText = await fsp.readFile(DB_FILE, 'utf8');
    db = JSON.parse(dbText);
    dbEtag = etagOf(dbText);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    db = dbText = dbEtag = null;
  }
  codeKeys.clear();
}

function validDb(obj) {
  return obj && obj.format === APP && [1, 2].includes(obj.v)
    && obj.admin && typeof obj.admin.salt === 'string' && typeof obj.admin.ct === 'string'
    && obj.entries && typeof obj.entries === 'object';
}

let dbLock = Promise.resolve();
function withDbLock(fn) {
  const run = dbLock.then(fn, fn);
  dbLock = run.catch(() => {});
  return run;
}

async function saveDb(text) {
  await fsp.mkdir(HISTORY_DIR, { recursive: true });
  if (dbText) await fsp.writeFile(path.join(HISTORY_DIR, `db-${stamp()}.json`), dbText);
  const tmp = `${DB_FILE}.tmp`;
  await fsp.writeFile(tmp, text);
  await fsp.rename(tmp, DB_FILE);
  dbText = text;
  db = JSON.parse(text);
  dbEtag = etagOf(text);
  codeKeys.clear();
  const old = (await fsp.readdir(HISTORY_DIR)).filter((f) => f.startsWith('db-')).sort();
  for (const f of old.slice(0, Math.max(0, old.length - HISTORY_KEEP))) await fsp.unlink(path.join(HISTORY_DIR, f)).catch(() => {});
}

/* ------------------------------ registro degli accessi ------------------------------ */

let logLock = Promise.resolve();
function withLogLock(fn) {
  const run = logLock.then(fn, fn);
  logLock = run.catch(() => {});
  return run;
}

const appendLog = (entry) => withLogLock(() => fsp.appendFile(LOG_FILE, `${JSON.stringify(entry)}\n`));

async function readLog() {
  let text = '';
  try { text = await fsp.readFile(LOG_FILE, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* riga danneggiata */ }
  }
  return out;
}

function pruneLog() {
  return withLogLock(async () => {
    const limit = Date.now() - LOG_RETENTION_DAYS * 86400000;
    let text;
    try { text = await fsp.readFile(LOG_FILE, 'utf8'); } catch { return; }
    const lines = text.split('\n').filter(Boolean);
    const keep = lines.filter((l) => { try { return Date.parse(JSON.parse(l).t) >= limit; } catch { return false; } });
    if (keep.length === lines.length) return;
    const tmp = `${LOG_FILE}.tmp`;
    await fsp.writeFile(tmp, keep.length ? `${keep.join('\n')}\n` : '');
    await fsp.rename(tmp, LOG_FILE);
    console.log(`Registro accessi: eliminate ${lines.length - keep.length} righe più vecchie di ${LOG_RETENTION_DAYS} giorni.`);
  });
}

/* ------------------------------ limiti contro i tentativi ------------------------------ */

class Limiter {
  constructor(max, windowMs) { this.max = max; this.windowMs = windowMs; this.map = new Map(); }
  entry(key) {
    const now = Date.now();
    let e = this.map.get(key);
    if (!e || e.reset <= now) { e = { count: 0, reset: now + this.windowMs }; this.map.set(key, e); }
    return e;
  }
  hit(key) { this.entry(key).count++; }
  /** secondi di attesa se il limite è superato, altrimenti 0 */
  wait(key) { const e = this.entry(key); return e.count >= this.max ? Math.ceil((e.reset - Date.now()) / 1000) : 0; }
  sweep() { const now = Date.now(); for (const [k, e] of this.map) if (e.reset <= now) this.map.delete(k); }
}
const failures = new Limiter(10, 15 * 60000);  // codici errati / QR inesistenti
const lookups = new Limiter(120, 60000);       // letture in generale
const adminFailures = new Limiter(10, 15 * 60000);

/* ------------------------------ HTTP ------------------------------ */

const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; media-src 'self' blob: mediastream:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";
const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
};

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function clientIp(req) {
  const cf = TRUST_CLOUDFLARE && req.headers['cf-connecting-ip'];
  return String(cf || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

async function readBody(req, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('troppo grande'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isAdmin(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const a = createHash('sha256').update(m[1]).digest();
  const b = createHash('sha256').update(ADMIN_TOKEN).digest();
  return timingSafeEqual(a, b);
}

/** Controlla la chiave di gestione; risponde da sé se manca o è errata. */
function requireAdmin(req, res) {
  const ip = clientIp(req);
  const wait = adminFailures.wait(ip);
  if (wait) { sendJson(res, 429, { error: 'too_many', retryAfter: wait }, { 'Retry-After': String(wait) }); return false; }
  if (isAdmin(req)) return true;
  adminFailures.hit(ip);
  sendJson(res, 401, { error: 'unauthorized' });
  return false;
}

const clean = (v, n = 80) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n) : '');

/* ------------------------------ API ------------------------------ */

async function apiLookup(req, res) {
  const ip = clientIp(req);
  const wait = failures.wait(ip) || lookups.wait(ip);
  if (wait) return sendJson(res, 429, { error: 'too_many', retryAfter: wait }, { 'Retry-After': String(wait) });
  lookups.hit(ip);

  let body;
  try { body = JSON.parse(await readBody(req, 4096)); } catch { return sendJson(res, 400, { error: 'bad_request' }); }
  const d = body.device || {};
  const device = { id: /^[A-Za-z0-9_-]{6,32}$/.test(d.id || '') ? d.id : '', model: clean(d.model), os: clean(d.os), browser: clean(d.browser) };
  const base = () => ({ t: new Date().toISOString(), dev: device, ip, cc: clean(req.headers['cf-ipcountry'], 4), ua: clean(req.headers['user-agent'], 200) });

  if (!db) return sendJson(res, 503, { error: 'no_db' });
  const k = String(body.k || '');
  if (!/^[A-Za-z0-9_-]{22}$/.test(k)) { failures.hit(ip); return sendJson(res, 400, { error: 'bad_qr' }); }
  const secret = new Uint8Array(Buffer.from(k, 'base64url'));
  const id = await lookupId(secret);
  const box = Object.hasOwn(db.entries, id) ? db.entries[id] : null;
  if (!box) {
    failures.hit(ip);
    await appendLog({ ...base(), r: 'non_trovato', id });
    return sendJson(res, 404, { error: 'not_found' });
  }

  let master = null;
  let tag = null;
  const op = db.op;
  if (op) {
    if (!Array.isArray(op.wraps)) return sendJson(res, 409, { error: 'old_format' });
    const code = normCode(body.code);
    if (!code) return sendJson(res, 401, { error: 'code_required' });
    const cacheKey = `${op.salt}|${code}`;
    let key = codeKeys.get(cacheKey);
    if (!key) key = await pbkdf2(code, fromB64(op.salt), op.iter);
    for (const w of op.wraps) {
      try { master = fromB64((await unseal(key, w, 'access')).k); break; } catch { /* non è questo */ }
    }
    if (!master) {
      failures.hit(ip);
      await appendLog({ ...base(), r: 'codice_errato', id });
      return sendJson(res, 403, { error: 'code_invalid' });
    }
    if (codeKeys.size > 200) codeKeys.clear();
    codeKeys.set(cacheKey, key);
    tag = await codeTag(key);
  }

  let data;
  try { data = await unseal(await entryKey(secret, master), box, id); } catch { return sendJson(res, 500, { error: 'decrypt' }); }
  // prima si registra, poi si consegna: senza registro niente PIN
  await appendLog({ ...base(), r: 'ok', id, plate: clean(data.plate, 20), ...(tag ? { tag } : {}) });
  return sendJson(res, 200, { plate: data.plate, card: data.card || '', pin: data.pin });
}

async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  switch (route) {
    case 'GET /api/health':
      return sendJson(res, 200, { ok: true, version: VERSION, publicUrl: PUBLIC_URL || null, archive: !!db });

    case 'POST /api/lookup':
      return apiLookup(req, res);

    case 'GET /api/db':
      if (!requireAdmin(req, res)) return;
      if (!db) return sendJson(res, 404, { error: 'no_db' });
      // la versione viaggia anche in un'intestazione propria, che i proxy (Cloudflare) non modificano
      res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ETag: dbEtag, 'X-Archivio-Versione': dbEtag });
      return res.end(dbText);

    case 'PUT /api/db': {
      if (!requireAdmin(req, res)) return;
      let text;
      try { text = await readBody(req, MAX_DB_BYTES); } catch (e) { return sendJson(res, e.status || 400, { error: 'too_large' }); }
      let obj;
      try { obj = JSON.parse(text); } catch { return sendJson(res, 400, { error: 'bad_json', message: 'Il file non è un JSON valido.' }); }
      if (!validDb(obj)) return sendJson(res, 400, { error: 'bad_format', message: 'Il file non è un archivio di QR Targhe.' });
      return withDbLock(async () => {
        const base = req.headers['x-archivio-base'] || req.headers['if-match'];
        const create = req.headers['x-archivio-nuovo'] === '1' || req.headers['if-none-match'] === '*';
        if (create ? !!db : (!db || !sameVersion(base))) return sendJson(res, 412, { error: 'conflict' });
        await saveDb(text);
        return sendJson(res, 200, { ok: true }, { ETag: dbEtag, 'X-Archivio-Versione': dbEtag });
      });
    }

    case 'GET /api/log': {
      if (!requireAdmin(req, res)) return;
      const all = await readLog();
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const limit = Math.min(20000, Math.max(1, Number(url.searchParams.get('limit')) || 5000));
      const entries = all.reverse().slice(offset, offset + limit);
      return sendJson(res, 200, { total: all.length, entries, retentionDays: LOG_RETENTION_DAYS });
    }

    default:
      return sendJson(res, url.pathname.startsWith('/api/') ? 404 : 405, { error: 'not_found' });
  }
}

/* ------------------------------ file dell'app ------------------------------ */

const STATIC_FILES = new Set(['index.html', 'app.js', 'style.css', 'sw.js', 'manifest.webmanifest', 'CHANGELOG.md']);
const STATIC_DIRS = ['icons/', 'lib/', 'fonts/'];
const NO_CACHE = new Set(['index.html', 'sw.js', 'manifest.webmanifest', 'CHANGELOG.md']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.md': 'text/plain; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

async function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method' });
  let rel;
  try { rel = decodeURIComponent(url.pathname).replace(/^\/+/, ''); } catch { rel = '\0'; }
  if (rel === '') rel = 'index.html';
  const allowed = !/\.\.|\\|\0/.test(rel)
    && (STATIC_FILES.has(rel) || STATIC_DIRS.some((d) => rel.startsWith(d) && rel.length > d.length && !rel.slice(d.length).includes('/')));
  const file = path.join(PUBLIC_DIR, rel);
  let st = null;
  if (allowed && file.startsWith(PUBLIC_DIR + path.sep)) st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) {
    res.writeHead(404, { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Non trovato');
  }
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const cache = NO_CACHE.has(rel) || !url.searchParams.has('v') ? 'no-cache' : 'public, max-age=31536000, immutable';
  const headers = {
    ...BASE_HEADERS,
    'Content-Type': MIME[path.extname(rel)] || 'application/octet-stream',
    'Cache-Control': cache,
    ETag: etag,
    ...(rel.endsWith('.html') ? { 'Content-Security-Policy': CSP } : {}),
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
}

/* ------------------------------ avvio ------------------------------ */

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else await serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'server' });
    else res.end();
  }
});

try {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const probe = path.join(DATA_DIR, '.scrivibile');
  await fsp.writeFile(probe, 'ok');
  await fsp.unlink(probe);
} catch (e) {
  const who = typeof process.getuid === 'function' ? `${process.getuid()}:${process.getgid()}` : 'del container';
  console.error(`La cartella dati ${DATA_DIR} non è scrivibile dall'utente ${who} (${e.code}).`);
  console.error('Sul NAS crea la cartella «dati» e assegnala a quell\'utente, oppure imposta PUID e PGID nel file .env (vedi README.md).');
  process.exit(1);
}
await loadDb();
await pruneLog();
setInterval(() => { pruneLog().catch(console.error); }, 24 * 3600000).unref();
setInterval(() => { failures.sweep(); lookups.sweep(); adminFailures.sweep(); }, 10 * 60000).unref();

server.listen(PORT, () => {
  console.log(`QR Targhe ${VERSION} in ascolto sulla porta ${PORT}`);
  console.log(`Archivio: ${db ? `${Object.keys(db.entries).length} voci` : 'non ancora creato'} · dati in ${DATA_DIR}`);
  if (!PUBLIC_URL) console.warn('Attenzione: PUBLIC_URL non impostato, i QR useranno l\'indirizzo da cui si apre la gestione.');
});

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
