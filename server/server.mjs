/*
 * QR Targhe — server per NAS (Docker).
 * Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
 *
 * L'API (lettura dei QR, limiti, gestione) è in nucleo.mjs, in comune con cloudflare/worker.mjs.
 * Qui c'è quello che è proprio del NAS:
 *  - l'IP di chi legge, creduto solo se arriva dal tunnel Cloudflare
 *  - archivio cifrato db.json, versioni precedenti (versioni/) e storico degli accessi (accessi.jsonl) su file
 *  - la verifica del codice per le app aperte da prima della 2.6.0, che mandano il codice e non la sua chiave
 *  - i file dell'app (solo quelli elencati in STATIC_*)
 *
 * Nessuna dipendenza esterna: solo moduli di Node.js (>= 20).
 */
import http from 'node:http';
import path from 'node:path';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { promises as fsp, createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CSP, BASE_HEADERS, LIMITS, Limiter, etagOf, conflicts, summary, pbkdf2, fromB64, readLimited, handleApi, responseHeaders, responseBody } from './nucleo.mjs';

/* ------------------------------ configurazione ------------------------------ */

const env = process.env;
const PORT = Number(env.PORT || 8765);
const DATA_DIR = path.resolve(env.DATA_DIR || '/data');
const PUBLIC_DIR = path.resolve(env.PUBLIC_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const ADMIN_TOKEN = env.ADMIN_TOKEN || '';
const PUBLIC_URL = env.PUBLIC_URL ? env.PUBLIC_URL.trim().replace(/\/*$/, '/') : '';
const LOG_RETENTION_DAYS = Math.max(1, Number(env.LOG_RETENTION_DAYS || 365));
const HISTORY_KEEP = Math.max(1, Number(env.HISTORY_KEEP || 200));
// l'IP indicato da Cloudflare (CF-Connecting-IP) vale solo per le richieste che arrivano da qui:
// il servizio «tunnel» di docker-compose.yml, oppure nomi o IP separati da virgole
const TUNNEL_HOSTS = String(env.TUNNEL_HOST ?? 'tunnel').split(',').map((s) => s.trim()).filter(Boolean);

const DB_FILE = path.join(DATA_DIR, 'db.json');
const LOG_FILE = path.join(DATA_DIR, 'accessi.jsonl');
const HISTORY_DIR = path.join(DATA_DIR, 'versioni');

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

/* ------------------------------ archivio e versioni precedenti ------------------------------ */

let current = null; // { db, text, etag }
const verified = new Map(); // chiavi dei codici già verificate (vedi nucleo.mjs)

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
/** Versioni precedenti: versioni/db-2026-12-17T10-11-12-345Z.json */
const VERSION_FILE = /^db-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;
const versionDate = (f) => f.slice(3, -5).replace(/^(.{10}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)$/, '$1:$2:$3.$4');
/** Dimensione, targhe e codici di una versione: i file non cambiano, si leggono una volta sola. */
const versionCache = new Map();
async function versionInfo(f) {
  if (versionCache.has(f)) return versionCache.get(f);
  let info = null;
  try {
    const text = await fsp.readFile(path.join(HISTORY_DIR, f), 'utf8');
    info = { bytes: Buffer.byteLength(text), ...summary(JSON.parse(text)) };
  } catch { return null; }
  if (versionCache.size > 1000) versionCache.clear();
  versionCache.set(f, info);
  return info;
}

async function loadDb() {
  try {
    const text = await fsp.readFile(DB_FILE, 'utf8');
    current = { db: JSON.parse(text), text, etag: await etagOf(text) };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    current = null;
  }
  verified.clear();
}

let dbLock = Promise.resolve();
function withDbLock(fn) {
  const run = dbLock.then(fn, fn);
  dbLock = run.catch(() => {});
  return run;
}

/** Ogni salvataggio sposta l'archivio di prima tra le versioni precedenti (al massimo HISTORY_KEEP). */
const saveDb = ({ text, obj, etag, base, create }) => withDbLock(async () => {
  if (conflicts(current?.etag, base, create)) return false;
  await fsp.mkdir(HISTORY_DIR, { recursive: true });
  if (current) await fsp.writeFile(path.join(HISTORY_DIR, `db-${stamp()}.json`), current.text);
  const tmp = `${DB_FILE}.tmp`;
  await fsp.writeFile(tmp, text);
  await fsp.rename(tmp, DB_FILE);
  current = { db: obj, text, etag };
  verified.clear();
  const old = (await fsp.readdir(HISTORY_DIR)).filter((f) => f.startsWith('db-')).sort();
  for (const f of old.slice(0, Math.max(0, old.length - HISTORY_KEEP))) await fsp.unlink(path.join(HISTORY_DIR, f)).catch(() => {});
  return true;
});

async function listVersions() {
  const files = (await fsp.readdir(HISTORY_DIR).catch(() => [])).filter((f) => VERSION_FILE.test(f)).sort().reverse();
  const versions = [];
  for (const f of files) {
    const info = await versionInfo(f);
    if (info) versions.push({ id: f.slice(3, -5), saved: versionDate(f), ...info });
  }
  return versions;
}

async function readVersion(id) {
  const name = `db-${id}.json`;
  if (!VERSION_FILE.test(name)) return null;
  return fsp.readFile(path.join(HISTORY_DIR, name), 'utf8').catch(() => null);
}

/* ------------------------------ storico degli accessi ------------------------------ */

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

async function readLog(limit) {
  let text = '';
  try { text = await fsp.readFile(LOG_FILE, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const all = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { all.push(JSON.parse(line)); } catch { /* riga danneggiata */ }
  }
  return { total: all.length, entries: all.reverse().slice(0, limit) };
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

/* ------------------------------ codice inviato dalle app precedenti alla 2.6.0 ------------------------------ */

/*
 * Le app aggiornate mandano la chiave del codice, calcolata sul telefono. Per le altre la calcola il
 * NAS (PBKDF2, pesante): al massimo KDF_MAX alla volta, le altre in coda, così una raffica di codici
 * a caso non occupa tutto il NAS e il resto (pagine, storico) continua a funzionare.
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

/* ------------------------------ archivio per l'API (vedi nucleo.mjs) ------------------------------ */

const store = {
  adminToken: ADMIN_TOKEN,
  publicUrl: PUBLIC_URL,
  version: VERSION,
  platform: 'nas',
  retentionDays: LOG_RETENTION_DAYS,
  historyKeep: HISTORY_KEEP,
  limits: Object.fromEntries(Object.entries(LIMITS).map(([k, [max, ms]]) => [k, new Limiter(max, ms)])),
  verified,
  current: () => current,
  save: saveDb,
  log: appendLog,
  readLog,
  versions: listVersions,
  readVersion,
  deriveKey: (code, op) => withKdfSlot(() => pbkdf2(code, fromB64(op.salt), op.iter)),
};

/* ------------------------------ IP di chi fa la richiesta ------------------------------ */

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
 * IP e paese di chi fa la richiesta. Quelli indicati da Cloudflare valgono solo se la richiesta arriva
 * dal tunnel: chi raggiunge direttamente la porta dell'app non può falsificarli per aggirare i limiti.
 */
async function clientInfo(req) {
  const peer = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const cf = String(req.headers['cf-connecting-ip'] || '').trim().replace(/^::ffff:/, '');
  if (!isIP(cf)) return { ip: peer, country: '' };
  // indirizzo sconosciuto: il tunnel può essere ripartito con un IP nuovo; noto: lo si riconferma ogni minuto
  if (Date.now() - tunnelCheckedAt > (tunnelIps.has(peer) ? 60000 : 5000)) await refreshTunnel();
  if (tunnelIps.has(peer)) return { ip: cf, country: String(req.headers['cf-ipcountry'] || '') };
  if (Date.now() - untrustedWarnedAt > 3600000) {
    untrustedWarnedAt = Date.now();
    console.warn(`Intestazione CF-Connecting-IP arrivata da ${peer}, che non è il tunnel (TUNNEL_HOST=${TUNNEL_HOSTS.join(',')}): ignorata.`);
  }
  return { ip: peer, country: '' };
}

/* ------------------------------ file dell'app ------------------------------ */

const STATIC_FILES = new Set(['index.html', 'app.js', 'style.css', 'sw.js', 'manifest.webmanifest', 'CHANGELOG.md']);
const STATIC_DIRS = ['icons/', 'lib/', 'fonts/'];
const NO_CACHE = new Set(['index.html', 'sw.js', 'manifest.webmanifest', 'CHANGELOG.md']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.md': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};

async function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, { status: 405, json: { error: 'method' } });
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

function send(res, r) {
  res.writeHead(r.status, responseHeaders(r));
  res.end(responseBody(r));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) return await serveStatic(req, res, url);
    const { ip, country } = await clientInfo(req);
    send(res, await handleApi({
      method: req.method,
      path: url.pathname,
      header: (name) => req.headers[name],
      ip,
      country,
      readBody: (max) => readLimited(req, max),
    }, store));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, { status: 500, json: { error: 'server' } });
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
  for (const l of Object.values(store.limits)) l.sweep();
  flushSkipped().catch(console.error);
  refreshTunnel();
}, 10 * 60000).unref();

server.listen(PORT, () => {
  console.log(`QR Targhe ${VERSION} in ascolto sulla porta ${PORT}`);
  console.log(`Archivio: ${current ? `${Object.keys(current.db.entries).length} voci` : 'non ancora creato'} · dati in ${DATA_DIR}`);
  if (!PUBLIC_URL) console.warn('Attenzione: PUBLIC_URL non impostato, i QR useranno l\'indirizzo da cui si apre la gestione.');
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { flushSkipped().catch(console.error).finally(() => server.close(() => process.exit(0))); });
}
