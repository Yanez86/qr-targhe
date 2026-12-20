/*
 * QR Targhe — app web (PWA) servita dal server sul NAS (vedi server/server.mjs).
 * Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
 *
 * Archivio: db.json sul server, sempre cifrato (vedi README.md).
 *  - Ogni QR contiene un segreto casuale di 128 bit (`s`). Da `s` si ricavano
 *    l'identificativo della voce e la chiave AES-GCM che cifra targa, carta e PIN.
 *  - L'elenco completo (con i segreti, per gestione e stampa) è cifrato con una
 *    chiave derivata dalla password amministratore (PBKDF2-SHA256): il server non la conosce.
 *  - Codici di accesso: la chiave principale è cifrata una volta per ogni codice.
 * Lettura: il telefono manda al server il segreto del QR (e la chiave ricavata dal
 * codice di accesso); il server verifica, registra l'accesso e restituisce targa, carta e PIN.
 * Il server può essere il NAS (server/server.mjs) oppure Cloudflare (cloudflare/worker.mjs).
 * Gestione: l'archivio si scrive con la chiave di gestione salvata sul dispositivo.
 */

const APP = 'qr-targhe';
/** Versione dell'app: è il ?v= con cui index.html carica questo file (vedi CHANGELOG.md). */
const APP_VERSION = new URL(import.meta.url).searchParams.get('v') || 'sviluppo';
const KDF_ITER = 600000;
const LS_SRV = 'qrt.server';
const LS_ADMIN = 'qrt.adminKey';
const LS_DEVICE = 'qrt.device';
// chiavi delle versioni precedenti, da cancellare
const LS_OLD_KEYS = ['qrt.opKey', 'qrt.accessKey', 'qrt.github'];
const LS_PRINT = 'qrt.print';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const te = new TextEncoder();
const td = new TextDecoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cancelled extends Error {
  constructor() { super('Operazione annullata'); this.name = 'Cancelled'; }
}
class UserError extends Error {
  constructor(title, message) { super(message); this.title = title; }
}

/* ============================== utilità ============================== */

const store = {
  get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
  set(key, value) {
    try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage pieno o disattivato */ }
  },
};

function bytesToB64(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
const b64url = (bytes) => bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlToBytes = (s) => b64ToBytes(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const concat = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const normPlate = (s) => String(s ?? '').toUpperCase().replace(/[\s\-.·_/]+/g, '');
/** Codice carta: maiuscolo, spazi multipli ridotti; per la ricerca si ignorano spazi e trattini. */
const normCard = (s) => String(s ?? '').toUpperCase().trim().replace(/\s+/g, ' ');
const compact = (s) => String(s ?? '').toUpperCase().replace(/[\s\-.]+/g, '');
/** Solo per la visualizzazione: i numeri lunghi vanno in gruppi di 4 cifre, come sulle carte vere. */
const groupCard = (s) => {
  const c = compact(s);
  return /^\d{8,}$/.test(c) ? c.replace(/(\d{4})(?=\d)/g, '$1 ') : String(s ?? '');
};
const newSecret = () => b64url(rand(16));
const newId = () => b64url(rand(6));
/** Vibrazione breve, solo se l'utente ha già interagito (altrimenti il browser la blocca). */
const buzz = (ms) => { if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(ms); };
/** Codici di accesso: maiuscole/minuscole indifferenti, spazi e trattini ignorati. */
const normCode = (s) => String(s ?? '').toUpperCase().replace(/[\s\-._]+/g, '');
const CODE_RE = /^[A-Z0-9]{6,32}$/;
const randomCode = (len = 6) => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // senza 0/O e 1/I
  return [...crypto.getRandomValues(new Uint8Array(len))].map((n) => alphabet[n % 32]).join('');
};
const randomPin = (len = 4) => [...crypto.getRandomValues(new Uint32Array(len))].map((n) => n % 10).join('');

const APP_BASE = location.origin + location.pathname.replace(/[^/]*$/, '');
const qrUrl = (secret) => `${serverInfo?.publicUrl || APP_BASE}#k=${secret}`;

function parseSecret(k) {
  return /^[A-Za-z0-9_-]{22}$/.test(k || '') ? b64urlToBytes(k) : null;
}

function loadScript(src) {
  loadScript.cache ??= {};
  return (loadScript.cache[src] ??= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.onload = resolve;
    el.onerror = () => { delete loadScript.cache[src]; reject(new Error(`Impossibile caricare ${src}`)); };
    document.head.append(el);
  }));
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback sotto */ }
  const ta = Object.assign(document.createElement('textarea'), { value: text });
  ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.append(ta); ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok;
}

/* ============================== crittografia ============================== */

async function pbkdf2(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256));
}

async function hkdf(ikm, info, bits = 256) {
  const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: te.encode(APP), info: te.encode(info) }, base, bits));
}

const aesKey = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

async function seal(rawKey, obj, aad) {
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(aad) }, await aesKey(rawKey), te.encode(JSON.stringify(obj)));
  return { iv: bytesToB64(iv), ct: bytesToB64(new Uint8Array(ct)) };
}

async function unseal(rawKey, box, aad) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(box.iv), additionalData: te.encode(aad) }, await aesKey(rawKey), b64ToBytes(box.ct));
  return JSON.parse(td.decode(pt));
}

/** Identificativo pubblico della voce: dipende solo dal segreto del QR. */
const lookupId = async (secret) => b64url(await hkdf(secret, 'lookup', 96));
/** Chiave della voce: segreto del QR (+ chiave principale dei codici di accesso, se attivi). */
const entryKey = (secret, accessKey) => hkdf(accessKey ? concat(secret, accessKey) : secret, 'entry');

async function newPasswordKey(password) {
  const salt = rand(16);
  return { salt: bytesToB64(salt), iter: KDF_ITER, key: await pbkdf2(password, salt, KDF_ITER) };
}

/** Chiavi tenute in memoria per la sessione corrente. */
const session = {
  admin: null, // { salt, iter, key } — chiave dell'elenco amministratore
};

/*
 * Codici di accesso per chi scansiona. Una chiave principale casuale (`master`)
 * entra nella chiave di ogni voce; per ogni codice abilitato il file contiene la
 * chiave principale cifrata con PBKDF2(codice). Revocare un codice sostituisce
 * la chiave principale, così anche i dispositivi che l'avevano usato perdono l'accesso.
 */
function newAccess() {
  return { salt: bytesToB64(rand(16)), iter: KDF_ITER, master: bytesToB64(rand(32)), codes: [] };
}

async function addCodeTo(access, code, note = '') {
  const key = await pbkdf2(code, b64ToBytes(access.salt), access.iter);
  access.codes.push({ id: newId(), code, note, key: bytesToB64(key), created: new Date().toISOString() });
}

async function buildFile({ index, admin: adminKey }) {
  // codici attivi: anche con la lista vuota (tutti revocati) le voci restano chiuse e nessuno legge i PIN;
  // solo «Disattiva i codici» (access = null) rende i PIN visibili senza codice
  const access = index.access || null;
  const master = access ? b64ToBytes(access.master) : null;
  const list = [];
  for (const it of index.items) {
    const secret = b64urlToBytes(it.s);
    const id = await lookupId(secret);
    list.push([id, await seal(await entryKey(secret, master), { plate: it.plate, card: it.card || '', pin: it.pin }, id)]);
  }
  list.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  let wraps = null;
  if (access) {
    wraps = [];
    for (const c of access.codes) wraps.push(await seal(b64ToBytes(c.key), { k: access.master }, 'access'));
    wraps.sort((a, b) => (a.iv < b.iv ? -1 : 1)); // ordine casuale, non quello dell'elenco
  }
  const box = await seal(adminKey.key, { ...index, migrated: undefined }, 'admin');
  return {
    format: APP,
    v: 2,
    admin: { salt: adminKey.salt, iter: adminKey.iter, ...box },
    op: access ? { salt: access.salt, iter: access.iter, wraps } : null,
    entries: Object.fromEntries(list),
  };
}

function normalizeIndex(idx) {
  const items = Array.isArray(idx?.items) ? idx.items : [];
  const a = idx?.access;
  return {
    v: 2,
    access: a?.salt && a?.master ? { ...a, codes: (a.codes || []).filter((c) => c?.code && c?.key) } : null,
    items: items.filter((it) => it && it.s && it.plate).map((it) => ({ ...it, id: it.id || newId() })),
    legacyOp: idx?.opPassword || null,
  };
}

/** Converte la vecchia password unica nel primo codice di accesso abilitato. */
async function migrateIndex(index) {
  if (index.legacyOp) {
    if (!index.access) {
      index.access = newAccess();
      const code = normCode(index.legacyOp);
      if (code) await addCodeTo(index.access, code, 'ex password per chi scansiona');
    }
    index.migrated = true;
  }
  delete index.legacyOp;
  return index;
}

/* ============================== server ============================== */

function apiMessage(status, data) {
  if (status === 401) return 'Chiave di gestione non valida.';
  if (status === 429) return `Troppi tentativi: riprova tra ${Math.max(1, Math.ceil((data?.retryAfter || 60) / 60))} minuti.`;
  if (status === 409 || status === 412) return "Conflitto: l'archivio è stato modificato da un altro dispositivo.";
  if (status === 413) return "L'archivio è troppo grande.";
  if (status === 503 && data?.error === 'no_admin_token') return data.message || 'Sul server manca la chiave di gestione.';
  return data?.message || `Errore del server (${status}).`;
}

