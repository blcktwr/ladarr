# syntax=docker/dockerfile:1
ARG NODE_VERSION=26.9.0

FROM node:${NODE_VERSION}-alpine3.24 AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/webapp/package.json packages/webapp/
RUN npm ci
COPY packages packages
RUN npm run build

# The tools that adjust the timing of the subtitles. The `update` command installs them with the same script.
FROM node:${NODE_VERSION}-alpine3.24 AS sync
COPY packages/server/bin/tools.sh /tmp/tools.sh
RUN sh /tmp/tools.sh

FROM node:${NODE_VERSION}-alpine3.24
RUN apk add --no-cache ffmpeg tini python3 \
 && mkdir /config /data \
 && chown node:node /config /data
COPY --from=sync /usr/local/bin/alass /usr/local/bin/alass
COPY --from=sync /opt/lapse /opt/lapse
COPY --from=sync /opt/ffsubsync /opt/ffsubsync
COPY --from=sync /opt/ladarr /opt/ladarr
RUN ln -s /opt/lapse/lapse /usr/local/bin/lapse && ln -s /opt/ffsubsync/bin/ffs /usr/local/bin/ffs \
 && ln -s /app/packages/server/bin/update /usr/local/bin/update
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/webapp/package.json packages/webapp/
RUN npm ci --omit=dev --workspace @ladarr/server
COPY packages/shared packages/shared
COPY packages/server packages/server
COPY --from=build /app/packages/webapp/dist packages/webapp/dist

# The update from the settings downloads a bundle into /app, so the user of the process must write there.
RUN chown -R node:node /app

ENV NODE_ENV=production \
    PORT=3000 \
    LADARR_CONFIG_DIR=/config \
    LADARR_WEB_DIR=/app/packages/webapp/dist
USER node
EXPOSE 3000 8989 7878 5055
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD ["node", "packages/server/src/system/healthcheck.ts"]
# tini reaps orphans, and the supervisor starts the server again after an update.
CMD ["/sbin/tini", "--", "node", "packages/server/src/system/supervisor.ts"]
