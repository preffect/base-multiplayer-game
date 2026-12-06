# The game's prod image: the built server, which also serves the built client (GAME_CLIENT_DIR), so the page, /api
# and the WebSocket at /ws are one port. The platform runs it with its shared chart: as user 65532, on a read-only
# root with an empty /tmp, with PORT set. scripts/check-image.sh checks it does.
# Template-owned: it names no game, only the template's packages/{shared,server,client}.
ARG NODE_IMAGE=node:24.22.2-alpine@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8

FROM ${NODE_IMAGE} AS deps
ENV CI=true
WORKDIR /app
# pnpm, pinned by its registry tarball's checksum, inside package.json's engines range.
ARG PNPM_VERSION=10.34.1
ADD --checksum=sha256:b568bc5ee2b68a9735743c1b9f09b3d3065de64befaf186c5d01b2f084d16cc0 \
  https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz /tmp/pnpm.tgz
RUN npm install --global --no-fund --no-audit /tmp/pnpm.tgz
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
# Top-level folders a game has only sometimes, copied when it has them: public/, which a client may take assets from
# (angular.json's assets), and patches/, which pnpm-workspace.yaml's patchedDependencies name and the install needs.
RUN --mount=type=bind,target=/context for folder in public patches; do \
    if [ -d "/context/$folder" ]; then cp -a "/context/$folder" "./$folder"; fi; \
  done
RUN pnpm install --frozen-lockfile

FROM deps AS build
# Built with everything, then installed again with production dependencies only. Angular's build runs one worker,
# not its default of up to four, each with its own heap: that takes a cold build from about 2.1 GiB to 1.5 GiB, in the
# same time, so it fits the cluster's 2Gi buildkitd (measured 29 Nov). A Vite client ignores it.
RUN NG_BUILD_MAX_WORKERS=1 pnpm -r build \
  && rm -rf node_modules packages/*/node_modules && pnpm install --prod --frozen-lockfile --offline
# What runs: the dependencies, every built package but the client (shared, the server, and any other a game's server
# imports), and the client's files: Angular's build puts them in dist/browser, Vite's in dist. A package with no
# dependencies of its own has no node_modules, so this is a script, not COPY lines.
RUN mkdir -p /out/packages \
  && cp -a node_modules package.json /out/ \
  && for folder in packages/*/; do \
       package="$(basename "$folder")"; \
       if [ "$package" = client ] || [ ! -d "${folder}dist" ]; then continue; fi; \
       mkdir -p "/out/packages/$package" && cp -a "${folder}package.json" "${folder}dist" "/out/packages/$package/" \
       && if [ -d "${folder}node_modules" ]; then cp -a "${folder}node_modules" "/out/packages/$package/"; fi; \
     done \
  && if [ -d packages/client/dist/browser ]; then cp -a packages/client/dist/browser /out/client; \
     else cp -a packages/client/dist /out/client; fi

# CI's debug MCP check (.forgejo/workflows/debug-mcp-tools.yml), never part of the image: the game started as an agent
# starts it (./dev.sh: the server and the client's dev server with the debug MCP), and the bridge's --check that the
# running game's tool list matches the committed debug-mcp-tools.json. A stage here because the cluster's runners reach
# no npm; this repo's buildkitd does. It takes the whole context over the installed dependencies (.dockerignore keeps
# node_modules out). Before the last stage, so the image the platform builds (the last stage) is unchanged.
FROM deps AS debug-mcp-tools
RUN apk add --no-cache bash curl lsof
COPY . .
RUN bash -c 'set -euo pipefail; source dev.conf; export DEV_PORT=4300 GAME_SERVER_PORT; ./dev.sh; \
  node scripts/mcp-bridge.mjs --check --wait 900 || { ./dev.sh logs 150; exit 1; }'

FROM ${NODE_IMAGE}
# The game needs only node: no package manager, and none of their bundled packages' CVEs.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*
WORKDIR /app
ENV NODE_ENV=production GAME_CLIENT_DIR=/app/client
COPY --from=build /out ./
USER 65532:65532
CMD ["node", "packages/server/dist/index.js"]