const api = {
  get cfg() { return store.get(LS_SRV); },

  async req(path, { method = 'GET', body, headers = {}, token = this.cfg?.token, raw = false } = {}) {
    let res;
    try {
      res = await fetch(`api/${path}`, {
        method,
        cache: 'no-store',
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
    } catch {
      throw Object.assign(new Error('Server non raggiungibile: controlla la connessione.'), { status: 0 });
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* risposta non JSON */ }
    if (!res.ok) throw Object.assign(new Error(apiMessage(res.status, data)), { status: res.status, data });
    // versione dell'archivio: intestazione propria del server (Cloudflare può modificare l'ETag)
    return raw ? { text, etag: res.headers.get('X-Archivio-Versione') || res.headers.get('ETag') } : data;
  },

  async getDb(token) {
    try {
      const r = await this.req('db', { raw: true, ...(token ? { token } : {}) });
      return { file: JSON.parse(r.text), sha: r.etag };
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  },

  /** sha = ETag della versione letta; senza sha crea l'archivio, solo se non esiste già. */
  async putDb(file, sha) {
    try {
      const headers = sha ? { 'If-Match': sha, 'X-Archivio-Base': sha } : { 'If-None-Match': '*', 'X-Archivio-Nuovo': '1' };
      await this.req('db', { method: 'PUT', body: JSON.stringify(file, null, 1), headers });
    } catch (e) {
      if (e.status === 412) e.status = 409;
      throw e;
    }
  },
};

/** Informazioni del server: versione, indirizzo pubblico da usare nei QR, NAS o Cloudflare. */
let serverInfo = null;
async function loadServerInfo() {
  if (!serverInfo) {
    try { serverInfo = await api.req('health', { token: null }); } catch { return {}; }
  }
  return serverInfo;
}

/* ============================== interfaccia: helper ============================== */

function toast(message, kind = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast show ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.className = 'toast'; }, kind === 'error' ? 5000 : 2600);
}

let busyDepth = 0;
async function withBusy(message, fn) {
  const el = $('#busy');
  $('[data-msg]', el).textContent = message;
  busyDepth++;
  el.hidden = false;
  try { return await fn(); } finally { if (--busyDepth === 0) el.hidden = true; }
}

function setFormError(form, message) {
  const el = $('[data-error]', form);
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
}

function setFormBusy(form, on) {
  for (const b of $$('button', form)) {
    b.disabled = on;
    if (b.type === 'submit') {
      if (on) { b.dataset.label = b.textContent; b.textContent = 'Attendere…'; } else if (b.dataset.label) { b.textContent = b.dataset.label; }
    }
  }
}

/**
 * Apre un <dialog> con un <form>. `submit(formData, form)` restituisce il valore
 * con cui chiudere; se lancia un errore il messaggio resta nel dialogo.
 */
function runDialog(dlg, { init, submit }) {
  return new Promise((resolve) => {
    const form = $('form', dlg);
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      form.removeEventListener('submit', onSubmit);
      dlg.removeEventListener('close', onClose);
      if (dlg.open) dlg.close();
      resolve(value);
    };
    const onClose = () => finish(null);
    const onSubmit = async (e) => {
      e.preventDefault();
      setFormError(form, '');
      setFormBusy(form, true);
      try {
        const value = await submit(new FormData(form), form);
        if (value !== undefined) finish(value);
      } catch (err) {
        setFormError(form, err?.message || String(err));
      } finally {
        setFormBusy(form, false);
      }
    };
    if (dlg.open) dlg.close();
    form.reset();
    setFormError(form, '');
    init?.(form);
    form.addEventListener('submit', onSubmit);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });
}

function askPassword({ title, message, verify, remember = true, code = false }) {
  const dlg = $('#dlg-pass');
  return runDialog(dlg, {
    init(form) {
      $('[data-title]', dlg).textContent = title;
      $('[data-msg]', dlg).textContent = message;
      $('[data-remember]', dlg).hidden = !remember;
      form.pw.type = code ? 'text' : 'password';
      form.pw.placeholder = code ? 'Codice' : 'Password';
      form.pw.autocomplete = code ? 'off' : 'current-password';
      form.pw.setAttribute('autocapitalize', code ? 'characters' : 'off');
      form.pw.spellcheck = false;
    },
    async submit(fd, form) {
      try {
        return await verify(String(fd.get('pw')), remember && form.remember.checked);
      } catch (e) {
        form.pw.select();
        if (e?.name === 'OperationError') throw new Error('Password errata, riprova.');
        throw e;
      }
    },
  });
}

function askNewPassword({ title, message, min = 8 }) {
  const dlg = $('#dlg-newpass');
  return runDialog(dlg, {
    init(form) {
      $('[data-title]', dlg).textContent = title;
      $('[data-msg]', dlg).textContent = message;
      form.pw1.minLength = min;
    },
    submit(fd) {
      const pw = String(fd.get('pw1'));
      if (pw.length < min) throw new Error(`La password deve avere almeno ${min} caratteri.`);
      if (pw !== fd.get('pw2')) throw new Error('Le due password non coincidono.');
      return pw;
    },
  });
}

function confirmBox({ title, message, ok = 'Conferma', danger = false, cancel = true }) {
  const dlg = $('#dlg-confirm');
  return runDialog(dlg, {
    init() {
      $('[data-title]', dlg).textContent = title;
      $('[data-msg]', dlg).textContent = message;
      const okBtn = $('[data-ok]', dlg);
      okBtn.textContent = ok;
      okBtn.classList.toggle('danger', danger);
      okBtn.classList.toggle('primary', !danger);
      $('[data-cancel]', dlg).hidden = !cancel;
    },
    submit: () => true,
  }).then(Boolean);
}

/* ============================== navigazione ============================== */

const VIEWS = ['home', 'result', 'scan', 'admin'];

function showView(name) {
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== name;
  for (const a of $$('.nav a')) a.classList.toggle('active', a.dataset.nav === name);
  // «Gestione» compare nel menu solo sui dispositivi collegati con la chiave di gestione;
  // altrove si apre dall'indirizzo …/#admin
  $('[data-nav="admin"]').hidden = !api.cfg?.token;
  window.scrollTo(0, 0);
}

/*
 * Segreto del QR in lettura: resta solo in memoria. L'indirizzo della pagina diventa «#lettura»,
 * così il segreto non rimane nella barra degli indirizzi, nei pulsanti avanti/indietro,
 * nelle schede riaperte o sincronizzate e nei link condivisi.
 */
const READ_HASH = 'lettura';
let readingK = null;

/** Apre la lettura di un QR senza mettere il suo segreto nell'indirizzo. */
function openReading(k) {
  readingK = k;
  if (location.hash === `#${READ_HASH}`) route();
  else location.hash = READ_HASH;
}

function route() {
  stopScan();
  ++lookupSeq; // una lettura in corso non deve più riprendersi la schermata
  for (const d of $$('dialog[open]')) d.close();
  const hash = location.hash.slice(1);
  const k = new URLSearchParams(hash).get('k');
  if (k) {
    // QR aperto dalla fotocamera del telefono: il segreto passa in memoria e sparisce dall'indirizzo
    readingK = k;
    history.replaceState(history.state, '', `${location.pathname}${location.search}#${READ_HASH}`);
    return showResult(k);
  }
  if (hash === READ_HASH) {
    if (readingK) return showResult(readingK);
    return showResultError('Scansiona di nuovo il QR', "Per sicurezza il codice del QR non resta nell'indirizzo della pagina: inquadra di nuovo il QR per vedere il PIN.", { retry: false });
  }
  readingK = null;
  if (hash === 'scan') return showScan();
  if (hash === 'admin') return showAdmin();
  showHome();
}

function showHome() {
  showView('home');
}

/* ============================== lettura PIN ============================== */

let lookupSeq = 0;

function setResult(state) {
  for (const el of $$('#view-result [data-state]')) el.hidden = el.dataset.state !== state;
}

function showResultError(title, message, { retry = true } = {}) {
  showView('result');
  $('#res-err-title').textContent = title;
  $('#res-err-msg').textContent = message;
  $('#btn-result-retry').hidden = !retry;
  setResult('error');
}

