# QR Targhe

App web installabile sul telefono (PWA) per gestire **targa, codice carta e PIN**:

1. in **Gestione** inserisci le targhe con codice carta e PIN;
2. per ogni targa l'app crea un **QR code univoco** da stampare;
3. chi **fotografa il QR** vede codice carta e PIN, dopo aver inserito un **codice di accesso**;
4. ogni lettura viene registrata nello **storico degli accessi**: data e ora, targa, codice usato, telefono.

Gira su un **NAS con Docker Compose**, raggiungibile da fuori con un **tunnel Cloudflare** senza aprire porte sul router, oppure **gratis su Cloudflare Workers**, senza NAS (vedi [Pubblicare su Cloudflare](#pubblicare-su-cloudflare-gratis-senza-nas)). Stessa app e stesso archivio: si passa dall'una all'altra caricando `db.json`.

Versione attuale e novità: [CHANGELOG.md](CHANGELOG.md).


---

## Come funziona

- **Sul NAS** un piccolo server (Node.js, senza librerie esterne) pubblica l'app, conserva l'archivio e lo storico degli accessi nella cartella `dati`.
- **L'archivio è cifrato**: l'elenco completo si apre solo con la password amministratore, che il server non conosce.
- **Lettura di un QR**: il telefono manda al server il codice contenuto nel QR e la chiave ricavata dal codice di accesso (il codice non lascia il telefono). Il server controlla il codice, **registra l'accesso** e solo dopo restituisce targa, codice carta e PIN. Se la registrazione non riesce, il PIN non viene mostrato.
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
Collegati al NAS via SSH e lancia lo script, che chiede indirizzo pubblico e token del tunnel e fa tutto il resto: genera la chiave di gestione, prepara la cartella dei dati, costruisce e avvia i container e verifica che funzionino.

```bash
curl -fsSL https://raw.githubusercontent.com/Yanez86/qr-targhe/main/install.sh -o install.sh
```

```bash
sudo bash install.sh
```

Alla fine mostra l'indirizzo della Gestione e la **chiave di gestione**: salvala in un posto sicuro. Per **aggiornare** l'app in futuro c'è `aggiorna.sh`, nella cartella dell'app: non fa domande e non tocca configurazione e dati (vedi [Aggiornare l'app](#aggiornare-lapp)). Le opzioni per usarlo senza domande sono elencate con `bash install.sh --help`.

Se preferisci fare a mano, segui i punti seguenti.

### 2a. Copia i file sul NAS
Scarica il progetto ([ZIP](https://github.com/Yanez86/qr-targhe/archive/refs/heads/main.zip)) e copia il contenuto della cartella `qr-targhe-main` in una cartella del NAS, ad esempio `/volume1/docker/qr-targhe`. I comandi seguenti vanno dati da quella cartella.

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
- **carica un archivio esistente** (un file `db.json`, ad esempio da un backup).

La voce **Gestione** compare nel menu solo sui dispositivi collegati con la chiave: chi scansiona i QR vede solo la lettura del PIN.

---

## Pubblicare su Cloudflare (gratis, senza NAS)

Al posto del NAS il server può girare su **Cloudflare Workers** con il piano gratuito: niente Docker, tunnel o dominio. L'app è la stessa, con storico degli accessi, limiti ai tentativi e versioni precedenti; archivio e storico stanno in un database di Cloudflare (Durable Objects, con i dati in Europa occidentale).

### Cosa serve
- Un **account Cloudflare** gratuito: non serve una carta di credito.
- Questo repository su GitHub (o una sua copia), da cui si pubblica con un pulsante.

### 1. Prepara l'account Cloudflare
1. Apri **Workers & Pages**: a destra, in **Account details**, trovi l'**Account ID** e il **Subdomain** (`qualcosa.workers.dev`).
2. Con la matita accanto al sottodominio scegli un nome definitivo, ad esempio quello della tua azienda: l'app sarà su `https://qr-targhe.<sottodominio>.workers.dev/`, l'indirizzo che finisce **su tutte le etichette**.
3. Crea il token per pubblicare: **Manage Account → Account API Tokens → Create Token**, modello **Edit Cloudflare Workers** (se non c'è, un token personalizzato con *Account → Workers Scripts → Edit*), limitato a questo account. Copialo: Cloudflare lo mostra una volta sola. È un token **dell'account**, non di una persona: continua a funzionare anche se chi l'ha creato lascia l'account.

### 2. Collega GitHub
Nel repository su GitHub apri **Settings → Secrets and variables → Actions → New repository secret** e aggiungi:

| Nome | Valore |
|---|---|
| `CLOUDFLARE_API_TOKEN` | il token del punto 1.3 |
| `CLOUDFLARE_ACCOUNT_ID` | l'Account ID del punto 1.1 |

### 3. Pubblica
In GitHub apri **Actions → Pubblica su Cloudflare → Run workflow**. Il nome del Worker è `qr-targhe`; per una prova usa un altro nome, ad esempio `qr-targhe-prova`, e alla fine elimina quel Worker in Cloudflare (*il Worker → Settings → Delete*: i suoi dati spariscono con lui).

### 4. Chiave di gestione
In Cloudflare apri **Workers & Pages → qr-targhe → Settings → Variables and Secrets → Add**: tipo **Secret**, nome `ADMIN_TOKEN`, valore di almeno 20 caratteri casuali (ad esempio generato da un gestore di password). Salva con **Deploy**. È la chiave di gestione: conservala in un posto sicuro.

Facoltative, sempre lì come variabili di tipo *Text*: `PUBLIC_URL` (se usi un tuo dominio: l'indirizzo da mettere nei QR, con `https://` e `/` finale), `LOG_RETENTION_DAYS` (giorni di storico, predefinito 365), `HISTORY_KEEP` (versioni precedenti da conservare, predefinito 200). Le pubblicazioni successive non le toccano.

### 5. Primo accesso
Apri **`https://qr-targhe.<sottodominio>.workers.dev/#admin`**, inserisci la chiave di gestione e crea l'archivio, oppure carica un `db.json` esistente (ad esempio dalla cartella `dati` del NAS). Poi l'uso è quello descritto sotto.

### Aggiornare
Le versioni nuove si pubblicano rilanciando **Pubblica su Cloudflare** con lo stesso nome: archivio, storico, chiave di gestione e variabili restano.

### Consegnare l'installazione a un'altra persona
Se prepari l'installazione per qualcun altro: in Cloudflare invitalo da **Manage Account → Members → Invite** con il ruolo **Super Administrator**. Quando ha accettato, è lui a impostare la **sua** chiave di gestione (`ADMIN_TOKEN`) e a creare l'archivio con la **sua** password amministratore; poi tu esci dall'account (*Members → Remove*). Il token per pubblicare resta valido: chi gestisce il repository GitHub può ancora aggiornare l'app, finché il proprietario non lo revoca da *Account API Tokens*.

### Limiti del piano gratuito
- **100.000 richieste al giorno**: contano l'apertura della pagina e le chiamate al server (letture, salvataggi, storico), non i file dell'app. Per un'azienda sono moltissime; se un giorno si superano, per esempio per un attacco, l'app si ferma fino all'una di notte (mezzanotte UTC), senza costi.
- **5 GB** di dati: anni di storico.
- I dati sono di Cloudflare, nei suoi data center: va indicato nell'informativa privacy.

### Prova sul computer
Con Node.js 20 o successivo:

```bash
cd cloudflare && npm ci
```

```bash
echo "ADMIN_TOKEN=una-chiave-di-prova-lunga-almeno-20" > .dev.vars && npm run dev
```

Poi apri <http://localhost:8787/>. I dati di prova restano in `cloudflare/.wrangler/` (si cancellano eliminando la cartella).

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
- Appena aperta la pagina, il codice del QR sparisce dall'indirizzo (diventa `…/#lettura`): non resta nella barra degli indirizzi, nei pulsanti avanti/indietro né nei link condivisi. Ricaricando la pagina bisogna quindi inquadrare di nuovo il QR. La cronologia del browser può comunque aver registrato l'indirizzo completo quando il QR è stato aperto dalla fotocamera.
- Dopo 10 tentativi falliti in 15 minuti (codici errati o QR inesistenti) le letture da quella rete vengono sospese per qualche minuto. Dopo 20 codici errati sullo stesso QR, da qualsiasi rete, si blocca per qualche minuto quel QR.

### Codici di accesso
Impostazioni → **Codici di accesso → Gestisci codici**: uno per riga, da 6 a 32 lettere o cifre, con una nota dopo «;» (es. `K7QM4X;Mario Rossi`) per sapere a chi l'hai dato. Meglio usare **Genera codice**: i codici inventati si indovinano più facilmente. Ogni codice apre tutti i QR. **Revoca** lo disattiva subito; revocando anche l'ultimo, nessuno può più leggere i PIN finché non ne aggiungi uno. Per rendere il PIN visibile a chiunque scansioni, senza codice, usa **Disattiva i codici**.

### Storico accessi
Gestione → **Accessi**. Per ogni lettura:
- **data e ora** (del server);
- **targa**;
- **esito**: PIN mostrato, codice errato o QR non valido;
- **codice usato**, con la sua nota;
- **telefono**: modello (quando il browser lo rende disponibile, come Chrome su Android), sistema, browser e un identificativo casuale del dispositivo. Numero di telefono e IMEI non sono accessibili a una pagina web;
- **rete**: indirizzo IP e paese, forniti da Cloudflare.

Si può cercare, filtrare per esito ed **esportare in CSV**. Le letture vengono conservate per `LOG_RETENTION_DAYS` giorni. Se lo storico supera 50 MB, i tentativi falliti vengono solo contati (una riga ogni 10 minuti), così non può riempire il disco; le letture riuscite si registrano sempre.

**Privacy:** lo storico registra chi legge i PIN e quando. Va comunicato a chi usa l'app, con l'informativa privacy (in Italia vale anche l'art. 4 dello Statuto dei lavoratori).

### Impostazioni
Indirizzo usato nei QR, reinserimento della chiave di gestione (la chiave si cambia sul server: `ADMIN_TOKEN`), cambio della password amministratore, codici di accesso, **backup** (CSV in chiaro, archivio cifrato `db.json`), **versioni precedenti** dell'archivio da ripristinare, versione con le **Novità** (anche dal pulsante **Novità** della Gestione), **Esci** (cancella chiave e password da quel dispositivo).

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
- **Il file non è pubblico**: password e codici si possono provare solo dal sito, e i tentativi sono limitati. Anche la chiave di gestione si blocca dopo 10 errori in 15 minuti. L'IP fornito da Cloudflare vale solo per le richieste che arrivano dal tunnel (il servizio `tunnel`, o quello indicato in `TUNNEL_HOST`): chi raggiunge direttamente la porta dell'app non può falsificarlo.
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

Includi la cartella `dati` nei backup del NAS (es. Hyper Backup).

Per **tornare a una versione precedente** dell'archivio: Gestione → Impostazioni → **Versioni precedenti** → **Ripristina** (vale anche su Cloudflare). L'archivio torna com'era allora, con targhe, PIN, codici e password amministratore di quel momento; la versione attuale resta tra le precedenti. Sul NAS si può anche, a server fermo, copiare il file scelto da `versioni/` al posto di `db.json`.

Su Cloudflare non c'è una cartella da copiare: per una copia fuori da Cloudflare usa Impostazioni → **Scarica archivio cifrato** (e **Esporta CSV** per l'elenco in chiaro).

## Aggiornare l'app

Sul NAS, via SSH, da qualsiasi cartella (al posto del percorso metti quello della tua installazione):

```bash
sudo bash /volume1/docker/qr-targhe/aggiorna.sh
```

Scarica la versione nuova, ricostruisce e riavvia l'app senza fare domande; `.env` e `dati` non vengono toccati. Anche `install.sh` riconosce da solo un'installazione esistente e la aggiorna senza domande, e si rifiuta di crearne una seconda in un'altra cartella.

Se hai installato a mano (senza script), sostituisci i file del progetto lasciando `.env` e `dati`, poi:

```bash
docker compose up -d --build
```

## Licenza

QR Targhe è software libero, distribuito con licenza **GNU General Public License versione 3 o successive** (GPL-3.0-or-later): puoi usarlo, studiarlo, modificarlo e ridistribuirlo, a condizione che anche le versioni modificate che distribuisci restino sotto la stessa licenza e con il codice sorgente disponibile. Il testo completo è nel file [LICENSE](LICENSE).

Copyright (C) 2026 Yanez86.

I componenti di terze parti mantengono le loro licenze, compatibili con la GPL v3: [qrcode-generator](lib/README.md) (MIT), [jsQR](lib/README.md) (Apache-2.0) e il carattere [Inter](fonts/Inter.LICENSE) (SIL Open Font License 1.1).

## Struttura del progetto

```
install.sh, aggiorna.sh    installazione e aggiornamento automatici sul NAS
server/nucleo.mjs          API comune ai due server: lettura dei PIN, limiti, gestione, intestazioni di sicurezza
server/server.mjs          server per NAS: file dell'app, archivio, versioni e storico su file
cloudflare/                server per Cloudflare Workers (worker.mjs: archivio, versioni e storico in SQLite), configurazione
                           (wrangler.jsonc), preparazione e pubblicazione (prepara.mjs, pubblica.mjs)
.github/workflows/         «Pubblica su Cloudflare» (cloudflare.yml), avviato a mano
Dockerfile                 immagine Docker (Node.js 22 Alpine)
docker-compose.yml         app + tunnel Cloudflare (docker-compose.prova.yml: tunnel temporaneo)
.env.example               modello della configurazione
index.html, app.js         app web (lettura, scanner, gestione, storico)
style.css, sw.js           grafica (anche per la stampa delle etichette), service worker
manifest.webmanifest       dati per l'installazione come app
icons/, lib/, fonts/       icone, librerie QR (vedi lib/README.md), carattere Inter (licenza OFL)
CHANGELOG.md, LICENSE      novità, licenza
```

Prova senza Docker, sul proprio computer (serve Node.js 22):

```bash
ADMIN_TOKEN=una-chiave-di-prova-lunga-almeno-20 DATA_DIR=./dati node server/server.mjs
```

Poi apri <http://localhost:8765/>: su `localhost` fotocamera e cifratura funzionano anche senza https.
