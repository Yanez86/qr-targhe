# Regole del progetto

## Struttura
- L'app gira su NAS (Docker + tunnel Cloudflare) oppure su Cloudflare Workers. App web nei file della radice; server per NAS in `server/`, con installazione `install.sh` e aggiornamento senza domande `aggiorna.sh` (chiama `install.sh --aggiorna`); server per Cloudflare in `cloudflare/`, pubblicato dal workflow «Pubblica su Cloudflare» (`.github/workflows/cloudflare.yml`, avvio manuale).
- L'API è in `server/nucleo.mjs`, comune ai due server: `server/server.mjs` (NAS) e `cloudflare/worker.mjs` (Cloudflare) aggiungono solo come ricevono le richieste e dove salvano archivio, versioni e storico. `nucleo.mjs` usa solo API standard (niente moduli di Node.js), perché gira anche su Cloudflare. Ogni modifica va provata in entrambi (`node server/server.mjs` e `npm run dev` in `cloudflare/`).
- Su Cloudflare `cloudflare/prepara.mjs` copia in `cloudflare/public/` solo i file dell'app (come il Dockerfile): un file nuovo dell'app va aggiunto lì, nel Dockerfile e in `STATIC_FILES`/`STATIC_DIRS` di `server/server.mjs` (e in `SHELL` di `sw.js` se deve funzionare offline). Wrangler è fissato in `cloudflare/package.json` e `package-lock.json`.
- La vecchia versione 1.x su GitHub Pages non c'è più e il suo archivio è stato tolto anche dalla cronologia: non mettere mai archivi o dati (`db.json`, `dati/`, `.env`) nel repository.
- `install.sh` già installati sui NAS scaricano `main`: tieni `docker-compose.yml` e `server/server.mjs` nella radice, altrimenti gli aggiornamenti si rompono; `server/nucleo.mjs` sta accanto a `server.mjs` (il Dockerfile li copia insieme).

## Versione e changelog (a ogni modifica pubblicata)
- Aumenta la versione `MAGGIORE.MINORE.CORREZIONE`: CORREZIONE per un errore corretto, MINORE per una funzione nuova, MAGGIORE se cambia il formato dei dati o il modo di installare l'app in modo incompatibile.
- Scrivila in tre posti: `index.html` (`app.js?v=` e `style.css?v=`), `sw.js` (`ASSET_V`) e `docker-compose.yml` (`image: qr-targhe:X.Y.Z`). App e server (anche quello per Cloudflare, tramite `prepara.mjs`) la leggono da `app.js?v=`.
- Aggiungi in cima a `CHANGELOG.md` la sezione `## X.Y.Z — AAAA-MM-GG`.
- Il changelog deve essere **molto sintetico**: al massimo 3 voci, una riga ciascuna, parole per chi usa l'app, niente dettagli tecnici.
