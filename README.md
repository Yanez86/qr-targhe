# QR Targhe

App web installabile sul telefono (PWA) che funziona **solo con GitHub**, senza server né servizi esterni:

1. inserisci in un archivio semplice **targa, codice carta e PIN**;
2. per ogni targa l'app crea un **QR code univoco** da stampare;
3. chi **fotografa il QR** con il telefono vede **codice carta e PIN** di quella targa.

Il sito è servito da **GitHub Pages** e l'archivio è il file `data/db.json` del repository, **sempre cifrato**.

Versione attuale e novità: [CHANGELOG.md](CHANGELOG.md).

---

## Messa in funzione (una volta sola)

### 1. Attiva GitHub Pages
Nel repository: **Settings → Pages → Build and deployment**
- *Source*: **Deploy from a branch**
- *Branch*: **main**, cartella **/ (root)** → **Save**

Dopo un minuto circa l'app è online su **https://yanez86.github.io/qr-targhe/**.

### 2. Crea un token GitHub per la gestione
Serve solo sui dispositivi che aggiungono o modificano le targhe.

1. Apri <https://github.com/settings/personal-access-tokens/new> (token *Fine-grained*).
2. *Repository access*: **Only select repositories** → `qr-targhe`.
3. *Permissions → Repository permissions → Contents*: **Read and write**.
4. Scegli una scadenza e genera il token (`github_pat_…`). Copialo subito.

Il token resta salvato **solo nel browser** del dispositivo su cui lo inserisci e non finisce mai nel repository.

### 3. Crea l'archivio
1. Apri **https://yanez86.github.io/qr-targhe/#admin** → incolla il token → **Collega**.
   La voce **Gestione** compare nel menu solo sui dispositivi già collegati con un token: chi scansiona i QR vede solo la lettura del PIN. Salva l'indirizzo `…/#admin` nei preferiti per collegare altri dispositivi.
2. Scegli la **password amministratore** (minimo 8 caratteri).
   **Conservala bene: se la perdi l'elenco non si può più aprire.**
3. Facoltativo: abilita dei **codici di accesso per chi scansiona** (vedi sotto).

---

## Uso quotidiano

### Aggiungere targhe
- **+ Aggiungi**: targa, codice carta (facoltativo), PIN (o «Genera» per un PIN casuale a 4 cifre), nota facoltativa.
- **Importa**: incolla più righe `TARGA;CODICE CARTA;PIN;NOTA`, oppure solo `TARGA;PIN` (vanno bene anche virgola o tabulazione, quindi puoi copiare da Excel). Se la prima riga è un'intestazione (*Targa, Codice carta, PIN, Nota*) l'ordine delle colonne è libero: così si reimporta anche il CSV esportato.
- Su schermo largo l'elenco è una tabella **Targa · Codice carta · PIN · Nota**; la ricerca trova anche il codice carta, scritto con o senza spazi.

Ogni modifica viene salvata su GitHub come commit. Il sito pubblico si ripubblica in 1–2 minuti, ma **i QR nuovi funzionano subito**: se una voce non c'è ancora sul sito, l'app la cerca direttamente nel repository tramite l'API pubblica di GitHub.

### Stampare i QR
- Dal pulsante **QR** di una targa: stampa, scarica il PNG o condividilo.
- **Stampa QR**: stampa le targhe selezionate (o tutte) su un foglio A4 di etichette, in 4 dimensioni (25–70 mm), con la targa sotto il QR e le linee di taglio. Dalla finestra di stampa puoi anche scegliere «Salva come PDF».

### Leggere un PIN
- Con la **fotocamera del telefono** inquadra il QR e apri il link: compaiono targa, **codice carta** e **PIN**, ognuno con il suo pulsante «Copia».
- Oppure dall'app: **Scansiona** (scanner dal vivo) o **Fotografa il QR**.
- L'app si può installare: su Android con «Installa l'app» o dal menu di Chrome, su iPhone con Safari → Condividi → **Aggiungi alla schermata Home**.
- Dopo la prima apertura funziona anche **offline**, con l'ultima copia scaricata dell'archivio.

### Cambiare un PIN, rigenerare o eliminare
- **Modifica** cambia codice carta o PIN: **il QR già stampato resta valido**.
- **Rigenera QR** (nella finestra del QR) rende inutilizzabile l'etichetta vecchia, ad esempio se è stata persa. Va stampata quella nuova. **Non serve per creare il QR**: il QR nasce già quando aggiungi la targa.
- **Elimina** rimuove la targa: il suo QR smette di funzionare.

### Impostazioni (icona accanto a «+ Aggiungi»)
Cambio della password amministratore, **codici di accesso**, **backup CSV** in chiaro (colonne Targa, Codice carta, PIN, Nota, Link QR; i numeri lunghi sono scritti in modo che Excel non li alteri) ed **Esci** (cancella token e password da quel dispositivo).

