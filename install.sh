#!/usr/bin/env bash
# QR Targhe — installazione e aggiornamento su NAS con Docker Compose e tunnel Cloudflare.
# Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
#
# Sul NAS, via SSH:
#   curl -fsSL https://raw.githubusercontent.com/Yanez86/qr-targhe/main/install.sh -o install.sh
#   sudo bash install.sh
#
# Rilanciato più tardi aggiorna l'app: il file .env e la cartella dati non vengono toccati.
#
# Opzioni (facoltative: quello che manca viene chiesto):
#   --dir PERCORSO         cartella di installazione (predefinita: /volume1/docker/qr-targhe se esiste /volume1, altrimenti /opt/qr-targhe)
#   --url INDIRIZZO        indirizzo pubblico dell'app, es. https://qr.tuodominio.it/
#   --tunnel-token TOKEN   token del tunnel Cloudflare (va bene anche tutto il comando con --token)
#   --port NUMERO          porta interna dell'app (predefinita 8765): in Cloudflare il servizio è http://app:NUMERO
#   --aggiorna             solo aggiornamento, senza domande (lo usa aggiorna.sh)
#   --prova                prova senza dominio: indirizzo temporaneo *.trycloudflare.com (cambia a ogni riavvio)
#
# Per passare dalla prova al tuo dominio rilancia lo script con --url e --tunnel-token:
# chiave di gestione e dati restano gli stessi.
#   --branch NOME          branch da scaricare (predefinito: main)
#   --from CARTELLA        usa i file di una cartella locale invece di scaricarli
set -euo pipefail

REPO="Yanez86/qr-targhe"
BRANCH="main"
ALT_NODE_IMAGE="public.ecr.aws/docker/library/node:22-alpine"

# ---------- messaggi ----------
if [ -t 1 ]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'; else B=''; G=''; Y=''; R=''; N=''; fi
step() { printf '\n%s==> %s%s\n' "$B" "$*" "$N"; }
ok()   { printf '%s✔%s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s!%s %s\n' "$Y" "$N" "$*" >&2; }
die()  { printf '%s✘ %s%s\n' "$R" "$*" "$N" >&2; exit 1; }

TTY=0
if [ -r /dev/tty ] && { : < /dev/tty; } 2>/dev/null; then TTY=1; fi
ask() { # ask "domanda" "predefinito" -> risposta
  local q="$1" def="${2:-}" ans=''
  [ "$TTY" = 1 ] || die "Manca un valore e non posso chiederlo ($q): usa le opzioni, vedi l'inizio dello script."
  if [ -n "$def" ]; then printf '%s [%s]: ' "$q" "$def" > /dev/tty; else printf '%s: ' "$q" > /dev/tty; fi
  IFS= read -r ans < /dev/tty || true
  printf '%s' "${ans:-$def}"
}

# ---------- permessi di amministratore (prima delle opzioni, così vengono passate intatte) ----------
case " $* " in *" -h "*|*" --help "*) sed -n '2,20p' "$0"; exit 0 ;; esac
if [ "$(id -u)" -ne 0 ]; then
  [ -f "$0" ] || die "Scarica prima lo script e lancialo con: sudo bash install.sh"
  command -v sudo >/dev/null 2>&1 || die "Servono i permessi di amministratore: lancia lo script come root."
  exec sudo bash "$0" "$@"
fi
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

# ---------- opzioni ----------
DIR=''; URL=''; TUNNEL=''; FROM=''; PROVA=''; PORT_OPT=''; AGGIORNA=''
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:-}"; shift 2 ;;
    --url) URL="${2:-}"; shift 2 ;;
    --tunnel-token) TUNNEL="${2:-}"; shift 2 ;;
    --prova) PROVA=si; shift ;;
    --port) PORT_OPT="${2:-}"; shift 2 ;;
    --aggiorna) AGGIORNA=si; shift ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --from) FROM="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) die "Opzione sconosciuta: $1 (vedi --help)" ;;
  esac
done

printf '%sQR Targhe — installazione su NAS%s\n' "$B" "$N"

# ---------- 1. Docker ----------
step "Controllo di Docker"
command -v docker >/dev/null 2>&1 || die "Docker non trovato. Installalo (su Synology: Container Manager dal Centro pacchetti) e riprova."
docker info >/dev/null 2>&1 || die "Docker è installato ma non risponde: avvialo (su Synology apri Container Manager) e riprova."
if docker compose version >/dev/null 2>&1; then COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then COMPOSE=(docker-compose)
else die "Docker Compose non trovato: aggiorna Docker (su Synology: Container Manager, DSM 7.2 o successivo)."
fi
ok "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo '') · ${COMPOSE[*]}"

