/*
 * QR Targhe — server per NAS (Docker).
 * Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
 *
 *  - serve l'app (solo i file elencati in STATIC_*)
 *  - conserva l'archivio cifrato db.json (stesso formato dell'app) con uno
 *    storico delle versioni precedenti
 *  - alla lettura di un QR verifica il codice di accesso (o la chiave che il
 *    telefono ne ricava), registra l'accesso e consegna targa, codice carta e
 *    PIN; se la registrazione non riesce, il PIN non viene consegnato
 *
 * La stessa API la offre cloudflare/worker.mjs: una modifica va fatta in entrambi.
 *
 * Nessuna dipendenza esterna: solo moduli di Node.js (>= 20).
 */
import http from 'node:http';
import path from 'node:path';
import dns from 'node:dns/promises';
import { isIP, isIPv6 } from 'node:net';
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
// l'IP indicato da Cloudflare (CF-Connecting-IP) vale solo per le richieste che arrivano da qui:
// il servizio «tunnel» di docker-compose.yml, oppure nomi o IP separati da virgole
const TUNNEL_HOSTS = String(env.TUNNEL_HOST ?? 'tunnel').split(',').map((s) => s.trim()).filter(Boolean);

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
/** Versioni precedenti: versioni/db-2026-12-17T10-11-12-345Z.json */
const VERSION_FILE = /^db-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;
const versionDate = (f) => f.slice(3, -5).replace(/^(.{10}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)$/, '$1:$2:$3.$4');
/** Dimensione, targhe e codici di una versione (-1 = codici disattivati): i file non cambiano, si leggono una volta sola. */
const versionCache = new Map();
async function versionInfo(f) {
  if (versionCache.has(f)) return versionCache.get(f);
  let info = null;
  try {
    const text = await fsp.readFile(path.join(HISTORY_DIR, f), 'utf8');
    const obj = JSON.parse(text);
    info = { bytes: Buffer.byteLength(text), entries: Object.keys(obj.entries || {}).length, codes: Array.isArray(obj.op?.wraps) ? obj.op.wraps.length : -1 };
  } catch { return null; }
  if (versionCache.size > 1000) versionCache.clear();
  versionCache.set(f, info);
  return info;
}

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

/*
 * Tetto per i tentativi falliti: oltre questa dimensione dello storico non vengono più scritti
 * uno per uno ma solo contati (una riga riassuntiva ogni 10 minuti), così chi prova QR o codici
 * a caso non può riempire il disco del NAS. Le letture riuscite si registrano sempre.
 */
const LOG_FAIL_LIMIT = 50 * 1024 * 1024;
const LOG_FAILURES = new Set(['non_trovato', 'codice_errato']);
let logSize = 0;
let logSkipped = 0;

const appendLog = (entry) => withLogLock(async () => {
  if (LOG_FAILURES.has(entry.r) && logSize >= LOG_FAIL_LIMIT) { logSkipped++; return; }
  const line = `${JSON.stringify(entry)}\n`;
  await fsp.appendFile(LOG_FILE, line);
  logSize += Buffer.byteLength(line);
});

function flushSkipped() {
  if (!logSkipped) return Promise.resolve();
  const n = logSkipped;
  logSkipped = 0;
  console.warn(`Storico accessi oltre ${LOG_FAIL_LIMIT / 1048576} MB: ${n} tentativi falliti contati ma non registrati uno per uno.`);
  return appendLog({ t: new Date().toISOString(), r: 'non_registrati', n });
}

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
    try { text = await fsp.readFile(LOG_FILE, 'utf8'); } catch { logSize = 0; return; }
    const lines = text.split('\n').filter(Boolean);
    const keep = lines.filter((l) => { try { return Date.parse(JSON.parse(l).t) >= limit; } catch { return false; } });
    if (keep.length === lines.length) { logSize = Buffer.byteLength(text); return; }
    const out = keep.length ? `${keep.join('\n')}\n` : '';
    const tmp = `${LOG_FILE}.tmp`;
    await fsp.writeFile(tmp, out);
    await fsp.rename(tmp, LOG_FILE);
    logSize = Buffer.byteLength(out);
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
  /** restituisce un tentativo contato in anticipo che poi è andato bene */
  undo(key) { const e = this.map.get(key); if (e && e.count > 0) e.count--; }
  /** secondi di attesa se il limite è superato, altrimenti 0 */
  wait(key) { const e = this.entry(key); return e.count >= this.max ? Math.ceil((e.reset - Date.now()) / 1000) : 0; }
  sweep() { const now = Date.now(); for (const [k, e] of this.map) if (e.reset <= now) this.map.delete(k); }
}
const failures = new Limiter(10, 15 * 60000);   // codici errati / QR inesistenti, per rete
const qrFailures = new Limiter(20, 15 * 60000); // codici errati sullo stesso QR, da qualsiasi rete
const lookups = new Limiter(120, 60000);        // letture in generale
const adminFailures = new Limiter(10, 15 * 60000);

