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

# The tools that adjust the timing of the subtitles. Their releases are x86_64, as this image is.
FROM node:${NODE_VERSION}-alpine3.24 AS sync
RUN apk add --no-cache python3 \
 && python3 -m venv /opt/ffsubsync \
 && /opt/ffsubsync/bin/pip install --no-cache-dir ffsubsync==0.5.1
ADD --checksum=sha256:7bd0b9ae7e035d3ba940eacffb21243614df36231d47f21f0b4ce42001ab7fcd --chmod=755 https://github.com/kaegi/alass/releases/download/v2.0.0/alass-linux64 /usr/local/bin/alass
ADD --checksum=sha256:7950052c700fc51435ad7a89aa07f2e9d798874be044489338df588d768a2403 https://github.com/Schwponaco-org/lapse/releases/download/v2.6.0/lapse-linux-musl-amd64.tar.gz /tmp/lapse.tar.gz
RUN mkdir /opt/lapse && tar -xzf /tmp/lapse.tar.gz -C /opt/lapse --strip-components=1

FROM node:${NODE_VERSION}-alpine3.24
RUN apk add --no-cache ffmpeg tini python3 \
 && mkdir /config /data \
 && chown node:node /config /data
COPY --from=sync /usr/local/bin/alass /usr/local/bin/alass
COPY --from=sync /opt/lapse /opt/lapse
COPY --from=sync /opt/ffsubsync /opt/ffsubsync
RUN ln -s /opt/lapse/lapse /usr/local/bin/lapse && ln -s /opt/ffsubsync/bin/ffs /usr/local/bin/ffs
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