# ---------- 2. cartella ----------
step "Cartella di installazione"
# cartella di un'installazione attiva, ricavata dai container creati da docker compose
active_dir() {
  docker ps -a --filter label=com.docker.compose.project=qr-targhe --filter label=com.docker.compose.service=app \
    --format '{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null | head -n 1
}
# installazione esistente: container attivo, cartella dello script, cartella corrente, percorsi abituali
existing_dir() {
  local d here
  d="$(active_dir)"
  if [ -n "$d" ] && [ -f "$d/.env" ]; then printf '%s' "$d"; return 0; fi
  here="$(cd "$(dirname "$0")" && pwd)"
  for d in "$here" "$PWD" /volume*/docker/qr-targhe /opt/qr-targhe /share/*/qr-targhe /mnt/user/appdata/qr-targhe; do
    if [ -f "$d/.env" ] && [ -f "$d/docker-compose.yml" ]; then printf '%s' "$d"; return 0; fi
  done
  return 0
}
if [ -z "$DIR" ]; then
  DIR="$(existing_dir)"
  if [ -n "$DIR" ]; then ok "installazione trovata"
  elif [ "$AGGIORNA" = si ]; then die "Non trovo un'installazione da aggiornare: indica la cartella con --dir."
  else
    def=/opt/qr-targhe
    [ -d /volume1 ] && def=/volume1/docker/qr-targhe
    if [ "$TTY" = 1 ]; then DIR="$(ask 'Dove installo l'"'"'app' "$def")"; else DIR="$def"; fi
  fi
fi
case "$DIR" in /*) ;; *) die "La cartella deve essere un percorso completo (es. /volume1/docker/qr-targhe)." ;; esac
case "$DIR" in /|/bin|/boot|/dev|/etc|/home|/lib|/opt|/proc|/root|/sbin|/sys|/tmp|/usr|/var|/volume1|/volume1/docker) die "Scegli una cartella dedicata, ad esempio $DIR/qr-targhe." ;; esac
mkdir -p "$DIR"
MODE=installazione
[ -f "$DIR/.env" ] && MODE=aggiornamento
[ "$AGGIORNA" = si ] && [ "$MODE" = installazione ] && die "In $DIR non c'è un'installazione da aggiornare (manca il file .env)."
if [ "$MODE" = installazione ]; then
  # una seconda installazione prenderebbe il posto di quella attiva (stessi container): meglio fermarsi
  other="$(active_dir)"
  if [ -n "$other" ] && [ "$other" != "$DIR" ]; then
    die "Esiste già un'installazione in $other. Per aggiornarla: sudo bash $other/aggiorna.sh"
  fi
fi
ok "$DIR ($MODE)"

# ---------- 3. file dell'app ----------
step "File dell'app"
TMP="$(mktemp -d)"
cleanup() { if [ -n "${TMP:-}" ] && [ -d "$TMP" ]; then rm -rf -- "$TMP"; fi; }
trap cleanup EXIT
fetch() { # fetch URL FILE
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else die "Servono curl o wget per scaricare i file."
  fi
}
if [ -n "$FROM" ]; then
  SRC="$FROM"
else
  fetch "https://github.com/${REPO}/archive/refs/heads/${BRANCH}.tar.gz" "$TMP/app.tar.gz" \
    || die "Download non riuscito da GitHub: controlla la connessione del NAS."
  mkdir "$TMP/src"
  tar -xzf "$TMP/app.tar.gz" -C "$TMP/src"
  SRC="$(find "$TMP/src" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
fi
# fino alla 2.2.x la versione per NAS era nella cartella nas/ del repository
if [ -f "$SRC/nas/docker-compose.yml" ]; then SRC="$SRC/nas"; fi
[ -f "$SRC/docker-compose.yml" ] && [ -f "$SRC/server/server.mjs" ] || die "I file scaricati non sono quelli attesi (manca docker-compose.yml o server/server.mjs)."
for item in "$SRC"/* "$SRC"/.[!.]*; do
  [ -e "$item" ] || continue
  name="$(basename "$item")"
  case "$name" in .git|.github|.gitignore|.nojekyll|CLAUDE.md|cloudflare|data|dati|.env) continue ;; esac
  if [ "$name" = install.sh ]; then
    # questo script potrebbe essere in esecuzione: lo sostituisco con una rinomina, non sovrascrivendolo
    cp "$item" "$DIR/.install.sh.nuovo" && mv -f "$DIR/.install.sh.nuovo" "$DIR/install.sh"
  else
    cp -R "$item" "$DIR/"
  fi
done
VERSION="$(sed -n 's/.*app\.js?v=\([0-9A-Za-z.-]*\).*/\1/p' "$DIR/index.html" | head -n 1)"
ok "versione ${VERSION:-?}"

# ---------- 4. configurazione (.env) ----------
step "Configurazione"
NEW_TOKEN=''
if [ -n "$PORT_OPT" ]; then
  case "$PORT_OPT" in *[!0-9]*) die "Porta non valida: $PORT_OPT" ;; esac
  [ "$PORT_OPT" -ge 1024 ] && [ "$PORT_OPT" -le 65535 ] || die "La porta deve essere tra 1024 e 65535."
