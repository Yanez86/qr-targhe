# Regole del progetto

## Struttura
- L'app gira solo su NAS (Docker + tunnel Cloudflare) e sta nella radice del repository: server in `server/`, app web nei file della radice, installazione con `install.sh`, aggiornamento senza domande con `aggiorna.sh` (chiama `install.sh --aggiorna`).
- La vecchia versione 1.x su GitHub Pages non c'è più e il suo archivio è stato tolto anche dalla cronologia: non mettere mai archivi o dati (`db.json`, `dati/`, `.env`) nel repository.
- `install.sh` già installati sui NAS scaricano `main`: tieni `docker-compose.yml` e `server/server.mjs` nella radice, altrimenti gli aggiornamenti si rompono.

## Versione e changelog (a ogni modifica pubblicata)
- Aumenta la versione `MAGGIORE.MINORE.CORREZIONE`: CORREZIONE per un errore corretto, MINORE per una funzione nuova, MAGGIORE se cambia il formato dei dati o il modo di installare l'app in modo incompatibile.
- Scrivila in tre posti: `index.html` (`app.js?v=` e `style.css?v=`), `sw.js` (`ASSET_V`) e `docker-compose.yml` (`image: qr-targhe:X.Y.Z`). App e server la leggono da `app.js?v=`.
- Aggiungi in cima a `CHANGELOG.md` la sezione `## X.Y.Z — AAAA-MM-GG`.
- Il changelog deve essere **molto sintetico**: al massimo 3 voci, una riga ciascuna, parole per chi usa l'app, niente dettagli tecnici.
