/*
 * QR Targhe — server su Cloudflare Workers (va bene il piano gratuito), con la stessa API del server per NAS.
 * Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
 *
 *  - i file dell'app li pubblica Cloudflare dalla cartella public/ (preparata da prepara.mjs)
 *  - l'archivio cifrato db.json, le sue versioni precedenti, lo storico degli accessi e i limiti
 *    ai tentativi stanno in un solo Durable Object con database SQLite
 *  - alla lettura di un QR verifica il codice di accesso, registra l'accesso e solo dopo
 *    consegna targa, codice carta e PIN; se la registrazione non riesce, il PIN non viene consegnato
 *
 * Differenze rispetto a server/server.mjs (stessa API, stesse risposte):
 *  - la chiave del codice di accesso (PBKDF2, 600.000 iterazioni) la calcola il telefono e manda
 *    solo quella: il calcolo lento qui peserebbe sui limiti di Cloudflare
 *  - IP e paese arrivano da Cloudflare, senza tunnel
 * Una modifica all'API va fatta in entrambi i server.
 */
import { DurableObject } from 'cloudflare:workers';
import VERSION from './generato/versione.mjs';
import { BASE_HEADERS } from './sicurezza.mjs';

const APP = 'qr-targhe';
const MAX_DB_BYTES = 5 * 1024 * 1024;
const PART = 512 * 1024; // l'archivio si salva a pezzi: nessuna riga del database troppo grande
const LOG_FAIL_LIMIT = 200000; // tentativi falliti conservati uno per uno (circa 50 MB), poi solo contati

/* ------------------------------ crittografia (come nell'app) ------------------------------ */

const { subtle } = crypto;
const te = new TextEncoder();
const td = new TextDecoder();
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const b64url = (bytes) => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => fromB64(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
const concat = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };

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
const sha256 = async (text) => new Uint8Array(await subtle.digest('SHA-256', te.encode(text)));
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/* ------------------------------ utilità ------------------------------ */


