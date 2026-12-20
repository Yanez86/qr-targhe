/*
 * QR Targhe — parte comune dei due server: NAS (server/server.mjs) e Cloudflare (cloudflare/worker.mjs).
 * Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
 *
 * Qui c'è tutta l'API: lettura dei QR, limiti ai tentativi, chiave di gestione, regole
 * sull'archivio e intestazioni di sicurezza. Ogni server aggiunge solo come riceve le
 * richieste e dove salva archivio, versioni precedenti e storico degli accessi (l'«archivio»
 * passato a handleApi). Solo API standard (Web Crypto, TextEncoder, atob/btoa): gira sia in
 * Node.js sia su Cloudflare Workers.
 */

export const APP = 'qr-targhe';
export const MAX_DB_BYTES = 5 * 1024 * 1024;
const LOOKUP_MAX_BYTES = 4096;

/* ------------------------------ intestazioni di sicurezza ------------------------------ */

export const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; media-src 'self' blob: mediastream:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";
export const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
};

/* ------------------------------ crittografia (come nell'app) ------------------------------ */

const { subtle } = globalThis.crypto;
const te = new TextEncoder();
const td = new TextDecoder();
export const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => fromB64(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
const concat = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
const sha256 = async (text) => new Uint8Array(await subtle.digest('SHA-256', te.encode(text)));

export async function pbkdf2(password, salt, iterations) {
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

/** Versione di un archivio salvato: impronta del suo testo. */
export const etagOf = async (text) => `"${[...(await sha256(text)).slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('')}"`;

/** Confronto della chiave di gestione in tempo costante (sulle impronte, che hanno sempre la stessa lunghezza). */
async function sameToken(given, expected) {
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/* ------------------------------ utilità ------------------------------ */

export const clean = (v, n = 80) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n) : '');

export function validDb(obj) {
  return obj && obj.format === APP && [1, 2].includes(obj.v)
    && obj.admin && typeof obj.admin.salt === 'string' && typeof obj.admin.ct === 'string'
    && obj.entries && typeof obj.entries === 'object';
}

/** Riassunto di un archivio per le versioni precedenti: targhe e codici di accesso (-1 = codici disattivati). */
export const summary = (obj) => ({ entries: Object.keys(obj?.entries || {}).length, codes: Array.isArray(obj?.op?.wraps) ? obj.op.wraps.length : -1 });

/**
 * Salvataggio in conflitto? Per creare non deve esistere un archivio; per sostituirlo bisogna
 * partire dalla sua versione attuale (X-Archivio-Base). Il confronto ignora un eventuale «W/».
 */
export function conflicts(currentEtag, base, create) {
  if (create) return !!currentEtag;
  return !currentEtag || !base || String(base).trim().replace(/^W\//, '') !== currentEtag;
}

/** Chiave dei limiti: l'IPv4 così com'è; per l'IPv6 la rete /64, perché una sola connessione ne ha miliardi di indirizzi. */
export function netKey(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':')}::/64`;
}

/** Legge un corpo a pezzi (Uint8Array) e si ferma appena supera `max` byte, senza tenere in memoria il resto. */
export async function readLimited(chunks, max) {
  const parts = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.byteLength;
    if (size > max) throw Object.assign(new Error('troppo grande'), { status: 413 });
    parts.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return td.decode(out);
}

/* ------------------------------ limiti contro i tentativi ------------------------------ */

/** Quanti tentativi in quanto tempo: [massimo, finestra in ms]. */
export const LIMITS = {
  failures: [10, 15 * 60000], // codici errati / QR inesistenti, per rete
  qr: [20, 15 * 60000],       // codici errati sullo stesso QR, da qualsiasi rete
  lookups: [120, 60000],      // letture in generale
  admin: [10, 15 * 60000],    // chiave di gestione errata
};

/** Limite tenuto in memoria. Gli altri limiti (es. su database) offrono gli stessi metodi, sincroni. */
export class Limiter {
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

/* ------------------------------ risposte ------------------------------ */

const reply = (status, json, headers) => ({ status, json, headers });
const tooMany = (wait) => reply(429, { error: 'too_many', retryAfter: wait }, { 'Retry-After': String(wait) });

/** Intestazioni complete di una risposta dell'API. */
export const responseHeaders = (r) => ({ ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...r.headers });
/** Corpo di una risposta dell'API: testo già pronto (archivio) oppure JSON. */
export const responseBody = (r) => (r.text ?? JSON.stringify(r.json));

/* ------------------------------ API ------------------------------ */

/*
 * Una richiesta all'API: { method, path, header(nome minuscolo), ip, country, readBody(max) }.
 * L'archivio (store), fornito dal server:
 *   adminToken, publicUrl, version, platform, retentionDays, historyKeep
 *   limits: { failures, qr, lookups, admin }   (Limiter o equivalenti sincroni)
 *   verified: Map                               chiavi dei codici già verificate (svuotata a ogni salvataggio)
 *   current() -> { db, text, etag } | null
 *   save({ text, obj, etag, base, create }) -> false se in conflitto (controllo e salvataggio senza intrecci)
 *   log(entry)                                  registra una lettura (può essere asincrona)
 *   readLog(limit) -> { total, entries }        le più recenti per prime
 *   versions() -> [{ id, saved, bytes, entries, codes }],  readVersion(id) -> testo | null
 *   deriveKey?(code, op)                        solo NAS: chiave dal codice per le app precedenti alla 2.6.0
 */
export async function handleApi(req, store) {
  const route = `${req.method} ${req.path}`;
  if (route === 'GET /api/health') {
    return reply(200, { ok: true, version: store.version, publicUrl: store.publicUrl || null, archive: !!store.current(), admin: store.adminToken.length >= 20, platform: store.platform });
  }
  if (route === 'POST /api/lookup') return lookup(req, store);

  const vm = /^GET \/api\/versioni\/([0-9A-Za-z-]+)$/.exec(route);
  if (!vm && !['GET /api/db', 'PUT /api/db', 'GET /api/log', 'GET /api/versioni'].includes(route)) return reply(404, { error: 'not_found' });
  const denied = await checkAdmin(req, store);
  if (denied) return denied;

  if (route === 'GET /api/db') {
    const cur = store.current();
    if (!cur) return reply(404, { error: 'no_db' });
    // la versione viaggia in un'intestazione propria, che i proxy (Cloudflare) non modificano
    return { status: 200, text: cur.text, headers: { 'X-Archivio-Versione': cur.etag } };
  }
  if (route === 'PUT /api/db') {
    let text;
    try { text = await req.readBody(MAX_DB_BYTES); } catch (e) { return reply(e.status || 400, { error: 'too_large' }); }
    let obj;
    try { obj = JSON.parse(text); } catch { return reply(400, { error: 'bad_json', message: 'Il file non è un JSON valido.' }); }
    if (!validDb(obj)) return reply(400, { error: 'bad_format', message: 'Il file non è un archivio di QR Targhe.' });
    const etag = await etagOf(text);
    const ok = await store.save({ text, obj, etag, base: req.header('x-archivio-base'), create: req.header('x-archivio-nuovo') === '1' });
    if (!ok) return reply(412, { error: 'conflict' });
    return reply(200, { ok: true }, { 'X-Archivio-Versione': etag });
  }
  if (route === 'GET /api/log') {
    const { total, entries } = await store.readLog(20000);
    return reply(200, { total, entries, retentionDays: store.retentionDays });
  }
  if (route === 'GET /api/versioni') return reply(200, { versions: await store.versions(), keep: store.historyKeep });
  const text = await store.readVersion(vm[1]);
  return text == null ? reply(404, { error: 'not_found' }) : { status: 200, text };
}

/** Controlla la chiave di gestione; se manca o è errata restituisce la risposta da dare. */
async function checkAdmin(req, store) {
  if (store.adminToken.length < 20) return reply(503, { error: 'no_admin_token', message: 'Sul server manca la chiave di gestione (ADMIN_TOKEN, almeno 20 caratteri).' });
  const limit = store.limits.admin;
  const who = netKey(req.ip);
  const wait = limit.wait(who);
  if (wait) return tooMany(wait);
  limit.hit(who); // contato subito e restituito se la chiave è giusta, come per le letture
  const m = /^Bearer (.+)$/.exec(req.header('authorization') || '');
  if (m && await sameToken(m[1], store.adminToken)) { limit.undo(who); return null; }
  return reply(401, { error: 'unauthorized' });
}

/** Lettura di un QR: verifica il codice di accesso, registra l'accesso e solo dopo consegna targa, carta e PIN. */
async function lookup(req, store) {
  const { failures, qr, lookups } = store.limits;
  const who = netKey(req.ip);
  const wait = failures.wait(who) || lookups.wait(who);
  if (wait) return tooMany(wait);
  lookups.hit(who);
  // Ogni lettura conta subito come tentativo fallito e il conteggio viene restituito se va bene:
  // così anche cento richieste mandate insieme si fermano al limite, prima che i primi errori siano verificati.
  failures.hit(who);
  let failed = false;
  let qrHeld = null;
  try {
    let body;
    try { body = JSON.parse(await req.readBody(LOOKUP_MAX_BYTES)); } catch { return reply(400, { error: 'bad_request' }); }
    if (!body || typeof body !== 'object') return reply(400, { error: 'bad_request' });
    const d = body.device && typeof body.device === 'object' ? body.device : {};
    const device = { id: /^[A-Za-z0-9_-]{6,32}$/.test(d.id || '') ? d.id : '', model: clean(d.model), os: clean(d.os), browser: clean(d.browser) };
    const base = () => ({ t: new Date().toISOString(), dev: device, ip: req.ip, cc: clean(req.country, 4), ua: clean(req.header('user-agent'), 200) });

    const db = store.current()?.db;
    if (!db) return reply(503, { error: 'no_db' });
    const k = String(body.k || '');
    if (!/^[A-Za-z0-9_-]{22}$/.test(k)) { failed = true; return reply(400, { error: 'bad_qr' }); }
    const secret = fromB64url(k);
    const id = await lookupId(secret);
    const box = Object.hasOwn(db.entries, id) ? db.entries[id] : null;
    if (!box) {
      failed = true;
      await store.log({ ...base(), r: 'non_trovato', id });
      return reply(404, { error: 'not_found' });
    }

    let master = null;
    let tag = null;
    const op = db.op;
    if (op) {
      if (!Array.isArray(op.wraps)) return reply(409, { error: 'old_format' });
      // il telefono manda la chiave del codice (PBKDF2 con sale e iterazioni indicati qui sotto);
      // sul NAS le app aperte da prima della 2.6.0 mandano ancora il codice
      const keyB64 = typeof body.key === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(body.key) ? body.key : '';
      const code = keyB64 || !store.deriveKey ? '' : normCode(body.code);
      if (!keyB64 && !code) return reply(401, { error: 'code_required', salt: op.salt, iter: op.iter });
      const cacheKey = keyB64 ? `${op.salt}|#${keyB64}` : `${op.salt}|${code}`;
      let key = store.verified.get(cacheKey); // solo chiavi già verificate: niente limiti né attese
      if (!key) {
        // limite anche per singolo QR: chi ha un'etichetta non può provare codici da tante reti diverse
        const qrWait = qr.wait(id);
        if (qrWait) return tooMany(qrWait);
        qr.hit(id);
        qrHeld = id;
        try {
          key = keyB64 ? fromB64(keyB64) : await store.deriveKey(code, op);
        } catch (e) {
          if (e.busy) return reply(503, { error: 'busy', retryAfter: 5 }, { 'Retry-After': '5' });
          throw e;
        }
      }
      for (const w of op.wraps) {
        try { master = fromB64((await unseal(key, w, 'access')).k); break; } catch { /* non è questo */ }
      }
      if (!master) {
        failed = true;
        await store.log({ ...base(), r: 'codice_errato', id });
        return reply(403, { error: 'code_invalid' });
      }
      if (store.verified.size > 200) store.verified.clear();
      store.verified.set(cacheKey, key);
      tag = await codeTag(key);
    }

    let data;
    try { data = await unseal(await entryKey(secret, master), box, id); } catch { return reply(500, { error: 'decrypt' }); }
    // prima si registra, poi si consegna: senza registro niente PIN
    await store.log({ ...base(), r: 'ok', id, plate: clean(data.plate, 20), ...(tag ? { tag } : {}) });
    return reply(200, { plate: data.plate, card: data.card || '', pin: data.pin });
  } finally {
    if (!failed) {
      failures.undo(who);
      if (qrHeld) qr.undo(qrHeld);
    }
  }
}
