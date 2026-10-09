# DEADLINE public server and keeper. Build from the repository root (the build context must be the repository root):
#
#   docker build -f deploy/Dockerfile --target keeper -t deadline-keeper .
#   docker build -f deploy/Dockerfile -t deadline-server .            # the last stage, "server", is the default
#
# Both images run as the unprivileged "node" user, hold no key files, and install no dev dependencies. The keeper key is
# mounted at run time and is never copied into an image:
#
#   docker run -d --name deadline-keeper --restart on-failure --read-only --network host \
#     --env-file /etc/deadline/keeper.env \
#     -v /etc/deadline-keeper/keeper.json:/run/secrets/keeper.json:ro -e KEEPER_KEYPAIR=/run/secrets/keeper.json \
#     deadline-keeper
#
# The server needs a loopback bind so the reverse proxy and TRUST_PROXY=1 work (the app trusts X-Forwarded-For only from a
# loopback peer). On Linux, --network host with HOST=127.0.0.1 gives exactly that, and Caddy on the host proxies to it:
#
#   docker run -d --name deadline-server --restart unless-stopped --read-only --network host \
#     --env-file /etc/deadline/server.env deadline-server
#
# With bridge networking the container cannot bind a loopback address that the host can reach. You would need
# HOST=0.0.0.0, DEADLINE_ALLOW_REMOTE_BIND=1, DEADLINE_PUBLIC_HOSTS, and a port published to 127.0.0.1 only
# (-p 127.0.0.1:4317:4317). Then every client appears as the Docker gateway address to the rate limiter, because the proxy
# is no longer a loopback peer. Prefer --network host.
#
# Pin the base image by digest for a launch (docker buildx imagetools inspect node:24-slim) so a rebuild cannot change it.
# The container needs no capabilities: add --cap-drop ALL --security-opt no-new-privileges to the run command.

FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Production dependencies only: no dev dependencies, and no install scripts.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-slim AS base
ENV NODE_ENV=production \
    DEADLINE_MODE=public \
    HOST=127.0.0.1 \
    PORT=4317 \
    DEADLINE_LOCAL_DIR=/var/lib/deadline
WORKDIR /app
RUN mkdir -p /var/lib/deadline && chown node:node /var/lib/deadline
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY chain ./chain
COPY server ./server
COPY web ./web
COPY scripts/keeper.mjs ./scripts/keeper.mjs
# No key file is copied: .dockerignore excludes every keypair JSON, .local, and launch-output.
USER node

FROM base AS keeper
# The keeper has no HTTP port. Its supervisor restarts it on exit code 2 (no successful settlement check for too long).
HEALTHCHECK NONE
CMD ["node", "scripts/keeper.mjs"]

FROM base AS server
EXPOSE 4317
# /api/health answers 200 when the server is healthy and 503 when it is not. Use it for alerts: restarting the server does not
# fix a dead keeper, which is the usual cause of a 503.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4317)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server/index.mjs"]