async function showResult(k) {
  showView('result');
  const seq = lookupSeq;
  setResult('loading');
  try {
    if (!parseSecret(k)) throw new UserError('QR non valido', 'Il codice letto non è un QR di questa app.');
    const device = await deviceInfo();
    const ask = (extra = {}) => api.req('lookup', { method: 'POST', token: null, body: { k, device, ...extra } });
    let data;
    try {
      data = await ask();
    } catch (e) {
      if (e.data?.error !== 'code_required') throw lookupError(e);
      // il server indica sale e iterazioni: la chiave del codice (PBKDF2, lenta apposta) la calcola il telefono
      const { salt, iter } = e.data;
      const derive = typeof salt === 'string' && Number.isInteger(iter) && iter > 0 && iter <= 10000000;
      data = await askPassword({
        title: 'Codice di accesso',
        message: "Per vedere il PIN inserisci il tuo codice di accesso (te lo fornisce l'amministratore).",
        code: true,
        remember: false,
        async verify(input) {
          const code = normCode(input);
          if (!code) throw new Error('Inserisci il codice.');
          try {
            // la chiave del codice; a un server di una versione precedente si manda il codice e la calcola lui
            return await ask(derive ? { key: bytesToB64(await pbkdf2(code, b64ToBytes(salt), iter)) } : { code });
          } catch (err) {
            if (err.data?.error === 'code_invalid') throw new Error('Codice non valido o revocato.');
            throw lookupError(err);
          }
        },
      });
      if (data == null) throw new Cancelled();
    }
    if (seq !== lookupSeq) return;
    $('#res-plate').textContent = data.plate;
    $('#res-card').textContent = groupCard(data.card);
    $('#res-card').dataset.raw = data.card || '';
    $('#res-card-plate').textContent = data.plate;
    $('#res-card-wrap').hidden = !data.card;
    $('#res-pin').textContent = data.pin;
    setResult('ok');
    buzz(40);
  } catch (e) {
    if (seq !== lookupSeq) return;
    if (e instanceof Cancelled) return showResultError('PIN non mostrato', 'Serve un codice di accesso valido per vedere il PIN.');
    showResultError(e.title || 'Errore', e.message || String(e));
  }
}

/** Traduce le risposte del server in messaggi per chi scansiona. */
function lookupError(e) {
  const code = e.data?.error;
  if (e.status === 0) return new UserError('Connessione assente', 'Per vedere il PIN serve la connessione: ogni lettura viene registrata sul server.');
  if (code === 'not_found') return new UserError('QR non riconosciuto', "Questo QR non corrisponde a nessuna targa in archivio.\nSe hai usato «Rigenera QR» o hai eliminato la targa, le etichette precedenti non valgono più.");
  if (code === 'too_many') return new UserError('Troppi tentativi', `Per sicurezza le letture sono sospese. Riprova tra ${Math.max(1, Math.ceil((e.data.retryAfter || 900) / 60))} minuti.`);
  if (code === 'no_db') return new UserError('Archivio non disponibile', "L'archivio delle targhe non è ancora stato creato.");
  if (code === 'old_format') return new UserError('Archivio da aggiornare', "L'amministratore deve aprire Gestione una volta per aggiornare l'archivio.");
  if (code === 'bad_qr') return new UserError('QR non valido', 'Il codice letto non è un QR di questa app.');
  if (code === 'busy') return new UserError('Server occupato', 'Ci sono troppe richieste in questo momento: riprova tra qualche secondo.');
  return new UserError('Errore', e.message || String(e));
}

/**
 * Descrizione del telefono registrata con ogni lettura: identificativo casuale
 * salvato sul telefono, modello, sistema e browser. Numero e IMEI non sono
 * accessibili a una pagina web.
 */
let deviceCache = null;
async function deviceInfo() {
  if (deviceCache) return deviceCache;
  let id = store.get(LS_DEVICE);
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,32}$/.test(id)) { id = b64url(rand(9)); store.set(LS_DEVICE, id); }
  const ua = navigator.userAgent;
  let model = '';
  let os = '';
  let browser = '';
  const uad = navigator.userAgentData;
  if (uad?.getHighEntropyValues) {
    try {
      const h = await uad.getHighEntropyValues(['model', 'platformVersion']);
      model = h.model || '';
      os = [uad.platform, h.platformVersion].filter(Boolean).join(' ');
      browser = (uad.brands || []).map((b) => b.brand).find((b) => !/not.?a.?brand|chromium/i.test(b)) || '';
    } catch { /* non disponibile */ }
  }
  const ios = ua.match(/(iPhone|iPad|iPod).*? OS (\d+)[_.](\d+)/);
  const android = ua.match(/Android ([\d.]+)(?:; ([^;)]+))?/);
  if (!os) {
    if (ios) os = `iOS ${ios[2]}.${ios[3]}`;
    else if (android) os = `Android ${android[1]}`;
    else if (/Windows/.test(ua)) os = 'Windows';
    else if (/Mac OS X/.test(ua)) os = 'macOS';
    else if (/Linux/.test(ua)) os = 'Linux';
  }
  if (!model) {
    if (ios) model = ios[1];
    else if (android?.[2] && android[2].trim() !== 'K') model = android[2].trim();
  }
  if (!browser) {
    browser = /SamsungBrowser/.test(ua) ? 'Samsung Internet'
      : /EdgA?\/|EdgiOS/.test(ua) ? 'Edge'
        : /FxiOS|Firefox/.test(ua) ? 'Firefox'
          : /CriOS|Chrome/.test(ua) ? 'Chrome'
            : /Safari/.test(ua) ? 'Safari' : '';
  }
  if (navigator.standalone || window.matchMedia?.('(display-mode: standalone)').matches) browser = `${browser} (app)`.trim();
  deviceCache = { id, model, os, browser };
  return deviceCache;
}

/* ============================== scanner ============================== */

const scan = { stream: null, timer: 0, detector: null };
const scanCanvas = document.createElement('canvas');

function setScanStatus(text, warn = false) {
  const el = $('#scan-status');
  el.textContent = text;
  el.classList.toggle('warn', warn);
}

async function getDetector() {
  try {
    if ('BarcodeDetector' in window && (await window.BarcodeDetector.getSupportedFormats()).includes('qr_code')) {
      return new window.BarcodeDetector({ formats: ['qr_code'] });
    }
  } catch { /* non supportato */ }
  return null;
}

async function showScan() {
  showView('scan');
  setScanStatus('Avvio fotocamera…');
  if (!navigator.mediaDevices?.getUserMedia) {
    setScanStatus('Fotocamera non disponibile qui: usa «Usa una foto».', true);
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    if (location.hash !== '#scan') { stream.getTracks().forEach((t) => t.stop()); return; }
    stopScan();
    scan.stream = stream;
    const video = $('#scan-video');
    video.srcObject = stream;
    await video.play().catch(() => {});
    scan.detector = await getDetector();
    if (!scan.detector) await loadScript('lib/jsQR.js');
    setScanStatus('Inquadra il QR code');
    scanTick();
  } catch (e) {
    setScanStatus(e?.name === 'NotAllowedError'
      ? "Accesso alla fotocamera negato. Consentilo nelle impostazioni del browser oppure usa «Usa una foto»."
      : 'Impossibile avviare la fotocamera: usa «Usa una foto».', true);
  }
}

function stopScan() {
  clearTimeout(scan.timer);
  if (scan.stream) scan.stream.getTracks().forEach((t) => t.stop());
  scan.stream = null;
  const video = $('#scan-video');
  if (video) video.srcObject = null;
}

async function decodeFrom(source, width, height, { maxDim = 800, inversion = 'dontInvert' } = {}) {
  if (!window.jsQR) await loadScript('lib/jsQR.js');
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  scanCanvas.width = w;
  scanCanvas.height = h;
  const ctx = scanCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h);
  return window.jsQR(img.data, w, h, { inversionAttempts: inversion })?.data || null;
}

async function scanTick() {
  if (!scan.stream) return;
  const video = $('#scan-video');
  let text = null;
  if (video.readyState >= 2 && video.videoWidth) {
    try {
      text = scan.detector
        ? (await scan.detector.detect(video))[0]?.rawValue || null
        : await decodeFrom(video, video.videoWidth, video.videoHeight, { maxDim: 720 });
    } catch { /* fotogramma non leggibile */ }
  }
  if (!scan.stream) return;
  if (text) { onScanned(text); return; }
  scan.timer = setTimeout(scanTick, 120);
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new UserError('Immagine non leggibile', 'Il file scelto non è un\'immagine valida.'));
    img.src = URL.createObjectURL(file);
  });
}

async function onPhoto(file) {
  if (!file) return;
  stopScan();
  try {
    const text = await withBusy('Lettura del QR…', async () => {
      const img = await loadImage(file);
      try {
        const detector = await getDetector();
        if (detector) {
          const found = (await detector.detect(img).catch(() => []))[0]?.rawValue;
          if (found) return found;
        }
        for (const maxDim of [1600, 1000, 600]) {
          const found = await decodeFrom(img, img.naturalWidth, img.naturalHeight, { maxDim, inversion: 'attemptBoth' });
          if (found) return found;
        }
        return null;
      } finally {
        URL.revokeObjectURL(img.src);
      }
    });
    if (!text) {
      showResultError('QR non trovato', 'Non ho trovato un QR code nella foto. Riprova inquadrandolo da vicino, dritto e ben illuminato.');
      return;
    }
    onScanned(text);
  } catch (e) {
    showResultError(e.title || 'Errore', e.message || String(e));
  }
}

function onScanned(text) {
  stopScan();
  buzz(60);
  let k = null;
  try { k = new URLSearchParams(new URL(text).hash.slice(1)).get('k'); } catch { /* non è un URL */ }
  if (!k) {
    showResultError('QR non riconosciuto', `Questo QR non appartiene a questa app.\nContenuto: ${text.slice(0, 120)}`);
    return;
  }
  openReading(k);
}

