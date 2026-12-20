# QR Targhe — immagine per NAS (vedi README.md)
# Se Docker Hub rifiuta lo scaricamento (troppe richieste), la stessa immagine ufficiale è su:
#   docker compose build --build-arg NODE_IMAGE=public.ecr.aws/docker/library/node:22-alpine
ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}

ENV NODE_ENV=production \
    PORT=8765 \
    DATA_DIR=/data \
    PUBLIC_DIR=/app/public

WORKDIR /app

# server (nessuna dipendenza esterna)
COPY server/server.mjs server/nucleo.mjs /app/
COPY LICENSE /app/LICENSE

# app web: solo i file da pubblicare, mai i dati
COPY index.html app.js style.css sw.js manifest.webmanifest CHANGELOG.md /app/public/
COPY icons /app/public/icons
COPY lib /app/public/lib
COPY fonts /app/public/fonts

RUN mkdir -p /data && chown node:node /data
USER node

EXPOSE 8765
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" > /dev/null || exit 1

CMD ["node", "/app/server.mjs"]