function json(status, obj, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}
const tooMany = (wait) => json(429, { error: 'too_many', retryAfter: wait }, { 'Retry-After': String(wait) });
const clean = (v, n = 80) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n) : '');
/** Cloudflare, quando comprime le risposte, trasforma l'ETag "x" in W/"x": per il confronto conta solo "x". */
const sameVersion = (header, etag) => !!header && String(header).trim().replace(/^W\//, '') === etag;

function validDb(obj) {
  return obj && obj.format === APP && [1, 2].includes(obj.v)
    && obj.admin && typeof obj.admin.salt === 'string' && typeof obj.admin.ct === 'string'
    && obj.entries && typeof obj.entries === 'object';
}

/** Chiave dei limiti: l'IPv4 così com'è; per l'IPv6 la rete /64, perché una sola connessione ne ha miliardi di indirizzi. */
function netKey(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':')}::/64`;
}

async function readBody(request, max) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > max) throw Object.assign(new Error('troppo grande'), { status: 413 });
  const text = await request.text();
  if (te.encode(text).length > max) throw Object.assign(new Error('troppo grande'), { status: 413 });
  return text;
}

/* ------------------------------ limiti contro i tentativi ------------------------------ */

/** Limite tenuto in memoria: si azzera quando Cloudflare spegne l'oggetto inattivo (va bene contro le raffiche). */
class MemLimiter {
  constructor(max, windowMs) { this.max = max; this.windowMs = windowMs; this.map = new Map(); }
  entry(key) {
    const now = Date.now();
    let e = this.map.get(key);
    if (!e || e.reset <= now) { e = { count: 0, reset: now + this.windowMs }; this.map.set(key, e); }
    return e;
  }
  hit(key) { this.entry(key).count++; }
  wait(key) { const e = this.entry(key); return e.count >= this.max ? Math.ceil((e.reset - Date.now()) / 1000) : 0; }
  sweep() { const now = Date.now(); for (const [k, e] of this.map) if (e.reset <= now) this.map.delete(k); }
}

/** Limite salvato nel database: resta valido anche se l'oggetto viene spento e riacceso. */
class SqlLimiter {
  constructor(sql, name, max, windowMs) { Object.assign(this, { sql, name, max, windowMs }); }
  entry(key) {
    const now = Date.now();
    const row = this.sql.exec('SELECT conteggio, scadenza FROM limiti WHERE nome = ? AND chiave = ?', this.name, key).toArray()[0];
    return row && row.scadenza > now ? { count: row.conteggio, reset: row.scadenza, live: true } : { count: 0, reset: now + this.windowMs, live: false };
  }
  hit(key) {
    const e = this.entry(key);
    this.sql.exec('INSERT INTO limiti (nome, chiave, conteggio, scadenza) VALUES (?, ?, ?, ?) ON CONFLICT (nome, chiave) DO UPDATE SET conteggio = excluded.conteggio, scadenza = excluded.scadenza',
      this.name, key, e.count + 1, e.reset);
  }
  /** restituisce un tentativo contato in anticipo che poi è andato bene */
  undo(key) {
    const e = this.entry(key);
    if (e.live && e.count > 0) this.sql.exec('UPDATE limiti SET conteggio = ? WHERE nome = ? AND chiave = ?', e.count - 1, this.name, key);
  }
  /** secondi di attesa se il limite è superato, altrimenti 0 */
  wait(key) { const e = this.entry(key); return e.count >= this.max ? Math.ceil((e.reset - Date.now()) / 1000) : 0; }
}

/* ------------------------------ archivio (Durable Object) ------------------------------ */

export class Archivio extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.adminToken = String(env.ADMIN_TOKEN || '');
    this.publicUrl = env.PUBLIC_URL ? String(env.PUBLIC_URL).trim().replace(/\/*$/, '/') : '';
    this.retentionDays = Math.max(1, Number(env.LOG_RETENTION_DAYS) || 365);
    this.historyKeep = Math.max(1, Number(env.HISTORY_KEEP) || 200);
    this.failures = new SqlLimiter(this.sql, 'rete', 10, 15 * 60000);  // codici errati / QR inesistenti, per rete
    this.qrFailures = new SqlLimiter(this.sql, 'qr', 20, 15 * 60000);  // codici errati sullo stesso QR, da qualsiasi rete
    this.adminFailures = new SqlLimiter(this.sql, 'gestione', 10, 15 * 60000);
    this.lookups = new MemLimiter(120, 60000);                         // letture in generale
    this.verified = new Set(); // `${salt}|${chiave}` già verificate: niente limite per QR
    this.skipped = 0;
    this.flushedAt = Date.now();
    this.prunedAt = 0;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS versioni (n INTEGER PRIMARY KEY, salvato TEXT NOT NULL, etag TEXT NOT NULL, byte INTEGER NOT NULL, parti INTEGER NOT NULL, voci INTEGER NOT NULL, codici INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS parti (n INTEGER NOT NULL, i INTEGER NOT NULL, dati TEXT NOT NULL, PRIMARY KEY (n, i));
        CREATE TABLE IF NOT EXISTS accessi (n INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT NOT NULL, fallito INTEGER NOT NULL, riga TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS accessi_t ON accessi (t);
        CREATE TABLE IF NOT EXISTS limiti (nome TEXT NOT NULL, chiave TEXT NOT NULL, conteggio INTEGER NOT NULL, scadenza INTEGER NOT NULL, PRIMARY KEY (nome, chiave));
        CREATE TABLE IF NOT EXISTS stato (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      `);
      this.loadDb();
    });
  }

  /* ---------- archivio e versioni ---------- */

  readVersion(n) {
    const parts = this.sql.exec('SELECT dati FROM parti WHERE n = ? ORDER BY i', n).toArray();
    return parts.length ? parts.map((p) => p.dati).join('') : null;
  }

  loadDb() {
    const last = this.sql.exec('SELECT n, etag FROM versioni ORDER BY n DESC LIMIT 1').toArray()[0];
    this.db = this.dbText = this.dbEtag = null;
    this.dbN = 0;
    if (!last) return;
    this.dbText = this.readVersion(last.n);
    this.db = JSON.parse(this.dbText);
    this.dbEtag = last.etag;
    this.dbN = last.n;
  }

  /** Ogni salvataggio è una versione nuova: l'ultima è l'archivio, le altre (fino a HISTORY_KEEP) servono per tornare indietro. */
  saveDb(text, etag, obj) {
    const n = this.dbN + 1;
    this.ctx.storage.transactionSync(() => {
      const count = Math.ceil(text.length / PART) || 1;
      this.sql.exec('INSERT INTO versioni (n, salvato, etag, byte, parti, voci, codici) VALUES (?, ?, ?, ?, ?, ?, ?)',
        n, new Date().toISOString(), etag, te.encode(text).length, count, Object.keys(obj.entries).length, Array.isArray(obj.op?.wraps) ? obj.op.wraps.length : -1);
      for (let i = 0; i < count; i++) this.sql.exec('INSERT INTO parti (n, i, dati) VALUES (?, ?, ?)', n, i, text.slice(i * PART, (i + 1) * PART));
      const limit = n - this.historyKeep;
      this.sql.exec('DELETE FROM parti WHERE n < ?', limit);
      this.sql.exec('DELETE FROM versioni WHERE n < ?', limit);
    });
    this.dbText = text;
    this.db = obj;
    this.dbEtag = etag;
    this.dbN = n;
    this.verified.clear();
  }

  /* ---------- storico degli accessi ---------- */

  counter(k) { return this.sql.exec('SELECT v FROM stato WHERE k = ?', k).toArray()[0]?.v || 0; }
  addCounter(k, d) { this.sql.exec('INSERT INTO stato (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = v + excluded.v', k, d); }

  /*
   * Tetto per i tentativi falliti: oltre LOG_FAIL_LIMIT righe non vengono più scritti uno per uno
   * ma solo contati (una riga riassuntiva ogni 10 minuti), così chi prova QR o codici a caso non
   * può riempire il database. Le letture riuscite si registrano sempre.
   */
  appendLog(entry) {
    const failed = entry.r === 'non_trovato' || entry.r === 'codice_errato';
    if (failed && this.counter('fallite') >= LOG_FAIL_LIMIT) { this.skipped++; return; }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('INSERT INTO accessi (t, fallito, riga) VALUES (?, ?, ?)', entry.t, failed ? 1 : 0, JSON.stringify(entry));
      if (failed) this.addCounter('fallite', 1);
    });
  }

  /** Pulizie fatte al passaggio delle richieste: storico più vecchio di LOG_RETENTION_DAYS, limiti scaduti. */
  housekeeping() {
    const now = Date.now();
    if (this.skipped && now - this.flushedAt > 10 * 60000) {
      const n = this.skipped;
      this.skipped = 0;
      this.flushedAt = now;
      console.warn(`Storico accessi pieno: ${n} tentativi falliti contati ma non registrati uno per uno.`);
      this.appendLog({ t: new Date().toISOString(), r: 'non_registrati', n });
    }
    if (now - this.prunedAt < 3600000) return;
    this.prunedAt = now;
    const limit = new Date(now - this.retentionDays * 86400000).toISOString();
    this.ctx.storage.transactionSync(() => {
      const old = this.sql.exec('SELECT COUNT(*) AS n, COALESCE(SUM(fallito), 0) AS f FROM accessi WHERE t < ?', limit).one();
      if (old.n) {
        this.sql.exec('DELETE FROM accessi WHERE t < ?', limit);
        if (old.f) this.addCounter('fallite', -old.f);
        console.log(`Registro accessi: eliminate ${old.n} righe più vecchie di ${this.retentionDays} giorni.`);
      }
      this.sql.exec('DELETE FROM limiti WHERE scadenza <= ?', now);
    });
    this.lookups.sweep();
  }

  /* ---------- gestione ---------- */

  async isAdmin(request) {
    const m = /^Bearer (.+)$/.exec(request.headers.get('authorization') || '');
    if (!m) return false;
    return subtle.timingSafeEqual(await sha256(m[1]), await sha256(this.adminToken));
  }

  /** Controlla la chiave di gestione; se manca o è errata restituisce la risposta da dare. */
  async requireAdmin(request, who) {
    if (this.adminToken.length < 20) return json(503, { error: 'no_admin_token', message: 'Sul server manca la chiave di gestione (ADMIN_TOKEN, almeno 20 caratteri).' });
    const wait = this.adminFailures.wait(who);
    if (wait) return tooMany(wait);
    if (await this.isAdmin(request)) return null;
    this.adminFailures.hit(who);
    return json(401, { error: 'unauthorized' });
  }

  /* ---------- lettura di un QR ---------- */

  async lookup(request, ip, who, country) {
    const wait = this.failures.wait(who) || this.lookups.wait(who);
    if (wait) return tooMany(wait);
    this.lookups.hit(who);
    // Ogni lettura conta subito come tentativo fallito e il conteggio viene restituito se va bene:
    // così anche cento richieste mandate insieme si fermano al limite, prima che i primi errori siano verificati.
    this.failures.hit(who);
    let failed = false;
    let qrHeld = null;
    try {
      let body;
      try { body = JSON.parse(await readBody(request, 4096)); } catch { return json(400, { error: 'bad_request' }); }
      if (!body || typeof body !== 'object') return json(400, { error: 'bad_request' });
      const d = body.device && typeof body.device === 'object' ? body.device : {};
      const device = { id: /^[A-Za-z0-9_-]{6,32}$/.test(d.id || '') ? d.id : '', model: clean(d.model), os: clean(d.os), browser: clean(d.browser) };
      const base = () => ({ t: new Date().toISOString(), dev: device, ip, cc: clean(country, 4), ua: clean(request.headers.get('user-agent'), 200) });

      if (!this.db) return json(503, { error: 'no_db' });
      const k = String(body.k || '');
      if (!/^[A-Za-z0-9_-]{22}$/.test(k)) { failed = true; return json(400, { error: 'bad_qr' }); }
      const secret = fromB64url(k);
      const id = await lookupId(secret);
      const box = Object.hasOwn(this.db.entries, id) ? this.db.entries[id] : null;
      if (!box) {
        failed = true;
        this.appendLog({ ...base(), r: 'non_trovato', id });
        return json(404, { error: 'not_found' });
      }

      let master = null;
      let tag = null;
      const op = this.db.op;
      if (op) {
        if (!Array.isArray(op.wraps)) return json(409, { error: 'old_format' });
        // la chiave del codice (PBKDF2 con sale e iterazioni dell'archivio) la calcola il telefono
        const keyB64 = typeof body.key === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(body.key) ? body.key : '';
        if (!keyB64) return json(401, { error: 'code_required', salt: op.salt, iter: op.iter });
        const key = fromB64(keyB64);
        const cacheKey = `${op.salt}|${keyB64}`;
        if (!this.verified.has(cacheKey)) {
          // limite anche per singolo QR: chi ha un'etichetta non può provare codici da tante reti diverse
          const qrWait = this.qrFailures.wait(id);
          if (qrWait) return tooMany(qrWait);
          this.qrFailures.hit(id);
          qrHeld = id;
        }
        for (const w of op.wraps) {
          try { master = fromB64((await unseal(key, w, 'access')).k); break; } catch { /* non è questo */ }
        }
        if (!master) {
          failed = true;
          this.appendLog({ ...base(), r: 'codice_errato', id });
          return json(403, { error: 'code_invalid' });
        }
        if (this.verified.size > 200) this.verified.clear();
        this.verified.add(cacheKey);
        tag = await codeTag(key);
      }

      let data;
      try { data = await unseal(await entryKey(secret, master), box, id); } catch { return json(500, { error: 'decrypt' }); }
      // prima si registra, poi si consegna: senza registro niente PIN
      this.appendLog({ ...base(), r: 'ok', id, plate: clean(data.plate, 20), ...(tag ? { tag } : {}) });
      return json(200, { plate: data.plate, card: data.card || '', pin: data.pin });
    } finally {
      if (!failed) {
        this.failures.undo(who);
        if (qrHeld) this.qrFailures.undo(qrHeld);
      }
    }
  }

  /* ---------- API ---------- */

  async fetch(request) {
    try {
      return await this.route(request);
    } catch (e) {
      console.error(e);
      return json(500, { error: 'server' });
    }
  }

  async route(request) {
    const url = new URL(request.url);
    const ip = clean(request.headers.get('x-qr-ip'), 64) || 'sconosciuto';
    const who = netKey(ip);
    const country = request.headers.get('x-qr-paese') || '';
    this.housekeeping();
    const route = `${request.method} ${url.pathname}`;

    if (route === 'GET /api/health') {
      return json(200, { ok: true, version: VERSION, publicUrl: this.publicUrl || null, archive: !!this.db, admin: this.adminToken.length >= 20, platform: 'cloudflare' });
    }
    if (route === 'POST /api/lookup') return this.lookup(request, ip, who, country);

    const admin = /^(GET|PUT) \/api\/(db|log|versioni(\/\d+)?)$/.test(route);
    if (!admin) return json(url.pathname.startsWith('/api/') ? 404 : 405, { error: 'not_found' });
    const denied = await this.requireAdmin(request, who);
    if (denied) return denied;

    if (route === 'GET /api/db') {
      if (!this.db) return json(404, { error: 'no_db' });
      // la versione viaggia anche in un'intestazione propria, che i proxy non modificano
      return new Response(this.dbText, { headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ETag: this.dbEtag, 'X-Archivio-Versione': this.dbEtag } });
    }

    if (route === 'PUT /api/db') {
      let text;
      try { text = await readBody(request, MAX_DB_BYTES); } catch (e) { return json(e.status || 400, { error: 'too_large' }); }
      let obj;
      try { obj = JSON.parse(text); } catch { return json(400, { error: 'bad_json', message: 'Il file non è un JSON valido.' }); }
      if (!validDb(obj)) return json(400, { error: 'bad_format', message: 'Il file non è un archivio di QR Targhe.' });
      const etag = `"${hex(await sha256(text)).slice(0, 32)}"`;
      // da qui in poi niente attese: controllo della versione e salvataggio non possono intrecciarsi con altre richieste
      const baseVer = request.headers.get('x-archivio-base') || request.headers.get('if-match');
      const create = request.headers.get('x-archivio-nuovo') === '1' || request.headers.get('if-none-match') === '*';
      if (create ? !!this.db : (!this.db || !sameVersion(baseVer, this.dbEtag))) return json(412, { error: 'conflict' });
      this.saveDb(text, etag, obj);
      return json(200, { ok: true }, { ETag: etag, 'X-Archivio-Versione': etag });
    }

    if (route === 'GET /api/log') {
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const limit = Math.min(20000, Math.max(1, Number(url.searchParams.get('limit')) || 5000));
      const total = this.sql.exec('SELECT COUNT(*) AS n FROM accessi').one().n;
      const entries = [];
      for (const row of this.sql.exec('SELECT riga FROM accessi ORDER BY n DESC LIMIT ? OFFSET ?', limit, offset)) {
        try { entries.push(JSON.parse(row.riga)); } catch { /* riga danneggiata */ }
      }
      return json(200, { total, entries, retentionDays: this.retentionDays });
    }

    if (route === 'GET /api/versioni') {
      // codes: numero di codici di accesso abilitati, -1 se i codici sono disattivati
      const versions = this.sql.exec('SELECT n, salvato, byte, voci, codici FROM versioni WHERE n < ? ORDER BY n DESC', this.dbN).toArray()
        .map((v) => ({ id: String(v.n), saved: v.salvato, bytes: v.byte, entries: v.voci, codes: v.codici }));
      return json(200, { versions, keep: this.historyKeep });
    }

    const vm = /^GET \/api\/versioni\/(\d+)$/.exec(route);
    if (vm) {
      const text = this.readVersion(Number(vm[1]));
      if (text == null) return json(404, { error: 'not_found' });
      return new Response(text, { headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    return json(404, { error: 'not_found' });
  }
}

/* ------------------------------ ingresso delle richieste ------------------------------ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      // IP e paese li indica Cloudflare: si sovrascrivono sempre, così chi chiama non può inventarli
      const headers = new Headers(request.headers);
      headers.set('X-QR-IP', request.headers.get('CF-Connecting-IP') || '');
      headers.set('X-QR-Paese', String(request.cf?.country || '').slice(0, 4));
      // un solo archivio, creato in Europa occidentale alla prima richiesta
      const stub = env.ARCHIVIO.get(env.ARCHIVIO.idFromName('archivio'), { locationHint: 'weur' });
      return stub.fetch(new Request(request, { headers }));
    }
    // la pagina principale: con html_handling "none" /index.html non viene reindirizzato (serve al service worker)
    if (url.pathname === '/') return env.ASSETS.fetch(new Request(new URL('/index.html', url), request));
    return env.ASSETS.fetch(request);
  },
};