/* ============================== QR code ============================== */

async function makeQr(text) {
  if (!window.qrcode) await loadScript('lib/qrcode.js');
  const qr = window.qrcode(0, 'Q');
  qr.addData(text);
  qr.make();
  return qr;
}

async function qrSvg(text, margin = 2) {
  const qr = await makeQr(text);
  const n = qr.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n;) {
      if (!qr.isDark(r, c)) { c++; continue; }
      let e = c;
      while (e < n && qr.isDark(r, e)) e++;
      d += `M${c + margin} ${r + margin}h${e - c}v1h-${e - c}z`;
      c = e;
    }
  }
  const size = n + margin * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${size}" height="${size}" fill="#fff"/><path fill="#000" d="${d}"/></svg>`;
}

async function qrPngBlob(item) {
  const qr = await makeQr(qrUrl(item.s));
  const n = qr.getModuleCount();
  const margin = 4;
  const cell = 12;
  const qrPx = (n + margin * 2) * cell;
  const textH = Math.round(qrPx * 0.22);
  const canvas = document.createElement('canvas');
  canvas.width = qrPx;
  canvas.height = qrPx + textH;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect((c + margin) * cell, (r + margin) * cell, cell, cell);
  await document.fonts?.load('800 40px Inter').catch(() => {});
  g.font = `800 ${Math.round(textH * 0.5)}px Inter, Arial, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(item.plate, qrPx / 2, qrPx + textH * 0.36, qrPx - 2 * margin * cell);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

/* ============================== gestione ============================== */

const admin = { index: null, selected: new Set(), revealed: new Set() };

function adminPanel(name) {
  for (const p of $$('#view-admin [data-panel]')) p.hidden = p.dataset.panel !== name;
}

function adminMessage(title, text, { retry = 'Riprova' } = {}) {
  $('#admin-msg-title').textContent = title;
  $('#admin-msg-text').textContent = text;
  $('#btn-admin-retry').textContent = retry;
  adminPanel('message');
}

const SETUP_HELP = {
  nas: 'Inserisci la <b>chiave di gestione</b>: è il valore <code>ADMIN_TOKEN</code> del file <code>.env</code> sul NAS. Resta salvata solo su questo dispositivo.',
  cloudflare: 'Inserisci la <b>chiave di gestione</b>: è il segreto <code>ADMIN_TOKEN</code> del Worker su Cloudflare (Workers &amp; Pages → il Worker → Settings → Variables and Secrets). Resta salvata solo su questo dispositivo.',
};

function fillSetup(error = '') {
  const form = $('#form-setup');
  const help = SETUP_HELP[serverInfo?.platform || 'nas'];
  if (help) $('#setup-help').innerHTML = help;
  if (!error && serverInfo && serverInfo.admin === false) {
    error = serverInfo.platform === 'cloudflare'
      ? 'Sul server manca la chiave di gestione: in Cloudflare aggiungi al Worker il segreto ADMIN_TOKEN, di almeno 20 caratteri (Settings → Variables and Secrets).'
      : 'Sul server manca la chiave di gestione (ADMIN_TOKEN).';
  }
  form.token.value = api.cfg?.token || '';
  $('#btn-setup-cancel').hidden = !api.cfg?.token;
  setFormError(form, error);
  adminPanel('setup');
}

/** Apre l'elenco amministratore: chiave in memoria, salvata, oppure password. */
async function openIndex(file) {
  const a = file.admin;
  const attempt = async (key) => {
    const idx = await unseal(key, a, 'admin');
    session.admin = { salt: a.salt, iter: a.iter, key };
    return migrateIndex(normalizeIndex(idx));
  };
  const stored = store.get(LS_ADMIN);
  const candidates = [];
  if (session.admin?.salt === a.salt) candidates.push(session.admin.key);
  if (stored?.salt === a.salt) candidates.push(b64ToBytes(stored.key));
  for (const key of candidates) {
    try { return await attempt(key); } catch { /* chiave non valida */ }
  }
  const idx = await askPassword({
    title: 'Password amministratore',
    message: "Inserisci la password amministratore per aprire l'archivio.",
    async verify(pw, remember) {
      const key = await pbkdf2(pw, b64ToBytes(a.salt), a.iter);
      const result = await attempt(key);
      store.set(LS_ADMIN, remember ? { salt: a.salt, key: bytesToB64(key) } : null);
      return result;
    },
  });
  if (idx == null) throw new Cancelled();
  return idx;
}

/**
 * Legge l'archivio più recente dal server, applica `fn` e lo riscrive.
 * In caso di conflitto (modifica da un altro dispositivo) riprova da capo.
 */
async function mutate(label, fn) {
  return withBusy(label, async () => {
    for (let attempt = 1; ; attempt++) {
      const remote = await api.getDb();
      if (!remote) throw new Error('Archivio non trovato sul server: ricarica la pagina.');
      const index = await openIndex(remote.file);
      const ctx = { index, admin: session.admin };
      const result = await fn(ctx);
      const file = await buildFile(ctx);
      try {
        await api.putDb(file, remote.sha);
      } catch (e) {
        if (e.status === 409 && attempt < 4) { await sleep(700 * attempt); continue; }
        throw e;
      }
      delete ctx.index.migrated;
      admin.index = ctx.index;
      session.admin = ctx.admin;
      if (store.get(LS_ADMIN)) store.set(LS_ADMIN, { salt: ctx.admin.salt, key: bytesToB64(ctx.admin.key) });
      return result;
    }
  });
}

function handleActionError(e) {
  if (e instanceof Cancelled) return;
  if (e?.status === 401) { toast(e.message, 'error'); fillSetup(e.message); return; }
  toast(e?.message || String(e), 'error');
}

let adminSeq = 0;
async function showAdmin() {
  showView('admin');
  const seq = ++adminSeq;
  if (!window.isSecureContext || !crypto.subtle) {
    adminMessage('Serve una connessione sicura', "La gestione funziona solo aprendo l'app dal suo indirizzo https pubblico.");
    return;
  }
  if (!api.cfg?.token) {
    await loadServerInfo();
    if (seq === adminSeq) fillSetup();
    return;
  }
  if (!admin.index) adminPanel('loading');
  try {
    await loadServerInfo();
    const remote = await api.getDb();
    if (seq !== adminSeq) return;
    if (!remote) { admin.index = null; adminPanel('create'); return; }
    admin.index = await openIndex(remote.file);
    if (seq !== adminSeq) return;
    if (admin.index.migrated) {
      await mutate("Aggiornamento dell'archivio…", () => {});
      const first = admin.index.access?.codes?.[0]?.code;
      confirmBox({
        title: 'Codici di accesso attivati',
        message: first
          ? `La password per chi scansiona è diventata il primo codice di accesso abilitato: ${first}\nMaiuscole e minuscole sono indifferenti. Puoi aggiungere altri codici da Impostazioni → Codici di accesso.`
          : 'La vecchia password per chi scansiona non era un codice alfanumerico ed è stata rimossa: aggiungi i codici di accesso da Impostazioni.',
        ok: 'Ho capito',
        cancel: false,
      });
    }
    if (admin.index.access && !admin.index.access.codes.length && !remote.file.op) {
      await mutate("Aggiornamento dell'archivio…", () => {});
      confirmBox({
        title: 'Letture bloccate',
        message: 'Tutti i codici di accesso erano stati revocati, ma le versioni precedenti lasciavano comunque leggere i PIN senza codice. Ora le letture sono bloccate finché non aggiungi un codice.\nSe invece vuoi che il PIN sia visibile a chiunque scansioni, usa «Disattiva i codici» in Impostazioni → Codici di accesso.',
        ok: 'Ho capito',
        cancel: false,
      });
    }
    adminPanel('main');
    renderList();
  } catch (e) {
    if (seq !== adminSeq) return;
    if (e instanceof Cancelled) { admin.index = null; adminMessage('Archivio bloccato', 'Serve la password amministratore per aprire l\'elenco delle targhe.', { retry: 'Sblocca' }); return; }
    if (e?.status === 401) { fillSetup(e.message); return; }
    adminMessage('Impossibile aprire l\'archivio', e.message || String(e));
  }
}

function sortedItems() {
  return [...admin.index.items].sort((a, b) => a.plate.localeCompare(b.plate, 'it', { numeric: true }));
}

function visibleItems() {
  const raw = $('#search').value.trim();
  const q = raw.toUpperCase();
  const qPlate = normPlate(raw);
  const qCard = compact(raw);
  return sortedItems().filter((it) => !raw
    || (qPlate && it.plate.includes(qPlate))
    || (qCard && compact(it.card).includes(qCard))
    || (it.note || '').toUpperCase().includes(q));
}

function renderList() {
  if (!admin.index) return;
  const ids = new Set(admin.index.items.map((it) => it.id));
  for (const id of admin.selected) if (!ids.has(id)) admin.selected.delete(id);

  const items = visibleItems();
  $('#count').textContent = admin.index.items.length;
  $('#plates').innerHTML = items.map((it) => {
    const sel = admin.selected.has(it.id);
    const shown = admin.revealed.has(it.id);
    return `<li class="plate-row${sel ? ' selected' : ''}" data-id="${esc(it.id)}">
      <input type="checkbox" data-act="select" aria-label="Seleziona ${esc(it.plate)}"${sel ? ' checked' : ''}>
      <div class="info">
        <span class="c-plate"><span class="mini-plate">${esc(it.plate)}</span></span>
        <span class="c-card${it.card ? '' : ' empty'}">${it.card ? `<span class="cc-mini" title="Codice carta"><span class="cc-chip" aria-hidden="true"></span><span class="cc-num">${esc(groupCard(it.card))}</span></span>` : '<span class="muted">—</span>'}</span>
        <span class="c-pin"><span class="m-label">PIN</span> <button type="button" class="pin-toggle" data-act="pin" title="Mostra o nascondi il PIN">${shown ? esc(it.pin) : '••••'}</button></span>
        <span class="c-note note">${esc(it.note || '')}</span>
      </div>
      <div class="actions">
        <button type="button" class="btn small" data-act="qr">QR</button>
        <button type="button" class="btn small ghost" data-act="edit">Modifica</button>
        <button type="button" class="btn small ghost danger" data-act="del">Elimina</button>
      </div>
    </li>`;
  }).join('');

  $('#plates-head').hidden = !items.length;
  const empty = $('#empty');
  if (!admin.index.items.length) {
    empty.textContent = 'Nessuna targa in archivio. Premi «+ Aggiungi» oppure «Importa».';
    empty.hidden = false;
  } else if (!items.length) {
    empty.textContent = 'Nessuna targa corrisponde alla ricerca.';
    empty.hidden = false;
  } else {
    empty.hidden = true;
  }
  updateSelectionUi();
}

function updateSelectionUi() {
  const visible = visibleItems();
  const n = admin.selected.size;
  const all = $('#chk-all');
  const selVisible = visible.filter((it) => admin.selected.has(it.id)).length;
  all.checked = visible.length > 0 && selVisible === visible.length;
  all.indeterminate = selVisible > 0 && selVisible < visible.length;
  $('#btn-print').textContent = n ? `Stampa QR (${n})` : 'Stampa QR';
}

const findItem = (id) => admin.index?.items.find((it) => it.id === id);

function editEntry(item) {
  const dlg = $('#dlg-entry');
  return runDialog(dlg, {
    init(form) {
      $('[data-title]', dlg).textContent = item ? 'Modifica targa' : 'Nuova targa';
      form.plate.value = item?.plate || '';
      form.card.value = item?.card || '';
      form.pin.value = item?.pin || '';
      form.note.value = item?.note || '';
      $('[data-gen]', dlg).onclick = () => { form.pin.value = randomPin(); };
    },
    submit(fd) {
      const plate = normPlate(fd.get('plate'));
      const card = normCard(fd.get('card'));
      const pin = String(fd.get('pin')).trim();
      const note = String(fd.get('note')).trim();
      if (!plate) throw new Error('Inserisci la targa.');
      if (plate.length > 16) throw new Error('La targa è troppo lunga.');
      if (card.length > 40) throw new Error('Il codice carta è troppo lungo.');
      if (!pin) throw new Error('Inserisci il PIN.');
      if (admin.index.items.some((x) => x.plate === plate && x.id !== item?.id)) throw new Error(`La targa ${plate} è già in archivio.`);
      return { plate, card, pin, note };
    },
  });
}

async function actAdd() {
  const v = await editEntry(null);
  if (!v) return;
  try {
    const item = await mutate('Salvataggio…', ({ index }) => {
      if (index.items.some((x) => x.plate === v.plate)) throw new Error(`La targa ${v.plate} è già in archivio.`);
      const now = new Date().toISOString();
      const it = { id: newId(), s: newSecret(), plate: v.plate, card: v.card, pin: v.pin, note: v.note, created: now, updated: now };
      index.items.push(it);
      return it;
    });
    renderList();
    toast(`Targa ${item.plate} aggiunta`);
    showQr(item.id);
  } catch (e) { handleActionError(e); }
}

async function actEdit(id) {
  const item = findItem(id);
  if (!item) return;
  const v = await editEntry(item);
  if (!v) return;
  try {
    await mutate('Salvataggio…', ({ index }) => {
      const it = index.items.find((x) => x.id === id);
      if (!it) throw new Error('Questa targa è stata eliminata da un altro dispositivo.');
      if (index.items.some((x) => x.plate === v.plate && x.id !== id)) throw new Error(`La targa ${v.plate} è già in archivio.`);
      Object.assign(it, v, { updated: new Date().toISOString() });
    });
    renderList();
    toast('Modifiche salvate');
  } catch (e) { handleActionError(e); }
}

async function actDelete(id) {
  const item = findItem(id);
  if (!item) return;
  const ok = await confirmBox({ title: `Eliminare ${item.plate}?`, message: 'Il suo QR smetterà di funzionare.', ok: 'Elimina', danger: true });
  if (!ok) return;
  try {
    await mutate('Eliminazione…', ({ index }) => { index.items = index.items.filter((x) => x.id !== id); });
    admin.selected.delete(id);
    renderList();
    toast(`Targa ${item.plate} eliminata`);
  } catch (e) { handleActionError(e); }
}

async function actRegen(id) {
  const item = findItem(id);
  if (!item) return;
  const ok = await confirmBox({
    title: `Rigenerare il QR di ${item.plate}?`,
    message: "Il QR attuale smetterà di funzionare e dovrai stampare e applicare la nuova etichetta. Utile se un'etichetta è andata persa.",
    ok: 'Rigenera', danger: true,
  });
  if (!ok) return;
  try {
    await mutate('Rigenerazione QR…', ({ index }) => {
      const it = index.items.find((x) => x.id === id);
      if (!it) throw new Error('Questa targa non esiste più.');
      it.s = newSecret();
      it.updated = new Date().toISOString();
    });
    renderList();
    toast('Nuovo QR generato');
    showQr(id);
  } catch (e) { handleActionError(e); }
}

async function showQr(id) {
  const item = findItem(id);
  if (!item) return;
  const dlg = $('#dlg-qr');
  $('[data-plate]', dlg).textContent = item.plate;
  $('[data-qr]', dlg).innerHTML = await qrSvg(qrUrl(item.s));
  const act = (name) => $(`[data-act="${name}"]`, dlg);
  act('print').onclick = () => { dlg.close(); printFlow([item]); };
  act('png').onclick = async () => download(await qrPngBlob(item), `QR_${item.plate}.png`);
  const shareBtn = act('share');
  shareBtn.hidden = !navigator.canShare?.({ files: [new File([''], 'x.png', { type: 'image/png' })] });
  shareBtn.onclick = async () => {
    const file = new File([await qrPngBlob(item)], `QR_${item.plate}.png`, { type: 'image/png' });
    try { await navigator.share({ files: [file], title: `QR ${item.plate}` }); } catch { /* annullato */ }
  };
  act('test').onclick = () => { dlg.close(); openReading(item.s); };
  act('regen').onclick = () => { dlg.close(); actRegen(id); };
  if (!dlg.open) dlg.showModal();
}

async function printFlow(items) {
  if (!items.length) { toast('Nessuna targa da stampare'); return; }
  const dlg = $('#dlg-print');
  const prefs = store.get(LS_PRINT) || {};
  const opts = await runDialog(dlg, {
    init(form) {
      $('[data-info]', dlg).textContent = items.length === 1 ? `Etichetta per ${items[0].plate}.` : `${items.length} etichette, ordinate per targa.`;
      if (prefs.size) form.size.value = prefs.size;
      if (prefs.caption != null) form.caption.checked = prefs.caption;
    },
    submit: (fd) => ({ size: String(fd.get('size')), caption: fd.get('caption') === 'on' }),
  });
  if (!opts) return;
  store.set(LS_PRINT, opts);
  const area = $('#print-area');
  area.style.setProperty('--qr', `${opts.size}mm`);
  const labels = [];
  for (const it of items) {
    labels.push(`<div class="lbl">${await qrSvg(qrUrl(it.s), 1)}<div class="lbl-plate">${esc(it.plate)}</div>${opts.caption ? '<div class="lbl-cap">Scansiona per il PIN</div>' : ''}</div>`);
  }
  area.innerHTML = labels.join('');
  await sleep(60);
  window.print();
}

/** Divide una riga CSV: «;» o tabulazione se presenti, altrimenti la virgola; rispetta le virgolette. */
function splitRow(line) {
  const delim = line.includes(';') ? ';' : line.includes('\t') ? '\t' : ',';
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch !== '"') cur += ch;
      else if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
    } else if (ch === '"' && !cur.trim()) { quoted = true; cur = ''; }
    else if (ch === delim) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim().replace(/^="(.*)"$/, '$1')); // ="0042" = testo per Excel
}

/**
 * Righe: TARGA;CARTA;PIN;NOTA, oppure TARGA;PIN con due sole colonne.
 * Con una riga di intestazione (Targa, Codice carta, PIN, Nota) l'ordine è libero.
 */
function parseImport(text) {
  const rows = [];
  const errors = [];
  let map = null;
  let first = true;
  text.split(/\r?\n/).forEach((line, i) => {
    const l = line.trim();
    if (!l) return;
    let parts = splitRow(l);
    if (first) {
      first = false;
      const find = (re) => parts.findIndex((p) => re.test(p.trim()));
      if (find(/^targa$/i) >= 0 && find(/^pin$/i) >= 0) {
        map = { plate: find(/^targa$/i), card: find(/carta/i), pin: find(/^pin$/i), note: find(/^not[ae]$/i) };
        return;
      }
    }
    if (parts.length < 2) {
      const m = l.match(/^(.+?)\s+(\S+)$/);
      parts = m ? [m[1], m[2]] : parts;
    }
    const at = (k) => (map ? (map[k] >= 0 ? parts[map[k]] || '' : '') : '');
    let plate, card, pin, note;
    if (map) [plate, card, pin, note] = [at('plate'), at('card'), at('pin'), at('note')];
    else if (parts.length === 2) [plate, card, pin, note] = [parts[0], '', parts[1], ''];
    else [plate, card, pin, note] = [parts[0], parts[1], parts[2], parts.slice(3).join(' ')];
    plate = normPlate(plate);
    pin = String(pin || '').trim();
    if (!plate || !pin) { errors.push(`Riga ${i + 1}: «${l.slice(0, 40)}»`); return; }
    rows.push({ plate, card: normCard(card), pin, note: String(note || '').trim() });
  });
  return { rows, errors };
}

async function actImport() {
  const dlg = $('#dlg-import');
  const parsed = await runDialog(dlg, {
    submit(fd) {
      const { rows, errors } = parseImport(String(fd.get('rows')));
      if (errors.length) throw new Error(`Righe non valide (servono almeno targa e PIN):\n${errors.slice(0, 5).join('\n')}`);
      if (!rows.length) throw new Error('Nessuna riga da importare.');
      const plates = rows.map((r) => r.plate);
      const dup = plates.find((p, i) => plates.indexOf(p) !== i);
      if (dup) throw new Error(`La targa ${dup} compare più volte.`);
      return { rows, update: fd.get('update') === 'on' };
    },
  });
  if (!parsed) return;
  try {
    const res = await mutate(`Importazione di ${parsed.rows.length} targhe…`, ({ index }) => {
      const out = { added: 0, updated: 0, skipped: 0 };
      const now = new Date().toISOString();
      for (const r of parsed.rows) {
        const it = index.items.find((x) => x.plate === r.plate);
        if (!it) {
          index.items.push({ id: newId(), s: newSecret(), plate: r.plate, card: r.card, pin: r.pin, note: r.note, created: now, updated: now });
          out.added++;
        } else if (parsed.update) {
          it.pin = r.pin;
          if (r.card) it.card = r.card;
          if (r.note) it.note = r.note;
          it.updated = now;
          out.updated++;
        } else {
          out.skipped++;
        }
      }
      return out;
    });
    renderList();
    toast(`Aggiunte ${res.added}, aggiornate ${res.updated}${res.skipped ? `, ignorate ${res.skipped}` : ''}`);
  } catch (e) { handleActionError(e); }
}

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Numeri lunghi o con zeri iniziali: scritti come testo, altrimenti Excel li altera. */
const xlsText = (v) => (/^\d+$/.test(v) && (v.length > 11 || v.startsWith('0')) ? `="${v}"` : csvCell(v));

function actExport() {
  const head = ['Targa', 'Codice carta', 'PIN', 'Nota', 'Link QR'].join(';');
  const lines = sortedItems().map((it) => [csvCell(it.plate), xlsText(it.card || ''), xlsText(it.pin), csvCell(it.note || ''), csvCell(qrUrl(it.s))].join(';'));
  const csv = '\ufeff' + [head, ...lines].join('\r\n');
  download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `qr-targhe-${new Date().toISOString().slice(0, 10)}.csv`);
}

/** Copia dell'archivio cifrato (db.json): per un backup, o per spostarlo su un'altra installazione. */
async function actDownloadDb() {
  try {
    const remote = await withBusy('Download archivio…', () => api.getDb());
    if (!remote) throw new Error('Archivio non trovato sul server.');
    download(new Blob([JSON.stringify(remote.file, null, 1)], { type: 'application/json' }), `db-${new Date().toISOString().slice(0, 10)}.json`);
  } catch (e) { handleActionError(e); }
}

function openSettings() {
  const dlg = $('#dlg-settings');
  $('[data-repo]', dlg).textContent = `Indirizzo nei QR: ${serverInfo?.publicUrl || APP_BASE}`;
  $('[data-codes-status]', dlg).textContent = codesStatus();
  const act = (name) => $(`[data-act="${name}"]`, dlg);

  const run = (fn) => () => { dlg.close(); fn(); };
  act('reconnect').onclick = run(() => fillSetup());
  act('export').onclick = () => actExport();
  act('download').onclick = () => actDownloadDb();
  act('admin-pw').onclick = run(async () => {
    const pw = await askNewPassword({ title: 'Nuova password amministratore', message: 'Andrà inserita di nuovo sugli altri dispositivi di gestione.', min: 8 });
    if (!pw) return;
    try {
      await mutate('Cambio password…', async (ctx) => { ctx.admin = await newPasswordKey(pw); });
      toast('Password amministratore aggiornata');
    } catch (e) { handleActionError(e); }
  });
  act('codes').onclick = run(() => openCodes());
  act('versions').onclick = run(() => openVersions());
  act('logout').onclick = run(async () => {
    const ok = await confirmBox({
      title: 'Uscire da questo dispositivo?',
      message: 'Verranno cancellate da questo dispositivo la chiave di gestione e le password memorizzate. I dati sul server non vengono toccati.',
      ok: 'Esci', danger: true,
    });
    if (!ok) return;
    for (const k of [LS_SRV, LS_ADMIN]) store.set(k, null);
    session.admin = null;
    admin.index = null;
    admin.selected.clear();
    toast('Dispositivo scollegato');
    location.hash = '';
  });
  dlg.showModal();
}

/* ---------- novità (CHANGELOG.md) ---------- */

/** Legge CHANGELOG.md: per ogni versione («## X.Y.Z — AAAA-MM-GG») le sue voci («- …»). */
function parseChangelog(md) {
  const out = [];
  for (const line of md.split(/\r?\n/)) {
    const h = line.match(/^##\s+(\d+\.\d+\.\d+)(?:\s+\S+\s+(\d{4}-\d{2}-\d{2}))?/);
    if (h) { out.push({ version: h[1], date: h[2] || '', items: [] }); continue; }
    const li = line.match(/^\s*[-*]\s+(.+)/);
    if (li && out.length) out[out.length - 1].items.push(li[1].replace(/\*\*|`/g, '').trim());
  }
  return out;
}