/** Chiave dei limiti: l'IPv4 così com'è; per l'IPv6 la rete /64, perché una sola connessione ne ha miliardi di indirizzi. */
function netKey(ip) {
  if (!isIPv6(ip)) return ip;
  const [head, tail] = ip.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/*
 * Verifiche dei codici (PBKDF2, pesanti): al massimo KDF_MAX alla volta, le altre in coda.
 * Così una raffica di codici a caso non occupa tutto il NAS e il resto (pagine, storico) continua a funzionare.
 */
const KDF_MAX = 2;
const KDF_QUEUE_MAX = 16;
let kdfActive = 0;
const kdfQueue = [];
async function withKdfSlot(fn) {
  if (kdfActive < KDF_MAX) kdfActive++;
  else if (kdfQueue.length >= KDF_QUEUE_MAX) throw Object.assign(new Error('occupato'), { busy: true });
  else await new Promise((resolve) => kdfQueue.push(resolve)); // il posto lo passa chi finisce
  try {
    return await fn();
  } finally {
    const next = kdfQueue.shift();
    if (next) next(); else kdfActive--;
  }
}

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

const tooMany = (res, wait) => sendJson(res, 429, { error: 'too_many', retryAfter: wait }, { 'Retry-After': String(wait) });

/* indirizzi del tunnel, ricavati dai nomi in TUNNEL_HOSTS (cambiano quando il container riparte) */
let tunnelIps = new Set();
let tunnelCheckedAt = 0;
let tunnelLookup = null;
function refreshTunnel() {
  tunnelLookup ??= (async () => {
    const found = new Set();
    for (const host of TUNNEL_HOSTS) {
      if (isIP(host)) { found.add(host); continue; }
      try {
        for (const a of await dns.lookup(host, { all: true })) found.add(a.address.replace(/^::ffff:/, ''));
      } catch { /* tunnel non avviato */ }
    }
    tunnelIps = found;
    tunnelCheckedAt = Date.now();
  })().finally(() => { tunnelLookup = null; });
  return tunnelLookup;
}

let untrustedWarnedAt = 0;
/**
 * IP di chi fa la richiesta. Quello indicato da Cloudflare vale solo se la richiesta arriva dal tunnel:
 * chi raggiunge direttamente la porta dell'app non può falsificarlo per aggirare i limiti.
 */
async function clientIp(req) {
  const peer = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const cf = String(req.headers['cf-connecting-ip'] || '').trim().replace(/^::ffff:/, '');
  if (!TRUST_CLOUDFLARE || !isIP(cf)) return peer;
  // indirizzo sconosciuto: il tunnel può essere ripartito con un IP nuovo; noto: lo si riconferma ogni minuto
  if (Date.now() - tunnelCheckedAt > (tunnelIps.has(peer) ? 60000 : 5000)) await refreshTunnel();
  if (tunnelIps.has(peer)) return cf;
  if (Date.now() - untrustedWarnedAt > 3600000) {
    untrustedWarnedAt = Date.now();
    console.warn(`Intestazione CF-Connecting-IP arrivata da ${peer}, che non è il tunnel (TUNNEL_HOST=${TUNNEL_HOSTS.join(',')}): ignorata.`);
  }
  return peer;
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
async function requireAdmin(req, res) {
  const who = netKey(await clientIp(req));
  const wait = adminFailures.wait(who);
  if (wait) { tooMany(res, wait); return false; }
  if (isAdmin(req)) return true;
  adminFailures.hit(who);
  sendJson(res, 401, { error: 'unauthorized' });
  return false;
}

const clean = (v, n = 80) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n) : '');

/* ------------------------------ API ------------------------------ */