### Codici di accesso per chi scansiona
Impostazioni → **Codici di accesso → Gestisci codici**:
- incolla uno o più codici alfanumerici, uno per riga, con una nota facoltativa dopo «;» (es. `MARIO2024;Mario Rossi`), oppure usa **Genera codice**;
- **ogni codice abilitato apre tutti i QR** e viene chiesto **a ogni lettura** (non resta memorizzato sul telefono). Maiuscole e minuscole sono indifferenti; spazi e trattini vengono ignorati;
- **Revoca** toglie l'accesso a quel codice. Gli altri codici e i QR stampati continuano a funzionare;
- senza codici abilitati chiunque scansioni un QR ne vede il PIN.

---

## Sicurezza: cosa è pubblico e cosa no

Un repository usato con GitHub Pages gratuito è **pubblico**, quindi l'archivio è pensato per poter stare in vista:

| Chi ha… | …può vedere |
|---|---|
| solo il file `data/db.json` | **nulla**: solo dati cifrati, il numero di voci e di codici |
| un'etichetta QR | codice carta e PIN **di quella targa** (se sono attivi i codici di accesso, serve anche uno dei codici) |
| la password amministratore | l'elenco completo, ma per **modificarlo** serve anche il token GitHub |

### Dove stanno i dati

| Dove | Cosa | In chiaro? |
|---|---|---|
| Repository GitHub, `data/db.json` | l'archivio completo; ogni salvataggio è un commit | no, sempre cifrato |
| Browser del PC di gestione | token GitHub, chiave della password amministratore (se «Ricorda»), preferenze di stampa | sì, solo su quel dispositivo |
| Telefoni che scansionano | copia dell'app e di `data/db.json` per l'uso offline | l'archivio resta cifrato; il codice di accesso non viene salvato |
| Etichetta QR | indirizzo dell'app + segreto della voce dopo `#k=` (la parte dopo `#` non viene mai inviata al server) | — |

Struttura di `data/db.json`:

```
{
  "format": "qr-targhe", "v": 2,
  "admin":   { salt, iter, iv, ct },     elenco completo per la gestione (targhe, carte, PIN, note,
                                          segreti dei QR, codici di accesso), cifrato con la password amministratore
  "op":      { salt, iter, wraps: [...] } chiave principale, cifrata una volta per ogni codice di accesso abilitato
  "entries": { "<id>": { iv, ct }, ... } una voce per targa: targa + codice carta + PIN
}
```

### Come vengono cifrati
Tutta la crittografia avviene nel browser con la Web Crypto API; nulla passa in chiaro su GitHub.
- ogni QR contiene un **codice segreto casuale a 128 bit**, da cui si ricavano l'indirizzo della voce e la chiave che cifra targa, codice carta e PIN (HKDF-SHA256 + AES-256-GCM). Senza il QR una voce non si può né trovare né leggere;
- l'elenco completo per la gestione è cifrato con una chiave derivata dalla password amministratore (PBKDF2-SHA256, 600.000 iterazioni);
- i **codici di accesso** sono facoltativi. Quando ce n'è almeno uno, la chiave di ogni voce dipende anche da una chiave principale casuale; il file contiene una copia di questa chiave cifrata con ciascun codice (PBKDF2-SHA256, 600.000 iterazioni), quindi qualsiasi codice abilitato la sblocca. Revocando un codice la chiave principale viene sostituita: chi lo usava perde l'accesso. Chi ha un'etichetta e il file pubblico potrebbe provare a indovinare un codice sul proprio computer, quindi usa codici di almeno 8 caratteri;
- nei messaggi dei commit non compaiono targhe né PIN.

Attenzione: la cronologia di git conserva le versioni precedenti del file, **anch'esse cifrate**. Se una password o un codice vengono compromessi, cambiali o revocali e considera di rigenerare i QR interessati.

---

## Struttura del progetto

```
index.html            interfaccia (lettura PIN, scanner, gestione)
app.js                logica: crittografia, API GitHub, QR, stampa
style.css             grafica (anche per la stampa delle etichette)
sw.js                 service worker (installazione e uso offline)
manifest.webmanifest  dati per l'installazione come app
icons/                icone
fonts/                carattere Inter (licenza SIL OFL 1.1, vedi fonts/Inter.LICENSE)
lib/                  librerie QR incluse nel repository (vedi lib/README.md)
data/db.json          archivio cifrato, creato e aggiornato dall'app
```

Non serve alcuna compilazione: sono file statici. Per provarla in locale:

```bash
python3 -m http.server 8080
```

poi apri <http://localhost:8080/>. Fotocamera e cifratura funzionano solo su `https` o `localhost`. In locale l'archivio viene letto e scritto comunque sul repository GitHub collegato.