const fmtDay = (iso) => {
  const d = new Date(`${iso}T12:00:00`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' });
};

async function openNews() {
  const dlg = $('#dlg-news');
  const status = $('[data-status]', dlg);
  const list = $('[data-list]', dlg);
  status.textContent = 'Caricamento…';
  list.innerHTML = '';
  if (!dlg.open) dlg.showModal();
  try {
    const res = await fetch('CHANGELOG.md', { cache: 'no-cache' });
    const versions = res.ok ? parseChangelog(await res.text()) : [];
    if (!versions.length) throw new Error('vuoto');
    status.textContent = `Versione in uso: ${APP_VERSION}. La più recente è in alto.`;
    list.innerHTML = versions.map((v) => `<section class="news-v">
        <h3>${esc(v.version)}${v.date ? ` <span class="muted">${esc(fmtDay(v.date))}</span>` : ''}</h3>
        <ul>${v.items.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
      </section>`).join('');
  } catch {
    status.textContent = 'Novità non disponibili: controlla la connessione e riprova.';
  }
}

/* ---------- versioni precedenti dell'archivio ---------- */

const fmtWhen = (iso) => new Date(iso).toLocaleString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

function versionSummary(v) {
  const n = Number(v.entries);
  const c = Number(v.codes);
  return [
    Number.isFinite(n) ? (n === 1 ? '1 targa' : `${n} targhe`) : '',
    !Number.isFinite(c) ? '' : c < 0 ? 'senza codici' : c === 1 ? '1 codice' : `${c} codici`,
    `${Math.max(1, Math.round((v.bytes || 0) / 1024))} KB`,
  ].filter(Boolean).join(' · ');
}

async function openVersions() {
  const dlg = $('#dlg-versions');
  const status = $('[data-status]', dlg);
  const list = $('[data-list]', dlg);
  status.textContent = 'Caricamento…';
  list.innerHTML = '';
  if (!dlg.open) dlg.showModal();
  let versions = [];
  try {
    const data = await api.req('versioni');
    versions = Array.isArray(data?.versions) ? data.versions : [];
    status.textContent = versions.length
      ? `${versions.length === 1 ? '1 versione precedente' : `${versions.length} versioni precedenti`}, la più recente in alto (il server ne conserva al massimo ${data.keep || versions.length}).`
      : 'Nessuna versione precedente: compaiono dal secondo salvataggio in poi.';
  } catch (e) {
    status.textContent = e.status === 404 ? 'Questo server non conserva le versioni precedenti.' : (e.message || String(e));
    return;
  }
  list.innerHTML = versions.map((v) => `<li data-id="${esc(v.id)}">
      <span class="code">${esc(fmtWhen(v.saved))}</span>
      <span class="code-note">${esc(versionSummary(v))}</span>
      <span class="code-actions"><button type="button" class="btn small ghost" data-act="restore">Ripristina</button></span>
    </li>`).join('');
  list.onclick = async (e) => {
    const row = e.target.closest('[data-id]');
    if (!row || !e.target.closest('[data-act="restore"]')) return;
    const v = versions.find((x) => String(x.id) === row.dataset.id);
    if (!v) return;
    dlg.close();
    restoreVersion(v);
  };
}

async function restoreVersion(v) {
  const ok = await confirmBox({
    title: `Ripristinare la versione del ${fmtWhen(v.saved)}?`,
    message: "L'archivio tornerà com'era in quel momento: targhe, PIN, codici di accesso e password amministratore di allora. I QR stampati dopo quella data smettono di funzionare se la loro targa allora non c'era.\nLa versione attuale resta tra le precedenti.",
    ok: 'Ripristina', danger: true,
  });
  if (!ok) { openVersions(); return; }
  try {
    await withBusy('Ripristino…', async () => {
      const r = await api.req(`versioni/${encodeURIComponent(v.id)}`, { raw: true });
      let obj;
      try { obj = JSON.parse(r.text); } catch { throw new Error('La versione scelta non è leggibile.'); }
      if (obj?.format !== APP || !obj.admin || !obj.entries) throw new Error('La versione scelta non è un archivio di QR Targhe.');
      const cur = await api.getDb();
      await api.putDb(obj, cur?.sha || null);
    });
    admin.index = null;
    admin.selected.clear();
    toast('Archivio ripristinato');
    showAdmin();
  } catch (e) { handleActionError(e); }
}

function codesStatus() {
  const acc = admin.index?.access;
  if (!acc) return 'Codici disattivati: chi scansiona un QR vede subito il PIN.';
  const n = acc.codes?.length || 0;
  if (!n) return 'Nessun codice abilitato: nessuno può leggere i PIN finché non ne aggiungi uno.';
  return `${n === 1 ? '1 codice abilitato' : `${n} codici abilitati`}: chi scansiona deve inserirne uno a ogni lettura.`;
}

function renderCodes() {
  const dlg = $('#dlg-codes');
  const codes = [...(admin.index?.access?.codes || [])].sort((a, b) => a.code.localeCompare(b.code));
  $('[data-status]', dlg).textContent = codesStatus();
  $('[data-act="disable"]', dlg).hidden = !admin.index?.access;
  $('[data-list]', dlg).innerHTML = codes.map((c) => `<li data-id="${esc(c.id)}">
      <code class="code">${esc(c.code)}</code>
      <span class="code-note">${esc(c.note || '')}</span>
      <span class="code-actions">
        <button type="button" class="btn small ghost" data-act="copy">Copia</button>
        <button type="button" class="btn small ghost danger" data-act="revoke">Revoca</button>
      </span>
    </li>`).join('');
}

function parseCodes(text) {
  const rows = [];
  const errors = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const l = line.trim();
    if (!l) return;
    const [rawCode, ...rest] = l.split(/[;\t,]/);
    const code = normCode(rawCode);
    if (!CODE_RE.test(code)) { errors.push(`Riga ${i + 1}: «${l.slice(0, 40)}»`); return; }
    rows.push({ code, note: rest.join(' ').trim() });
  });
  return { rows, errors };
}

