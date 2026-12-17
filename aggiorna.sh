#!/usr/bin/env bash
# QR Targhe — aggiornamento all'ultima versione, senza domande.
# Copyright (C) 2026 Yanez86 — licenza GNU GPL v3 o successive (SPDX-License-Identifier: GPL-3.0-or-later), vedi LICENSE.
#
# Sul NAS, da qualsiasi cartella:
#   sudo bash /percorso/di/qr-targhe/aggiorna.sh
#
# Scarica la versione nuova, ricostruisce e riavvia l'app: configurazione (.env) e dati non vengono toccati.
set -euo pipefail
cd "$(dirname "$0")"
exec bash ./install.sh --aggiorna --dir "$PWD" "$@"
