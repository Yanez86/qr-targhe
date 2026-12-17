# Regole del progetto

## Versione e changelog (a ogni modifica pubblicata)
- Aumenta la versione `MAGGIORE.MINORE.CORREZIONE`: CORREZIONE per un errore corretto, MINORE per una funzione nuova, MAGGIORE se cambia il formato dei dati o il modo di installare l'app in modo incompatibile.
- Scrivila in tre posti: `index.html` (`app.js?v=` e `style.css?v=`), `sw.js` (`ASSET_V`) e `docker-compose.yml` (`image: qr-targhe:X.Y.Z`). App e server la leggono da `app.js?v=`.
- Aggiungi in cima a `CHANGELOG.md` la sezione `## X.Y.Z — AAAA-MM-GG`.
- Il changelog deve essere **molto sintetico**: al massimo 3 voci, una riga ciascuna, parole per chi usa l'app, niente dettagli tecnici.

## Branch
- Dalla 2.0.0 l'app gira su NAS (Docker + tunnel Cloudflare) ed è sul branch di lavoro.
- `main` resta la versione 1.x su GitHub Pages, ancora in uso, finché l'utente non chiede il passaggio: non portare la 2.x su `main` senza la sua conferma.