async function codesBusy(dlg, label, fn) {
  const body = $('.dlg-body', dlg);
  const status = $('[data-status]', dlg);
  body.inert = true;
  status.textContent = label;
  try { return await fn(); } finally { body.inert = false; renderCodes(); }
}

function openCodes() {
  const dlg = $('#dlg-codes');
  const form = $('form', dlg);
  form.reset();
  setFormError(form, '');
  renderCodes();

  $('[data-gen]', dlg).onclick = () => {
    const ta = form.codes;
    ta.value = (ta.value.trim() ? `${ta.value.trim()}\n` : '') + randomCode();
    ta.focus();
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    setFormError(form, '');
    const { rows, errors } = parseCodes(form.codes.value);
    if (errors.length) return setFormError(form, `Codici non validi (servono da 6 a 32 lettere o cifre):\n${errors.slice(0, 5).join('\n')}`);
    if (!rows.length) return setFormError(form, 'Scrivi almeno un codice.');
    const list = rows.map((r) => r.code);
    const dup = list.find((c, i) => list.indexOf(c) !== i);
    if (dup) return setFormError(form, `Il codice ${dup} compare più volte.`);
    try {
      const added = await codesBusy(dlg, 'Salvataggio…', () => mutate('Salvataggio…', async ({ index }) => {
        index.access ??= newAccess();
        let n = 0;
        for (const r of rows) {
          if (index.access.codes.some((c) => c.code === r.code)) continue;
          await addCodeTo(index.access, r.code, r.note);
          n++;
        }
        return n;
      }));
      form.reset();
      toast(added === rows.length ? `Codici abilitati: ${added}` : `Abilitati ${added}, già presenti ${rows.length - added}`);
    } catch (err) {
      if (!(err instanceof Cancelled)) setFormError(form, err.message || String(err));
    }
  };

  $('[data-act="disable"]', dlg).onclick = async () => {
    const ok = await confirmBox({
      title: 'Disattivare i codici di accesso?',
      message: 'Chiunque scansioni un QR vedrà subito codice carta e PIN, senza inserire nessun codice. Le letture continuano a essere registrate.',
      ok: 'Disattiva', danger: true,
    });
    if (!ok) return;
    try {
      await codesBusy(dlg, 'Salvataggio…', () => mutate('Salvataggio…', ({ index }) => { index.access = null; }));
      toast('Codici di accesso disattivati');
    } catch (err) {
      if (!(err instanceof Cancelled)) toast(err.message || String(err), 'error');
    }
  };

  $('[data-list]', dlg).onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    const row = e.target.closest('[data-id]');
    if (!btn || !row) return;
    const c = admin.index?.access?.codes.find((x) => x.id === row.dataset.id);
    if (!c) return;
    if (btn.dataset.act === 'copy') {
      if (await copyText(c.code)) toast('Codice copiato');
      return;
    }
    const ok = await confirmBox({
      title: `Revocare il codice ${c.code}?`,
      message: admin.index.access.codes.length === 1
        ? "È l'ultimo codice abilitato: dopo la revoca nessuno potrà leggere i PIN finché non ne aggiungi uno nuovo. I QR stampati restano validi."
        : 'Chi lo usa non potrà più vedere i PIN. Gli altri codici continuano a funzionare e i QR stampati restano validi.',
      ok: 'Revoca', danger: true,
    });
    if (!ok) return;
    try {
      await codesBusy(dlg, 'Salvataggio…', () => mutate('Salvataggio…', ({ index }) => {
        if (!index.access) return;
        index.access.codes = index.access.codes.filter((x) => x.code !== c.code);
        index.access.master = bytesToB64(rand(32)); // nuova chiave principale
      }));
      toast(`Codice ${c.code} revocato`);
    } catch (err) {
      if (!(err instanceof Cancelled)) toast(err.message || String(err), 'error');
    }
  };

  if (!dlg.open) dlg.showModal();
}

