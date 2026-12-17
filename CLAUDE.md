# Regole del progetto

## Struttura
- `nas/`: versione 2.x per NAS (Docker + tunnel Cloudflare). È la versione su cui si lavora.
- Radice del repository: versione 1.x servita da GitHub Pages, ancora in uso finché l'utente non passa al NAS. Non modificarla, salvo per sostituirla, quando l'utente lo chiede, con una pagina che rimanda all'indirizzo del NAS mantenendo la parte `#k=…` dell'indirizzo (le etichette già stampate puntano lì).
- `data/db.json` è l'archivio della 1.x, scritto dall'app su GitHub: non toccarlo.

## Versione e changelog (a ogni modifica pubblicata)
- Aumenta la versione `MAGGIORE.MINORE.CORREZIONE`: CORREZIONE per un errore corretto, MINORE per una funzione nuova, MAGGIORE se cambia il formato dei dati o il modo di installare l'app in modo incompatibile.
- Scrivila in tre posti: `nas/index.html` (`app.js?v=` e `style.css?v=`), `nas/sw.js` (`ASSET_V`) e `nas/docker-compose.yml` (`image: qr-targhe:X.Y.Z`). App e server la leggono da `app.js?v=`.
- Aggiungi in cima a `nas/CHANGELOG.md` la sezione `## X.Y.Z — AAAA-MM-GG`.
- Il changelog deve essere **molto sintetico**: al massimo 3 voci, una riga ciascuna, parole per chi usa l'app, niente dettagli tecnici.