fi
PROVA_FILE='COMPOSE_FILE=docker-compose.yml:docker-compose.prova.yml'
norm_url() { # indirizzo pubblico: https obbligatorio, / finale
  local u
  u="$(printf '%s' "$1" | tr -d '[:space:]')"
  case "$u" in http://*) die "L'indirizzo deve usare https://" ;; https://*) ;; '') die "Serve l'indirizzo pubblico." ;; *) u="https://$u" ;; esac
  case "$u" in */) ;; *) u="$u/" ;; esac
  grep -Eq '^https://[A-Za-z0-9.-]+\.[A-Za-z]{2,}(:[0-9]+)?(/[^ ]*)?$' <<< "$u" || die "Indirizzo non valido: $u"
  printf '%s' "$u"
}
norm_token() { # va bene anche il comando intero («… --token TOKEN» o «cloudflared service install TOKEN»): tengo l'ultima parola
  local t
  t="$(printf '%s' "$1" | awk '{ print $NF }')"
  [ -n "$t" ] || die "Serve il token del tunnel Cloudflare."
  printf '%s' "$t"
}
set_env() { # set_env CHIAVE VALORE: sostituisce o aggiunge la riga in .env, mantenendo i permessi del file
  K="$1" V="$2" awk 'BEGIN { done = 0 }
    index($0, ENVIRON["K"] "=") == 1 { print ENVIRON["K"] "=" ENVIRON["V"]; done = 1; next }
    { print }
    END { if (!done) print ENVIRON["K"] "=" ENVIRON["V"] }' "$DIR/.env" > "$TMP/env.nuovo"
  cat "$TMP/env.nuovo" > "$DIR/.env"
}

if [ "$MODE" = aggiornamento ]; then
  if [ -n "$URL" ] || [ -n "$TUNNEL" ]; then
    [ -n "$URL" ] && [ -n "$TUNNEL" ] || die "Per passare al tuo dominio servono sia --url sia --tunnel-token."
    URL="$(norm_url "$URL")"
    TUNNEL="$(norm_token "$TUNNEL")"
    set_env PUBLIC_URL "$URL"
    set_env CLOUDFLARE_TUNNEL_TOKEN "$TUNNEL"
    grep -v '^COMPOSE_FILE=' "$DIR/.env" > "$TMP/env.nuovo" || true
    cat "$TMP/env.nuovo" > "$DIR/.env"
    ok "configurazione aggiornata: indirizzo $URL e tunnel del tuo dominio"
  else
    ok "file .env già presente: configurazione invariata"
  fi
  if [ -n "$PORT_OPT" ]; then
    set_env APP_PORT "$PORT_OPT"
    warn "Porta dell'app impostata a $PORT_OPT: in Cloudflare il servizio del tunnel deve diventare http://app:$PORT_OPT"
  elif ! grep -q '^APP_PORT=' "$DIR/.env"; then
    # installazione precedente alla 2.2.0: resta sulla porta di prima, così il tunnel continua a funzionare
    set_env APP_PORT 8080
    ok "porta dell'app: 8080, come nella versione precedente"
  fi