/* ============================== storico accessi ============================== */

const logState = { entries: [], total: 0, retention: 0, codes: new Map(), plates: new Map() };
const LOG_RESULTS = {
  ok: ['PIN mostrato', 'ok'],
  codice_errato: ['Codice errato', 'ko'],
  non_trovato: ['QR non valido', 'warn'],
};

async function showLog() {
  adminPanel('log');
  $('#log-list').innerHTML = '';
  $('#log-head').hidden = true;
  const empty = $('#log-empty');
  empty.textContent = 'Caricamento…';
  empty.hidden = false;
  try {
    const data = await api.req('log?limit=20000');
    logState.entries = data.entries || [];
    logState.total = data.total || 0;
    logState.retention = data.retentionDays || 0;
    // impronte dei codici e identificativi dei QR, per mostrare nomi leggibili
    logState.codes = new Map();
    for (const c of admin.index?.access?.codes || []) logState.codes.set(b64url(await hkdf(b64ToBytes(c.key), 'tag', 72)), c);
    logState.plates = new Map();
    for (const it of admin.index?.items || []) logState.plates.set(await lookupId(b64urlToBytes(it.s)), it.plate);
    renderLog();
  } catch (e) {
    if (e?.status === 401) { fillSetup(e.message); return; }
    empty.textContent = e.message || String(e);
  }
}

function logRow(e) {
  const [label, kind] = LOG_RESULTS[e.r] || [e.r, 'warn'];
  const when = new Date(e.t).toLocaleString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  // riga riassuntiva del server quando lo storico è troppo grande per registrare ogni tentativo fallito
  if (e.r === 'non_registrati') {
    return { e, label: `${e.n || 0} non registrati`, kind, plate: '', code: '', note: '', phone: 'Tentativi falliti solo contati: storico pieno', deviceId: '', when, net: '' };
  }
  const c = e.tag ? logState.codes.get(e.tag) : null;
  const d = e.dev || {};
  return {
    e,
    label,
    kind,
    plate: e.plate || logState.plates.get(e.id) || '',
    code: e.r !== 'ok' ? '' : c ? c.code : e.tag ? 'codice revocato' : 'senza codice',
    note: c?.note || '',
    phone: [d.model, d.os, d.browser].filter(Boolean).join(' · ') || 'sconosciuto',
    deviceId: d.id || '',
    when,
    net: [e.ip, e.cc].filter(Boolean).join(' · '),
  };
}