async function apiLookup(req, res) {
  const ip = await clientIp(req);
  const who = netKey(ip);
  const wait = failures.wait(who) || lookups.wait(who);
  if (wait) return tooMany(res, wait);
  lookups.hit(who);
  // Ogni lettura conta subito come tentativo fallito e il conteggio viene restituito se va bene:
  // così anche cento richieste mandate insieme si fermano al limite, prima che i primi errori siano verificati.
  failures.hit(who);
  let failed = false;
  let qrHeld = null;
  try {
    let body;
    try { body = JSON.parse(await readBody(req, 4096)); } catch { return sendJson(res, 400, { error: 'bad_request' }); }
    if (!body || typeof body !== 'object') return sendJson(res, 400, { error: 'bad_request' });
    const d = body.device && typeof body.device === 'object' ? body.device : {};
    const device = { id: /^[A-Za-z0-9_-]{6,32}$/.test(d.id || '') ? d.id : '', model: clean(d.model), os: clean(d.os), browser: clean(d.browser) };
    const base = () => ({ t: new Date().toISOString(), dev: device, ip, cc: clean(req.headers['cf-ipcountry'], 4), ua: clean(req.headers['user-agent'], 200) });

    if (!db) return sendJson(res, 503, { error: 'no_db' });
    const k = String(body.k || '');
    if (!/^[A-Za-z0-9_-]{22}$/.test(k)) { failed = true; return sendJson(res, 400, { error: 'bad_qr' }); }
    const secret = new Uint8Array(Buffer.from(k, 'base64url'));
    const id = await lookupId(secret);
    const box = Object.hasOwn(db.entries, id) ? db.entries[id] : null;
    if (!box) {
      failed = true;
      await appendLog({ ...base(), r: 'non_trovato', id });
      return sendJson(res, 404, { error: 'not_found' });
    }

    let master = null;
    let tag = null;
    const op = db.op;
    if (op) {
      if (!Array.isArray(op.wraps)) return sendJson(res, 409, { error: 'old_format' });
      // dalla 2.6.0 il telefono manda la chiave del codice (PBKDF2 con sale e iterazioni indicati qui sotto);
      // le app aperte da prima dell'aggiornamento mandano ancora il codice
      const keyB64 = typeof body.key === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(body.key) ? body.key : '';
      const code = keyB64 ? '' : normCode(body.code);
      if (!keyB64 && !code) return sendJson(res, 401, { error: 'code_required', salt: op.salt, iter: op.iter });
      const cacheKey = keyB64 ? `${op.salt}|#${keyB64}` : `${op.salt}|${code}`;
      let key = codeKeys.get(cacheKey); // solo codici già verificati: niente limiti né attese
      if (!key) {
        // limite anche per singolo QR: chi ha un'etichetta non può provare codici da tante reti diverse
        const qrWait = qrFailures.wait(id);
        if (qrWait) return tooMany(res, qrWait);
        qrFailures.hit(id);
        qrHeld = id;
        if (keyB64) key = fromB64(keyB64);
        else {
          try {
            key = await withKdfSlot(() => pbkdf2(code, fromB64(op.salt), op.iter));
          } catch (e) {
            if (e.busy) return sendJson(res, 503, { error: 'busy', retryAfter: 5 }, { 'Retry-After': '5' });
            throw e;
          }
        }
      }
      for (const w of op.wraps) {
        try { master = fromB64((await unseal(key, w, 'access')).k); break; } catch { /* non è questo */ }
      }
      if (!master) {
        failed = true;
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
  } finally {
    if (!failed) {
      failures.undo(who);
      if (qrHeld) qrFailures.undo(qrHeld);
    }
  }
}

async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  switch (route) {
    case 'GET /api/health':
      return sendJson(res, 200, { ok: true, version: VERSION, publicUrl: PUBLIC_URL || null, archive: !!db, admin: true, platform: 'nas' });

    case 'POST /api/lookup':
      return apiLookup(req, res);

    case 'GET /api/db':
      if (!(await requireAdmin(req, res))) return;
      if (!db) return sendJson(res, 404, { error: 'no_db' });
      // la versione viaggia anche in un'intestazione propria, che i proxy (Cloudflare) non modificano
      res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ETag: dbEtag, 'X-Archivio-Versione': dbEtag });
      return res.end(dbText);

    case 'PUT /api/db': {
      if (!(await requireAdmin(req, res))) return;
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
      if (!(await requireAdmin(req, res))) return;
      const all = await readLog();
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const limit = Math.min(20000, Math.max(1, Number(url.searchParams.get('limit')) || 5000));
      const entries = all.reverse().slice(offset, offset + limit);
      return sendJson(res, 200, { total: all.length, entries, retentionDays: LOG_RETENTION_DAYS });
    }

    case 'GET /api/versioni': {
      if (!(await requireAdmin(req, res))) return;
      const files = (await fsp.readdir(HISTORY_DIR).catch(() => [])).filter((f) => VERSION_FILE.test(f)).sort().reverse();
      const versions = [];
      for (const f of files) {
        const info = await versionInfo(f);
        if (info) versions.push({ id: f.slice(3, -5), saved: versionDate(f), ...info });
      }
      return sendJson(res, 200, { versions, keep: HISTORY_KEEP });
    }

    default: {
      const vm = /^GET \/api\/versioni\/([0-9A-Za-z-]+)$/.exec(route);
      if (vm) {
        if (!(await requireAdmin(req, res))) return;
        const name = `db-${vm[1]}.json`;
        if (!VERSION_FILE.test(name)) return sendJson(res, 404, { error: 'not_found' });
        let text;
        try { text = await fsp.readFile(path.join(HISTORY_DIR, name), 'utf8'); } catch { return sendJson(res, 404, { error: 'not_found' }); }
        res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(text);
      }
      return sendJson(res, url.pathname.startsWith('/api/') ? 404 : 405, { error: 'not_found' });
    }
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
await refreshTunnel();
setInterval(() => { pruneLog().catch(console.error); }, 24 * 3600000).unref();
setInterval(() => {
  failures.sweep(); qrFailures.sweep(); lookups.sweep(); adminFailures.sweep();
  flushSkipped().catch(console.error);
  refreshTunnel();
}, 10 * 60000).unref();

server.listen(PORT, () => {
  console.log(`QR Targhe ${VERSION} in ascolto sulla porta ${PORT}`);
  console.log(`Archivio: ${db ? `${Object.keys(db.entries).length} voci` : 'non ancora creato'} · dati in ${DATA_DIR}`);
  if (!PUBLIC_URL) console.warn('Attenzione: PUBLIC_URL non impostato, i QR useranno l\'indirizzo da cui si apre la gestione.');
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { flushSkipped().catch(console.error).finally(() => server.close(() => process.exit(0))); });
}
