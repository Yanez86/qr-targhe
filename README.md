# QR Targhe

App web installabile sul telefono (PWA) per gestire **targa, codice carta e PIN**:

1. in **Gestione** inserisci le targhe con codice carta e PIN;
2. per ogni targa l'app crea un **QR code univoco** da stampare;
3. chi **fotografa il QR** vede codice carta e PIN, dopo aver inserito un **codice di accesso**;
4. ogni lettura viene registrata nello **storico degli accessi**: data e ora, targa, codice usato, telefono.

Gira su un **NAS con Docker Compose** ed è raggiungibile da fuori con un **tunnel Cloudflare**, senza aprire porte sul router.

Versione attuale e novità: [nas/CHANGELOG.md](nas/CHANGELOG.md).

> **Com'è organizzato il repository.** La versione per NAS è nella cartella [`nas/`](nas/). La radice contiene ancora la versione 1.x pubblicata su GitHub Pages, che resta attiva finché non passi al NAS: a quel punto verrà sostituita da una pagina che rimanda al nuovo indirizzo, così le etichette già stampate continuano a funzionare.

---

## Come funziona

- **Sul NAS** un piccolo server (Node.js, senza librerie esterne) pubblica l'app, conserva l'archivio e lo storico degli accessi nella cartella `dati`.
- **L'archivio è cifrato**: l'elenco completo si apre solo con la password amministratore, che il server non conosce.
- **Lettura di un QR**: il telefono manda al server il codice contenuto nel QR e il codice di accesso. Il server controlla il codice, **registra l'accesso** e solo dopo restituisce targa, codice carta e PIN. Se la registrazione non riesce, il PIN non viene mostrato.
- **Cloudflare** porta il traffico https fino al NAS: l'indirizzo pubblico (es. `https://qr.tuodominio.it/`) è quello stampato nei QR.

---

## Installazione sul NAS