function filteredLog() {
  const q = $('#log-search').value.trim().toLowerCase();
  const f = $('#log-filter').value;
  return logState.entries.map(logRow).filter((r) =>
    (!f || (f === 'ok' ? r.e.r === 'ok' : r.e.r !== 'ok'))
    && (!q || [r.when, r.plate, r.label, r.code, r.note, r.phone, r.deviceId, r.net].join(' ').toLowerCase().includes(q)));
}

function renderLog() {
  const rows = filteredLog();
  const shown = rows.slice(0, 1000);
  $('#log-count').textContent = logState.total;
  $('#log-list').innerHTML = shown.map((r) => `<li class="log-row ${r.kind}">
      <span class="l-when">${esc(r.when)}</span>
      <span class="l-plate">${r.plate ? `<span class="mini-plate">${esc(r.plate)}</span>` : '<span class="muted nil">—</span>'}</span>
      <span class="l-res"><span class="pill ${r.kind}">${esc(r.label)}</span></span>
      <span class="l-code">${r.code ? `<b>${esc(r.code)}</b>${r.note ? ` <span class="muted">${esc(r.note)}</span>` : ''}` : '<span class="muted nil">—</span>'}</span>
      <span class="l-phone">${esc(r.phone)}<small class="muted">${esc([r.deviceId && `#${r.deviceId.slice(0, 6)}`, r.net].filter(Boolean).join(' · '))}</small></span>
    </li>`).join('');
  $('#log-head').hidden = !rows.length;
  const empty = $('#log-empty');
  if (!logState.entries.length) empty.textContent = `Nessun accesso registrato. Le letture restano in archivio per ${logState.retention} giorni.`;
  else if (!rows.length) empty.textContent = 'Nessun accesso corrisponde alla ricerca.';
  else empty.textContent = rows.length > shown.length ? `Mostrati i ${shown.length} più recenti su ${rows.length}: usa la ricerca o esporta il CSV.` : '';
  empty.hidden = !empty.textContent;
}

function exportLog() {
  const head = ['Data e ora', 'Esito', 'Targa', 'Codice', 'Nota codice', 'Telefono', 'ID telefono', 'IP', 'Paese'].join(';');
  const lines = filteredLog().map((r) => [r.when, r.label, r.plate, r.code, r.note, r.phone, r.deviceId, r.e.ip || '', r.e.cc || ''].map(csvCell).join(';'));
  const bom = String.fromCharCode(0xfeff);
  download(new Blob([bom + [head, ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' }), `accessi-${new Date().toISOString().slice(0, 10)}.csv`);
}

/* ============================== avvio ============================== */

function wire() {
  for (const el of $$('[data-version]')) el.textContent = `Versione ${APP_VERSION}`;
  for (const el of $$('[data-news]')) el.onclick = () => openNews();
  window.addEventListener('hashchange', route);
  document.addEventListener('click', (e) => {
    const closer = e.target.closest('[data-close]');
    if (closer) closer.closest('dialog')?.close();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopScan();
    else if (location.hash === '#scan' && !scan.stream) showScan();
  });

  for (const input of $$('[data-photo]')) {
    input.addEventListener('change', () => { const f = input.files?.[0]; input.value = ''; onPhoto(f); });
  }

  $('#btn-copy-pin').onclick = async () => { if (await copyText($('#res-pin').textContent)) toast('PIN copiato'); };
  $('#btn-copy-card').onclick = async () => { if (await copyText($('#res-card').dataset.raw || $('#res-card').textContent)) toast('Codice carta copiato'); };
  $('#btn-result-retry').onclick = () => route();
  for (const k of LS_OLD_KEYS) store.set(k, null);

  let installEvent = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; $('#btn-install').hidden = false; });
  $('#btn-install').onclick = async () => { if (!installEvent) return; installEvent.prompt(); await installEvent.userChoice.catch(() => {}); installEvent = null; $('#btn-install').hidden = true; };

  // collegamento al server con la chiave di gestione
  $('#form-setup').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const token = form.token.value.trim();
    setFormError(form, '');
    setFormBusy(form, true);
    try {
      await api.getDb(token); // risponde 200 o 404 solo se la chiave è giusta
      store.set(LS_SRV, { token });
      admin.index = null;
      toast('Gestione collegata');
      showAdmin();
    } catch (err) {
      setFormError(form, err.message);
    } finally {
      setFormBusy(form, false);
    }
  });

  // archivio esistente, ad esempio db.json di un'altra installazione o della vecchia versione su GitHub
  $('#import-db').addEventListener('change', async (e) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const form = $('#form-create');
    setFormError(form, '');
    try {
      const obj = JSON.parse(await file.text());
      if (obj?.format !== APP || !obj.admin || !obj.entries) throw new Error('Il file scelto non è un archivio di QR Targhe (db.json).');
      const n = Object.keys(obj.entries).length;
      const ok = await confirmBox({
        title: 'Caricare questo archivio?',
        message: `Contiene ${n} targhe. Dopo il caricamento ti verrà chiesta la sua password amministratore. Password, codici di accesso e QR già stampati restano validi.`,
        ok: 'Carica',
      });
      if (!ok) return;
      await withBusy('Caricamento archivio…', () => api.putDb(obj, null));
      admin.index = null;
      session.admin = null;
      toast('Archivio caricato');
      showAdmin();
    } catch (err) {
      setFormError(form, err instanceof SyntaxError ? 'Il file non è un JSON valido.' : (err.message || String(err)));
    }
  });

  // creazione archivio
  const createForm = $('#form-create');
  createForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const pw = form.pw1.value;
    setFormError(form, '');
    if (pw.length < 8) return setFormError(form, 'La password amministratore deve avere almeno 8 caratteri.');
    if (pw !== form.pw2.value) return setFormError(form, 'Le due password non coincidono.');
    setFormBusy(form, true);
    try {
      await withBusy('Creazione archivio…', async () => {
        if (await api.getDb()) throw new Error('Sul server esiste già un archivio: ricarica la pagina.');
        const adminKey = await newPasswordKey(pw);
        const index = { v: 2, access: null, items: [] };
        await api.putDb(await buildFile({ index, admin: adminKey }), null);
        session.admin = adminKey;
        store.set(LS_ADMIN, { salt: adminKey.salt, key: bytesToB64(adminKey.key) });
        admin.index = index;
      });
      form.reset();
      toast('Archivio creato');
      adminPanel('main');
      renderList();
    } catch (err) {
      setFormError(form, err.message);
    } finally {
      setFormBusy(form, false);
    }
  });

  $('#btn-admin-retry').onclick = () => showAdmin();
  $('#btn-setup-cancel').onclick = () => showAdmin();
  // un clic sulla voce di menu già attiva ricarica la vista
  for (const a of $$('.topbar a')) {
    a.addEventListener('click', () => { if ((a.getAttribute('href') || '#') === (location.hash || '#')) route(); });
  }
  $('#btn-admin-reconnect').onclick = () => fillSetup();

  // elenco
  $('#btn-add').onclick = () => actAdd();
  $('#btn-import').onclick = () => actImport();
  $('#btn-settings').onclick = () => openSettings();
  $('#btn-log').onclick = () => showLog();
  $('#btn-log-back').onclick = () => { adminPanel('main'); renderList(); };
  $('#btn-log-refresh').onclick = () => showLog();
  $('#btn-log-export').onclick = () => exportLog();
  $('#log-search').addEventListener('input', () => renderLog());
  $('#log-filter').addEventListener('change', () => renderLog());
  $('#search').addEventListener('input', () => renderList());
  $('#chk-all').addEventListener('change', (e) => {
    for (const it of visibleItems()) e.target.checked ? admin.selected.add(it.id) : admin.selected.delete(it.id);
    renderList();
  });
  $('#btn-print').onclick = () => {
    const items = admin.selected.size ? sortedItems().filter((it) => admin.selected.has(it.id)) : sortedItems();
    printFlow(items);
  };
  $('#plates').addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    const row = e.target.closest('[data-id]');
    if (!el || !row) return;
    const id = row.dataset.id;
    switch (el.dataset.act) {
      case 'select':
        el.checked ? admin.selected.add(id) : admin.selected.delete(id);
        row.classList.toggle('selected', el.checked);
        updateSelectionUi();
        break;
      case 'pin': {
        const it = findItem(id);
        if (admin.revealed.has(id)) admin.revealed.delete(id); else admin.revealed.add(id);
        el.textContent = admin.revealed.has(id) ? it.pin : '••••';
        break;
      }
      case 'qr': showQr(id); break;
      case 'edit': actEdit(id); break;
      case 'del': actDelete(id); break;
    }
  });
}

wire();
route();

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
