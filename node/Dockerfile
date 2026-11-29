# Telix native node. Build from the repo root:
#   docker build -f node/Dockerfile -t telix-node .
FROM node:22-bookworm-slim

WORKDIR /app
COPY node/package.json node/package-lock.json node/
RUN cd node && npm ci --omit=dev && npm cache clean --force
COPY client ./client
COPY node/telix-node.mjs node/doh.mjs ./node/

ENV TELIX_DATA_DIR=/data \
    TELIX_DROP_DIR=/data/drops \
    TELIX_HTTP_HOST=0.0.0.0 \
    TELIX_HTTP_PORT=7070 \
    TELIX_UDP_PORTS=40000-40100
# The node runs as "node", so it must own /data (a fresh volume copies this ownership).
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 7070/tcp 40000-40100/udp

USER node
# Healthy = the node answers. A 503 (no links yet) is normal for an anchor when nobody else is online.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:7070/health').then(r=>process.exit(r.ok||r.status===503?0:1)).catch(()=>process.exit(1))"
CMD ["node", "node/telix-node.mjs"]
