/*
 * QR Targhe — server su Cloudflare Workers (va bene il piano gratuito), con la stessa API del server per NAS.
 * Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
 *
 * L'API (lettura dei QR, limiti, gestione) è in ../server/nucleo.mjs, in comune con il NAS.
 * Qui c'è quello che è proprio di Cloudflare:
 *  - i file dell'app li pubblica Cloudflare dalla cartella public/ (preparata da prepara.mjs)
 *  - l'archivio cifrato, le sue versioni precedenti, lo storico degli accessi e i limiti ai
 *    tentativi stanno in un solo Durable Object con database SQLite
 *  - IP e paese di chi legge li indica Cloudflare, senza tunnel
 *  - la chiave del codice di accesso (PBKDF2) la calcola sempre il telefono: il calcolo lento qui
 *    peserebbe sui limiti di Cloudflare
 */
import { DurableObject } from 'cloudflare:workers';
import VERSION from './generato/versione.mjs';
import { LIMITS, Limiter, clean, summary, conflicts, readLimited, handleApi, responseHeaders, responseBody } from '../server/nucleo.mjs';

const PART = 512 * 1024; // l'archivio si salva a pezzi: nessuna riga del database troppo grande
const LOG_FAIL_LIMIT = 200000; // tentativi falliti conservati uno per uno (circa 50 MB), poi solo contati

/** Pezzi del corpo di una richiesta, letti uno alla volta (vedi readLimited). */
async function* chunks(body) {
  if (!body) return;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.cancel().catch(() => {}); // il resto, se c'è, non si legge
  }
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
    this.retentionDays = Math.max(1, Number(env.LOG_RETENTION_DAYS) || 365);
    this.historyKeep = Math.max(1, Number(env.HISTORY_KEEP) || 200);
    this.current = null; // { db, text, etag, n }
    this.skipped = 0;
    this.flushedAt = Date.now();
    this.prunedAt = 0;
    const sqlLimit = (name, [max, ms]) => new SqlLimiter(this.sql, name, max, ms);
    // l'archivio per l'API (vedi nucleo.mjs)
    this.store = {
      adminToken: String(env.ADMIN_TOKEN || ''),
      publicUrl: env.PUBLIC_URL ? String(env.PUBLIC_URL).trim().replace(/\/*$/, '/') : '',
      version: VERSION,
      platform: 'cloudflare',
      retentionDays: this.retentionDays,
      historyKeep: this.historyKeep,
      limits: {
        failures: sqlLimit('rete', LIMITS.failures),
        qr: sqlLimit('qr', LIMITS.qr),
        admin: sqlLimit('gestione', LIMITS.admin),
        lookups: new Limiter(...LIMITS.lookups), // in memoria: si azzera quando Cloudflare spegne l'oggetto (va bene contro le raffiche)
      },
      verified: new Map(),
      current: () => this.current,
      save: (v) => this.saveDb(v),
      log: (entry) => this.appendLog(entry),
      readLog: (limit) => this.readLog(limit),
      versions: () => this.listVersions(),
      readVersion: (id) => (/^\d+$/.test(id) ? this.readVersion(Number(id)) : null),
    };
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
    if (!last) { this.current = null; return; }
    const text = this.readVersion(last.n);
    this.current = { db: JSON.parse(text), text, etag: last.etag, n: last.n };
  }

  /**
   * Ogni salvataggio è una versione nuova: l'ultima è l'archivio, le altre (fino a HISTORY_KEEP) servono
   * per tornare indietro. Nessuna attesa tra controllo e salvataggio: non si intrecciano con altre richieste.
   */
  saveDb({ text, obj, etag, base, create }) {
    if (conflicts(this.current?.etag, base, create)) return false;
    const n = (this.current?.n || 0) + 1;
    const { entries, codes } = summary(obj);
    this.ctx.storage.transactionSync(() => {
      const count = Math.ceil(text.length / PART) || 1;
      this.sql.exec('INSERT INTO versioni (n, salvato, etag, byte, parti, voci, codici) VALUES (?, ?, ?, ?, ?, ?, ?)',
        n, new Date().toISOString(), etag, new TextEncoder().encode(text).length, count, entries, codes);
      for (let i = 0; i < count; i++) this.sql.exec('INSERT INTO parti (n, i, dati) VALUES (?, ?, ?)', n, i, text.slice(i * PART, (i + 1) * PART));
      const limit = n - this.historyKeep;
      this.sql.exec('DELETE FROM parti WHERE n < ?', limit);
      this.sql.exec('DELETE FROM versioni WHERE n < ?', limit);
    });
    this.current = { db: obj, text, etag, n };
    this.store.verified.clear();
    return true;
  }

  listVersions() {
    return this.sql.exec('SELECT n, salvato, byte, voci, codici FROM versioni WHERE n < ? ORDER BY n DESC', this.current?.n || 0).toArray()
      .map((v) => ({ id: String(v.n), saved: v.salvato, bytes: v.byte, entries: v.voci, codes: v.codici }));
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

  readLog(limit) {
    const total = this.sql.exec('SELECT COUNT(*) AS n FROM accessi').one().n;
    const entries = [];
    for (const row of this.sql.exec('SELECT riga FROM accessi ORDER BY n DESC LIMIT ?', limit)) {
      try { entries.push(JSON.parse(row.riga)); } catch { /* riga danneggiata */ }
    }
    return { total, entries };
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
    this.store.limits.lookups.sweep();
  }

  /* ---------- richieste all'API ---------- */

  async fetch(request) {
    let r;
    try {
      this.housekeeping();
      r = await handleApi({
        method: request.method,
        path: new URL(request.url).pathname,
        header: (name) => request.headers.get(name),
        ip: clean(request.headers.get('x-qr-ip'), 64) || 'sconosciuto',
        country: request.headers.get('x-qr-paese') || '',
        readBody: (max) => {
          if (Number(request.headers.get('content-length') || 0) > max) return Promise.reject(Object.assign(new Error('troppo grande'), { status: 413 }));
          return readLimited(chunks(request.body), max);
        },
      }, this.store);
    } catch (e) {
      console.error(e);
      r = { status: 500, json: { error: 'server' } };
    }
    return new Response(responseBody(r), { status: r.status, headers: responseHeaders(r) });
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