### Cosa serve
- Un NAS con **Docker e Docker Compose**: Synology (Container Manager), QNAP (Container Station), Unraid, un piccolo server Linux…
- Un **dominio il cui DNS è gestito da Cloudflare** (va bene il piano gratuito) per l'indirizzo pubblico, ad esempio `qr.tuodominio.it`. Il dominio può restare registrato altrove (es. Spaceship): basta impostare presso il registrar i due nameserver indicati da Cloudflare. Con il piano gratuito non si può affidare a Cloudflare un solo sottodominio. Se il dominio serve già per email o sito, valuta un secondo dominio dedicato all'app.
- **Solo per provare** non serve nessun dominio: vedi [Prova senza dominio](#prova-senza-dominio).

### 1. Crea il tunnel Cloudflare
1. In Cloudflare apri **Zero Trust → Networks → Tunnels** e crea un tunnel di tipo **Cloudflared**.
2. Dagli un nome (es. `qr-targhe`). Cloudflare mostra un comando di installazione: copia **solo il token**, la lunga sequenza dopo `--token`. Il programma non va installato: ci pensa Docker.
3. Nella scheda **Public Hostname** aggiungi:
   - *Subdomain*: `qr`, *Domain*: il tuo dominio;
   - *Service*: tipo **HTTP**, URL **`app:8765`** (8765 è la porta interna dell'app, voce `APP_PORT` del file `.env`).

Le voci del pannello di Cloudflare possono cambiare leggermente nel tempo.

### Prova senza dominio
Lo script può usare un **tunnel temporaneo di Cloudflare**: non servono dominio né account, e l'app riceve un indirizzo https casuale del tipo `https://parole-a-caso.trycloudflare.com`. Alla domanda iniziale rispondi **p** (oppure usa `sudo bash install.sh --prova`) e salta il punto 1.

L'indirizzo **cambia a ogni riavvio** del tunnel o del NAS: va bene per provare l'app, ma **non stampare etichette** in questa modalità. Lo script mostra l'indirizzo alla fine; per rivederlo, dalla cartella di installazione:

```bash
sudo docker compose logs tunnel | grep trycloudflare
```

Quando avrai il dominio su Cloudflare (punto 1), passa alla configurazione definitiva: chiave di gestione e dati restano gli stessi.

```bash
sudo bash install.sh --url qr.tuodominio.it --tunnel-token "comando copiato da Cloudflare"
```

### 2. Installazione automatica (consigliata)
Collegati al NAS via SSH e lancia lo script, che chiede indirizzo pubblico e token del tunnel e fa tutto il resto: genera la chiave di gestione, prepara la cartella dei dati, può importare l'archivio dalla versione GitHub, costruisce e avvia i container e verifica che funzionino.

```bash
curl -fsSL https://raw.githubusercontent.com/Yanez86/qr-targhe/main/nas/install.sh -o install.sh
```

```bash
sudo bash install.sh
```

Alla fine mostra l'indirizzo della Gestione e la **chiave di gestione**: salvala in un posto sicuro. Per **aggiornare** l'app in futuro rilancia lo script dalla cartella di installazione (`sudo bash install.sh`): configurazione e dati non vengono toccati. Le opzioni per usarlo senza domande sono elencate con `bash install.sh --help`.

Se preferisci fare a mano, segui i punti seguenti.

### 2a. Copia i file sul NAS
Scarica il progetto ([ZIP](https://github.com/Yanez86/qr-targhe/archive/refs/heads/main.zip)) e copia **il contenuto della cartella `nas`** in una cartella del NAS, ad esempio `/volume1/docker/qr-targhe`. I comandi seguenti vanno dati da quella cartella.

### 2b. Configura
Nella cartella del progetto:

```bash
cp .env.example .env
```

Apri `.env` e compila:

| Voce | Cosa scrivere |
|---|---|
| `ADMIN_TOKEN` | la **chiave di gestione**, almeno 20 caratteri casuali (es. il risultato di `openssl rand -base64 32`) |
| `PUBLIC_URL` | l'indirizzo pubblico, con `https://` e `/` finale: è quello che finisce nei QR, **sceglilo una volta e non cambiarlo** |
| `CLOUDFLARE_TUNNEL_TOKEN` | il token del tunnel copiato al punto 1 |
| `APP_PORT` | porta interna dell'app, predefinita `8765`: nel tunnel il servizio è `http://app:APP_PORT` |
| `LOG_RETENTION_DAYS` | per quanti giorni conservare lo storico degli accessi (predefinito 365) |
| `PUID`, `PGID` | utente e gruppo proprietari della cartella `dati` (il comando `id` sul NAS li mostra) |

Crea la cartella dei dati e assegnala a quell'utente (al posto di `1000:1000` metti i tuoi `PUID:PGID`):

```bash
mkdir dati
```

```bash
sudo chown 1000:1000 dati
```

### 2c. Avvia

```bash
docker compose up -d --build
```

Controlla che i due servizi siano attivi (`app` deve risultare *healthy*):

```bash
docker compose ps
```

Se qualcosa non va, i messaggi del server spiegano il motivo:

```bash
docker compose logs app
```

Se Docker Hub rifiuta lo scaricamento dell'immagine di base per «troppe richieste», usa la stessa immagine ufficiale da un altro indirizzo, poi riavvia:

```bash
docker compose build --build-arg NODE_IMAGE=public.ecr.aws/docker/library/node:22-alpine
```

### 3. Primo accesso
Apri **`https://qr.tuodominio.it/#admin`** e inserisci la chiave di gestione. Usa sempre l'indirizzo https, anche in ufficio: senza https la gestione non funziona. Poi:
- **crea un archivio nuovo**, scegliendo la password amministratore, oppure
- **carica un archivio esistente** (vedi sotto).

La voce **Gestione** compare nel menu solo sui dispositivi collegati con la chiave: chi scansiona i QR vede solo la lettura del PIN.

---

## Passare dalla versione su GitHub

L'archivio della versione 1.x funziona così com'è: stesse password, stessi codici di accesso, **stessi QR**.

1. Scarica il file attuale: <https://raw.githubusercontent.com/Yanez86/qr-targhe/main/data/db.json> (salva la pagina come `db.json`).
2. Nella Gestione del NAS scegli **Carica un archivio esistente**, seleziona il file e inserisci la password amministratore di sempre.
3. **Etichette già stampate**: contengono l'indirizzo `yanez86.github.io/qr-targhe/`. Quando il NAS è pronto, sul sito GitHub va messa una pagina che rimanda al nuovo indirizzo mantenendo il codice del QR: così le etichette continuano a funzionare. In alternativa ristampale dalla Gestione del NAS.
4. Fino ad allora la versione su GitHub resta attiva: evita di modificare l'archivio in entrambi i posti.

---

## Uso quotidiano

### Targhe
- **+ Aggiungi**: targa, codice carta (facoltativo), PIN (o «Genera»), nota facoltativa.
- **Importa**: righe `TARGA;CODICE CARTA;PIN;NOTA`, oppure solo `TARGA;PIN`; con una riga di intestazione (*Targa, Codice carta, PIN, Nota*) le colonne possono essere in qualsiasi ordine.
- **Modifica** cambia codice carta o PIN: il QR già stampato resta valido. **Rigenera QR** invalida l'etichetta vecchia (es. persa). **Elimina** rimuove la targa.

### Stampare i QR
Dal pulsante **QR** di una targa (stampa, PNG, condivisione) oppure con **Stampa QR** per le targhe selezionate o tutte: foglio A4 di etichette in 4 dimensioni, con la targa sotto il QR.

### Leggere un PIN
- Con la **fotocamera del telefono** inquadra il QR e apri il link, oppure usa **Scansiona** / **Fotografa il QR** dall'app.
- Se sono attivi i codici di accesso, il codice viene chiesto **a ogni lettura**.
- **Serve la connessione**: ogni lettura passa dal server per essere registrata.
- Dopo 10 tentativi falliti in 15 minuti (codici errati o QR inesistenti) le letture da quella rete vengono sospese per qualche minuto.

### Codici di accesso
Impostazioni → **Codici di accesso → Gestisci codici**: uno per riga, con una nota dopo «;» (es. `MARIO2024;Mario Rossi`) per sapere a chi l'hai dato. Ogni codice apre tutti i QR. **Revoca** lo disattiva subito.

### Storico accessi
Gestione → **Accessi**. Per ogni lettura:
- **data e ora** (del server);
- **targa**;
- **esito**: PIN mostrato, codice errato o QR non valido;
- **codice usato**, con la sua nota;
- **telefono**: modello (quando il browser lo rende disponibile, come Chrome su Android), sistema, browser e un identificativo casuale del dispositivo. Numero di telefono e IMEI non sono accessibili a una pagina web;
- **rete**: indirizzo IP e paese, forniti da Cloudflare.

Si può cercare, filtrare per esito ed **esportare in CSV**. Le letture vengono conservate per `LOG_RETENTION_DAYS` giorni.

**Privacy:** lo storico registra chi legge i PIN e quando. Va comunicato a chi usa l'app, con l'informativa privacy (in Italia vale anche l'art. 4 dello Statuto dei lavoratori).

### Impostazioni
Indirizzo usato nei QR, cambio della chiave di gestione e della password amministratore, codici di accesso, **backup CSV** in chiaro, versione con le **Novità**, **Esci** (cancella chiave e password da quel dispositivo).

---

## Sicurezza

| Chi ha… | …può |
|---|---|
| solo l'indirizzo dell'app | usare lo scanner: senza un QR valido non ottiene nulla |
| un'etichetta QR | con un codice di accesso valido, vedere codice carta e PIN **di quella targa**; ogni lettura è registrata |
| la chiave di gestione | scaricare l'archivio cifrato, sostituirlo e leggere lo storico, ma **non** leggere le targhe senza la password amministratore |
| chiave di gestione **e** password amministratore | gestire tutto |

- **Archivio** (`dati/db.json`): cifrato con AES-256-GCM. Ogni voce si apre con il segreto del suo QR, più la chiave dei codici di accesso se attivi; l'elenco completo si apre con la password amministratore (PBKDF2-SHA256, 600.000 iterazioni).
- **Il server** decifra una sola voce, in memoria, al momento della lettura; non salva mai PIN o codici in chiaro. Nello storico il codice usato è un'impronta che solo la Gestione ricollega al codice.
- **Il file non è più pubblico** come su GitHub: password e codici si possono provare solo dal sito, e i tentativi sono limitati. Anche la chiave di gestione si blocca dopo 10 errori in 15 minuti.
- **Rete**: nessuna porta aperta sul NAS; il traffico arriva cifrato attraverso Cloudflare. Per proteggere ancora di più la gestione si può aggiungere **Cloudflare Access** (accesso con email) sui percorsi `/api/db` e `/api/log`, lasciando liberi gli altri.
- **Chiave di gestione** (`.env`) e **password amministratore**: conservale in un posto sicuro. Senza password amministratore l'archivio non si recupera.

---

## Dati e backup

Tutto è nella cartella `dati` del NAS:

| File | Contenuto |
|---|---|
| `db.json` | archivio cifrato |
| `versioni/` | le ultime 200 versioni dell'archivio, una per salvataggio, per tornare indietro in caso di errore |
| `accessi.jsonl` | storico degli accessi, una riga per lettura |

Includi la cartella `dati` nei backup del NAS (es. Hyper Backup). Per ripristinare una versione precedente, a server fermo copia il file scelto da `versioni/` al posto di `db.json`.

## Aggiornare l'app

Sostituisci i file del progetto con quelli nuovi, lasciando `.env` e `dati`, poi:

```bash
docker compose up -d --build
```

## Licenza

QR Targhe è software libero, distribuito con licenza **GNU General Public License versione 3 o successive** (GPL-3.0-or-later): puoi usarlo, studiarlo, modificarlo e ridistribuirlo, a condizione che anche le versioni modificate che distribuisci restino sotto la stessa licenza e con il codice sorgente disponibile. Il testo completo è nel file [LICENSE](LICENSE).

Copyright (C) 2026 Yanez86.

I componenti di terze parti mantengono le loro licenze, compatibili con la GPL v3: [qrcode-generator](nas/lib/README.md) (MIT), [jsQR](nas/lib/README.md) (Apache-2.0) e il carattere [Inter](nas/fonts/Inter.LICENSE) (SIL Open Font License 1.1).

## Struttura del progetto

```
nas/                       versione per NAS (2.x)
  install.sh               installazione e aggiornamento automatici
  server/server.mjs        server: file dell'app, archivio, lettura dei PIN, storico
  Dockerfile               immagine Docker (Node.js 22 Alpine)
  docker-compose.yml       app + tunnel Cloudflare
  .env.example             modello della configurazione
  index.html, app.js       app web (lettura, scanner, gestione, storico)
  style.css, sw.js         grafica (anche per la stampa delle etichette), service worker
  manifest.webmanifest     dati per l'installazione come app
  icons/, lib/, fonts/     icone, librerie QR (vedi lib/README.md), carattere Inter (licenza OFL)
  CHANGELOG.md             novità
index.html, app.js, …      versione 1.x su GitHub Pages, attiva fino al passaggio al NAS
data/db.json               archivio della versione 1.x
```

Prova senza Docker, sul proprio computer (serve Node.js 22), dalla cartella `nas`:

```bash
ADMIN_TOKEN=una-chiave-di-prova-lunga-almeno-20 DATA_DIR=./dati node server/server.mjs
```

Poi apri <http://localhost:8765/>: su `localhost` fotocamera e cifratura funzionano anche senza https.