else
  if [ -z "$PROVA" ]; then
    if [ -n "$URL$TUNNEL" ] || [ "$TTY" != 1 ]; then PROVA=no
    else
      a="$(ask 'Usi il tuo dominio su Cloudflare (d) o fai una prova con un indirizzo temporaneo, senza dominio (p)?' 'd')"
      case "$a" in [pP]*) PROVA=si ;; *) PROVA=no ;; esac
    fi
  fi
  if [ "$PROVA" = si ]; then
    URL=''
    TUNNEL='non-usato-in-prova'
    ok "prova: indirizzo temporaneo *.trycloudflare.com, nessun dominio o account necessario"
  else
    [ -n "$URL" ] || URL="$(ask 'Indirizzo pubblico dell'"'"'app, es. https://qr.tuodominio.it/')"
    URL="$(norm_url "$URL")"
    [ -n "$TUNNEL" ] || TUNNEL="$(ask 'Token del tunnel Cloudflare (va bene anche tutto il comando con --token)')"
    TUNNEL="$(norm_token "$TUNNEL")"
  fi
  # chiave di gestione
  if command -v openssl >/dev/null 2>&1; then NEW_TOKEN="$(openssl rand -hex 24)"
  else NEW_TOKEN="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
  [ "${#NEW_TOKEN}" -ge 40 ] || die "Non riesco a generare la chiave di gestione."
  (
    umask 077
    cat > "$DIR/.env" <<EOF
# Creato da install.sh il $(date '+%Y-%m-%d %H:%M'). Non pubblicare questo file.
ADMIN_TOKEN=${NEW_TOKEN}
PUBLIC_URL=${URL}
CLOUDFLARE_TUNNEL_TOKEN=${TUNNEL}
APP_PORT=${PORT_OPT:-8765}
LOG_RETENTION_DAYS=365
PUID=1000
PGID=1000
EOF
    if [ "$PROVA" = si ]; then printf '# prova con indirizzo temporaneo (togli questa riga per usare il tuo dominio)\n%s\n' "$PROVA_FILE" >> "$DIR/.env"; fi
  )
  chmod 600 "$DIR/.env"
  ok "file .env creato (leggibile solo dall'amministratore)"
fi
envval() { sed -n "s/^$1=//p" "$DIR/.env" | tail -n 1; }
PUID="$(envval PUID)"; PUID="${PUID:-1000}"
PGID="$(envval PGID)"; PGID="${PGID:-1000}"
URL="$(envval PUBLIC_URL)"
APP_PORT="$(envval APP_PORT)"; APP_PORT="${APP_PORT:-8765}"
IN_PROVA=0
grep -q '^COMPOSE_FILE=.*prova' "$DIR/.env" && IN_PROVA=1

# ---------- 5. cartella dei dati ----------
step "Cartella dei dati"
mkdir -p "$DIR/dati"
chown "$PUID:$PGID" "$DIR/dati"
ok "$DIR/dati (utente $PUID:$PGID)"

if [ -f "$DIR/dati/db.json" ]; then ok "archivio già presente: non viene toccato"; fi

# ---------- 6. costruzione e avvio ----------
cd "$DIR"
step "Costruzione dell'immagine (la prima volta richiede qualche minuto)"
if ! "${COMPOSE[@]}" build app; then
  warn "Costruzione non riuscita, spesso perché Docker Hub limita gli scaricamenti. Riprovo con l'immagine ufficiale da un indirizzo alternativo."
  "${COMPOSE[@]}" build --build-arg NODE_IMAGE="$ALT_NODE_IMAGE" app || die "Costruzione non riuscita: guarda i messaggi qui sopra e riprova tra qualche minuto."
fi
ok "immagine pronta"

step "Avvio dell'app"
"${COMPOSE[@]}" up -d --no-build app
CID="$("${COMPOSE[@]}" ps -q app)"
status=''
for _ in $(seq 1 40); do
  status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$CID" 2>/dev/null || echo assente)"
  [ "$status" = healthy ] && break
  case "$(docker inspect -f '{{.State.Status}}' "$CID" 2>/dev/null)" in exited|dead|restarting)
    "${COMPOSE[@]}" logs --tail 20 app >&2 || true
    die "L'app non si avvia: il motivo è nei messaggi qui sopra." ;;
  esac
  sleep 3
done
[ "$status" = healthy ] || { "${COMPOSE[@]}" logs --tail 20 app >&2 || true; die "L'app non risponde (stato: $status)."; }
ok "app attiva"

step "Avvio del tunnel Cloudflare"
TUNNEL_OK=0
if [ "$IN_PROVA" = 1 ]; then
  if "${COMPOSE[@]}" up -d --no-build --force-recreate tunnel; then
    QUICK=''
    for _ in $(seq 1 30); do
      QUICK="$(grep -oE 'https://[a-z0-9]+(-[a-z0-9]+)+\.trycloudflare\.com' < <("${COMPOSE[@]}" logs tunnel 2>&1) | tail -n 1 || true)"
      [ -n "$QUICK" ] && break
      sleep 2
    done
    if [ -n "$QUICK" ]; then URL="$QUICK/"; TUNNEL_OK=1; ok "indirizzo temporaneo: $QUICK"
    else
      warn "Non trovo l'indirizzo temporaneo. Guarda i messaggi del tunnel con:"
      warn "  sudo ${COMPOSE[*]} logs tunnel"
    fi
  else
    warn "Avvio del tunnel non riuscito (se Docker Hub limita gli scaricamenti, rilancia lo script tra qualche minuto)."
  fi
