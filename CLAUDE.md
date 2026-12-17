# Regole del progetto

## Versione e changelog (a ogni modifica pubblicata)
- Aumenta la versione `MAGGIORE.MINORE.CORREZIONE`: CORREZIONE per un errore corretto, MINORE per una funzione nuova, MAGGIORE se cambia il formato dei dati in modo incompatibile.
- Scrivila in due posti: `index.html` (`app.js?v=` e `style.css?v=`) e `sw.js` (`ASSET_V`). L'app la legge da `app.js?v=`.
- Aggiungi in cima a `CHANGELOG.md` la sezione `## X.Y.Z — AAAA-MM-GG`.
- Il changelog deve essere **molto sintetico**: al massimo 3 voci, una riga ciascuna, parole per chi usa l'app, niente dettagli tecnici.