elif "${COMPOSE[@]}" up -d --no-build tunnel; then
  for _ in $(seq 1 15); do
    if grep -q 'Registered tunnel connection' < <("${COMPOSE[@]}" logs tunnel 2>&1); then TUNNEL_OK=1; break; fi
    sleep 2
  done
  if [ "$TUNNEL_OK" = 1 ]; then ok "tunnel collegato a Cloudflare"
  elif grep -qi 'token is not valid' < <("${COMPOSE[@]}" logs tunnel 2>&1); then
    warn "Il token del tunnel non è valido: ricopialo da Cloudflare, correggi CLOUDFLARE_TUNNEL_TOKEN in $DIR/.env e rilancia lo script."
  else
    warn "Il tunnel non risulta collegato. Controlla il token in $DIR/.env e i messaggi con:"
    warn "  sudo ${COMPOSE[*]} logs tunnel"
  fi
else
  warn "Avvio del tunnel non riuscito (se Docker Hub limita gli scaricamenti, rilancia lo script tra qualche minuto)."
fi

# ---------- 7. verifica dall'esterno ----------
if [ "$TUNNEL_OK" = 1 ] && command -v curl >/dev/null 2>&1; then
  step "Verifica dell'indirizzo pubblico"
  if curl -fsS --max-time 15 "${URL}api/health" > "$TMP/health" 2>/dev/null && grep -q '"ok":true' "$TMP/health"; then
    ok "${URL} risponde"
  else
    warn "${URL} non risponde ancora. In Cloudflare l'hostname pubblico deve puntare a http://app:${APP_PORT}; la prima volta possono servire alcuni minuti."
  fi
fi

# ---------- riepilogo ----------
printf '\n%s────────────────────────────────────────────%s\n' "$B" "$N"
if [ "$MODE" = installazione ]; then DONE='installazione completata'; else DONE='aggiornamento completato'; fi
printf '%sQR Targhe %s: %s%s\n\n' "$B" "${VERSION:-}" "$DONE" "$N"
printf '  App:        %s\n' "${URL:-(indirizzo non ancora disponibile)}"
printf '  Gestione:   %s#admin\n' "$URL"
if [ -n "$NEW_TOKEN" ]; then
  printf '  Chiave di gestione: %s%s%s\n' "$B" "$NEW_TOKEN" "$N"
  printf '  (salvala in un posto sicuro: è anche nel file %s/.env)\n' "$DIR"
else
  printf '  Chiave di gestione: invariata (file %s/.env)\n' "$DIR"
fi
printf '  Dati:       %s/dati\n' "$DIR"
if [ "$IN_PROVA" != 1 ]; then printf '  Servizio da indicare nel tunnel Cloudflare: %shttp://app:%s%s\n' "$B" "$APP_PORT" "$N"; fi
printf '\n'
if [ "$MODE" = installazione ]; then
  printf 'Prossimo passo: apri la Gestione, inserisci la chiave e '
  if [ -f "$DIR/dati/db.json" ]; then printf 'poi la password amministratore dell'"'"'archivio.\n'
  else printf 'crea l'"'"'archivio (o carica un file db.json esistente).\n'
  fi
fi
if [ "$IN_PROVA" = 1 ]; then
  printf '\n%s! Modalità prova:%s l'"'"'indirizzo cambia a ogni riavvio del tunnel o del NAS, quindi non stampare etichette.\n' "$Y" "$N"
  printf '  Indirizzo attuale:  sudo %s logs tunnel | grep trycloudflare   (dalla cartella %s)\n' "${COMPOSE[*]}" "$DIR"
  printf '  Per passare al tuo dominio: sudo bash %s/install.sh --url qr.tuodominio.it --tunnel-token "comando di Cloudflare"\n\n' "$DIR"
fi
printf 'Per aggiornare in futuro: sudo bash %s/aggiorna.sh   (nessuna domanda)\n' "$DIR"
printf 'Messaggi dell'"'"'app:     sudo %s logs app   (dalla cartella %s)\n' "${COMPOSE[*]}" "$DIR"
