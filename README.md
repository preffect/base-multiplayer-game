# Base Multiplayer Game

Repo: https://github.com/preffect/base-multiplayer-game — `main` is PR-protected (see `docs/WORKFLOW.md`);
template fixes are reviewed like game fixes, then pulled into games with `preffect-dev sync-template`.

A reusable **multiplayer game template**: a working client/server multiplayer skeleton
(native WebSocket transport, lobby, rooms, a 60 Hz broadcast loop, reconnection/identity,
and MCP game-state visibility) whose actual **game definition is deferred**.

Everything except the game logic ships working today against a placeholder trust-client
"echo" game. The game-specific seams are clearly marked `// TODO(game)` / `// TODO(init)`
extension points, ready to be filled in.

## Create a game from this template

One command on the host does everything up to "define the game":

```bash
./base-multiplayer-game/new-game.sh my-game --title "My Game"   # from /home/preffect/source
```

`new-game.sh` lives in this repo (a thin `new-game.sh` wrapper at `/home/preffect/source` calls it);
games are created as siblings of the template folder.

It copies the template, picks free ports, instantiates (`presetup.sh`), registers the game in the
live **ha-router** (route + landing card, DNS check), builds and starts the **devcontainer**
non-interactively, runs `./validate.sh all` and `./run.sh`, verifies
`https://<slug>.preffect-ha.preffect-home.net` through Traefik, and sets up **GitHub** (repo, labels,
milestones, project board + views, groundwork epics, branch ruleset) via `scripts/github-setup.sh`.
Flags: `--no-start`, `--no-ha-router`, `--no-github`, `--private`. With `--no-github`, a game has no
git repo until you run `scripts/github-setup.sh`. Each step is idempotent and can be re-run on its own (`./dev-container.sh`,
`./scripts/github-setup.sh`, `ha-router/HA-ROUTER.md`).

Then, **inside the devcontainer** (where every agent runs):

```bash
claude "Read docs/INIT-GAME.md and help me initialize my game"   # interview → init-game.md
```

The groundwork epics on GitHub (devcontainer verified, tooling/MCP, team, quality gates, testing
foundations, design, architecture/build plan) are the first work for the agent team; how work is
tracked, reviewed and merged is in **[`docs/WORKFLOW.md`](docs/WORKFLOW.md)**. Building the game then means
executing the build tickets that `docs/INIT-GAME.md` files against the three extension points:

- **shared** — `packages/shared/src/types/messages.ts`: `GameInput` / `GameSnapshot` / `GameSessionConfig`
- **server** — `packages/server/src/game/game-module.ts`: game logic; wire the factory into `index.ts`; expose state via `DebugContext.getRoomGameState`
- **client** — `packages/client/src/app/game/game-setup.ts`: input loop + renderer

This README is the **template's**; `presetup.sh` replaces it in the game copy with
`README.game.md` (the game-facing README), so a game never describes itself as a template.

**Keeping games in sync:** make template-level fixes here first, then run `preffect-dev sync-template`
in a game to pull the template-owned files across with the game's identity re-applied, and land the
diff via a PR. `template-files.txt` says which files the template owns, shares or has retired, and the
game's `.template-commit` records the template commit it last synced from. The command is in the
standard dev image; in a devcontainer or on the host, run it from a preffect-home checkout as
`images/dev-base/preffect-dev sync-template`. It formats what it brings in with the game's own prettier,
so the game's dependencies must already be installed, by the devcontainer or a dev pod; it never installs
anything, and never runs `pnpm install` on the host. A sync needs a clean tree, so commit each one before
the next, and rebuild the devcontainer if `.devcontainer/*` changed. It formats only the files it brings
in: an owned file that an earlier sync left unformatted stays as it is until the template changes it, and
`./validate.sh lint` points it out. A game's first sync, with no base, lists every file that differs, but
adds the owned files the game doesn't have yet. After the game upgrades prettier, files it hasn't changed
can be listed for a merge once, because the base is formatted with the new version. A prettier plugin named
in `.prettierrc` won't load during a sync.

**Moving an existing game onto the current dependencies:** a sync never touches `package.json`,
`packages/**`, `pnpm-workspace.yaml` or the lockfile, so a game keeps its old versions and their
advisories until someone does this by hand, in a PR:

1. In the root and `packages/*/package.json`: `vitest` and `@vitest/coverage-v8` to `^4.1.12`,
   `eslint` to `^10.4.0`, `zod` to `^4.6.7`, and `engines.pnpm` to `>=10.16.0 <11`.
2. Replace `vitest.workspace.ts` with a `vitest.config.ts` that sets `test.projects`. vitest 4 has
   no `defineWorkspace`.
3. In `packages/client/angular.json`, use the `@angular/build` builders, then remove
   `@angular-devkit/build-angular`.
4. Copy `minimumReleaseAge` and `overrides` from this template's `pnpm-workspace.yaml`.
5. Delete `pnpm-lock.yaml` and run `pnpm install`.
6. Check the game's zod schemas: `.max()` now counts code points, `.passthrough()` is `.loose()`,
   a `z.unknown()` field must be present, and `z.number()` rejects Infinity.
7. Expect coverage to read lower: vitest 4 counts differently. Floors only move up
   (`docs/ENGINEERING.md` §2.5), so add the missing tests.

**Changing instantiation:** run `scripts/presetup.test.sh` after changing `presetup.sh`, `new-game.sh`
or `scripts/lib/identity.sh`. Like `scripts/validate-cache.test.sh`, it runs by hand, not from
`./validate.sh`. It stays in the template: `presetup.sh` removes it from a game.

<details><summary>Manual steps (what new-game.sh automates)</summary>

1. `cp -r base-multiplayer-game my-game && rm -rf my-game/.git && cd my-game && ./presetup.sh` _(host)_ <!-- KEEP_TEMPLATE_NAME -->
2. ha-router: `ha-router/HA-ROUTER.md` _(host; per-host DNS record needed)_
3. `DEVCONTAINER_YES=1 ./dev-container.sh` _(host; non-interactive when no TTY)_
4. `./validate.sh all && ./run.sh` _(container)_
5. `./scripts/github-setup.sh` _(host; needs `gh` with the `project` scope)_

</details>

## What's included (working today)

- **Transport** — native WebSocket, `?clientId=` identity, multi-tab takeover, auto-reconnect.
- **Lobby + rooms** — create/join/start/delete games, late-join, disconnect grace, room teardown.
- **Broadcast loop** — per-room 60 Hz tick; server broadcasts `game_snapshot` to all clients.
- **MCP visibility** — a `/debug-mcp` endpoint (`game-debug`) exposing connections, performance,
  rooms, and game state to Claude Code.
- **Generic message envelope** — client sends `player_input { payload }`; server broadcasts
  `game_snapshot { snapshot }`. `GameInput` / `GameSnapshot` are the only types a game must define.
- **Dev tooling** — a devcontainer on the cluster's `preffect/dev-base` image: `gh`, ripgrep, ImageMagick, ffmpeg, Google Chrome and Playwright
  Chromium; `run.sh`, `validate.sh`, ESLint + Prettier, Vitest.
- **Project tooling** — `scripts/github-setup.sh` (repo, board, groundwork epics, ruleset),
  `scripts/project-sync.sh`, `scripts/issue-status.sh`; process in `docs/WORKFLOW.md`.

## Standards

This template ships three enforceable standards docs — read them before (and while) building:

- **[`docs/ENGINEERING.md`](docs/ENGINEERING.md)** — coding, architecture, and testing rules. The single
  gate is `./validate.sh all`; includes a Definition of Done checklist.
- **[`docs/ASSET-GENERATION.md`](docs/ASSET-GENERATION.md)** — the code-drawn visual asset quality bar
  (layered, shaded, animated, legible) with a per-asset checklist.
- **[`docs/AUDIO-PIPELINE.md`](docs/AUDIO-PIPELINE.md)** — the opt-in music + voice + SFX pipeline with
  Google/Gemini as the default for both music and voice.

## Tech stack

- Node 24 LTS, pnpm 10
- TypeScript (strict)
- Fastify 5 + `@fastify/websocket` (server)
- Angular 21 (zoneless, standalone components) (client)
- `@modelcontextprotocol/sdk` for the debug MCP endpoint
- ESLint (angular-eslint + typescript-eslint) + Prettier, Vitest

## Monorepo layout

```
packages/shared   — message envelope, branded ids, game-defined type hooks (GameInput / GameSnapshot)
packages/server   — Fastify + WS server: lobby, rooms, 60Hz loop, /debug-mcp; game seam = src/game/game-module.ts
packages/client   — Angular client: WS service, identity, room browser; game seam = src/app/game/game-setup.ts
```

## Ports

- **4400** — game server (Fastify: REST API `/api` + WebSocket `/ws` + debug MCP `/debug-mcp`, single instance)
- **4402** — Angular dev server (proxies `/api` and `/ws` to the server; not `/debug-mcp`, which is reached on 4400 directly)

## How to run

> **Run everything inside the devcontainer.** Open it from the host with `./dev-container.sh`,
> then run the commands below **inside** the container. All installs happen in the container —
> never `pnpm install` on the host. System tools belong in `.devcontainer/Dockerfile`.

```bash
pnpm install            # install workspace dependencies (inside the devcontainer)

./run.sh                # start server (4400) + Angular client (4402)
./run.sh --server-only  # start only the game server
./run.sh --client-only  # start only the Angular dev server
./run.sh --stop         # stop all running processes
./run.sh --status       # check what's running
./run.sh --logs         # tail server and client logs
./run.sh --live-reload  # serve the client with live reload + HMR (off by default)
```

Then open two browser tabs at the client to exercise the lobby → create → join → start →
`player_input` ↔ `game_snapshot` flow against the placeholder echo game.

### Validation

```bash
./validate.sh all         # lint + duplication + typecheck + test across all packages
./validate.sh test        # unit tests with coverage floors
./validate.sh integration # *.integration.* tier (opt-in)
./validate.sh typecheck   # type check only
./validate.sh lint        # eslint + prettier --check + eslint-disable / TODO / docs index audits
./validate.sh duplication # jscpd
./validate.sh all --fresh # ignore the result cache: a green run on an unchanged tree is otherwise a cached stamp
```

### Dev container

```bash
./dev-container.sh          # start or attach to the devcontainer
./dev-container.sh rebuild  # force rebuild
./dev-container.sh stop     # stop the container
```

## MCP visibility (`/debug-mcp`)

The server exposes an HTTP MCP endpoint at `http://localhost:4400/debug-mcp`. It is a dev tool, and
this section is the one description of who can reach it (the code is
`packages/server/src/mcp/debug-mcp-http.ts` and `loopback-guard.ts`):

- **Dev only.** It is mounted only when `DEBUG_MCP=1`. The server's `dev` script sets that by
  default, so `pnpm dev` and `./run.sh` have it; `DEBUG_MCP=0 ./run.sh` turns it off. `start` does
  not set it, so a production start has no `/debug-mcp` at all (404).
- **This machine only.** It answers (otherwise 403) only when all three hold: the connection comes
  from loopback (`127.0.0.1`, `::1`); the Host header is `localhost`, `127.0.0.1` or `[::1]`, with
  any port; and the Origin header is absent or one of those. The peer check stops other machines,
  which can forge a Host header but not their address; the Host and Origin checks stop a web page
  using DNS rebinding.
- **Devcontainer.** Run the agent inside the container. A host-side agent reaching the published
  port arrives from Docker's bridge gateway, the same address every other outside client arrives
  from, so it is refused.
- **From outside the workspace** (a dev pod or a Coder workspace), use `kubectl port-forward` or
  `coder port-forward` and connect to `localhost`. A Coder app URL, a Service name or the box's LAN
  address is refused.
- **POST only.** GET and DELETE answer 405: in the SDK's stateless mode there is no stream to open
  or session to end.

**Claude Code reaches it through a bridge.** `.mcp.json`'s `game-debug` is `scripts/mcp-bridge.mjs`, a stdio MCP server
with no dependencies. Claude Code connects to its MCP servers only when a session starts, so pointed straight at the
endpoint it would miss a game that started later or restarted. The bridge is always connected instead:

- It lists the game's tools: live when the game answers, else the last list the game served (`.dev/debug-mcp-tools.json`)
  or the committed `debug-mcp-tools.json`, whichever is newer.
- Each call goes to the endpoint fresh, over loopback, so it adds no network exposure. A call made while the server
  restarts waits up to 20 s for it. With the game down, the call is a tool error that says to run `./dev.sh`.
- When the game's tool list changes, it sends `notifications/tools/list_changed`.
- `node scripts/mcp-bridge.mjs --snapshot` (game running) rewrites `debug-mcp-tools.json`, and `--list` prints what
  it would serve. CI (`.forgejo/workflows/debug-mcp-tools.yml`) starts the game with `./dev.sh` and fails when the
  committed list differs from the game's.

The endpoint itself is unchanged, for curl and anything else that calls it directly.

Claude Code can inspect live state via tools such as:

- `debug_get_connections` — active WebSocket connections
- `debug_get_performance` / `debug_get_room_performance` — tick timing / broadcast telemetry
- `debug_list_games` / `debug_get_room` — lobby and room membership
- `debug_get_game_state` — the full game-state blob (wired up by your game via
  `DebugContext.getRoomGameState(gameId)`)

## Prod MCP (`/mcp` on `MCP_PORT`)

The same tools, writes included, for this game's dev workspace to debug its prod instance (preffect-home #73). Code
fixes still go through a PR; this is for diagnosis and live state. The code is
`packages/server/src/mcp/prod-mcp-http.ts` and `call-log.ts`, and this section is who can reach it:

- **Off unless `MCP_PORT` is set.** It then listens on that port, all addresses, with `POST /mcp` only. It won't start
  without the app's token on `MCP_BEARER_TOKEN`.
- **The token on every call.** `Authorization: Bearer <token>`, compared in constant time; none or a wrong one gets a 401. On preffect-home the platform opens `MCP_PORT` to this game's own dev workspace and nothing else, and never
  routes it, so the token is a second lock, not the only one.
- **Every call logged**, one JSON line on stdout: the method, the tool, its arguments, the outcome (`ok`, `error`,
  `unauthorized` or `refused`), the caller's address and a hash prefix of the token presented, never the token.
  Arguments named like token, secret, password, key or auth are masked at any depth, as is any value that holds the
  token anywhere, and long values are cut at 200 characters.

On preffect-home, the game's `service.yaml` has the port and the token, and the platform sets `MCP_PORT` from the
port, as it sets `PORT`:

```yaml
ports:
  - { name: web, port: 4400 }
  - { name: mcp, port: 9090 }
devAccess: { mcpPort: mcp }
secrets:
  - { env: MCP_BEARER_TOKEN, path: <game>/mcp, key: token }
```

The dev workspace gets the prod MCP's address on `PROD_MCP_URL` and the token on `PROD_MCP_TOKEN`. Its `.mcp.json`
adds the prod server beside `game-debug`:

```json
"game-prod": {
  "type": "http",
  "url": "${PROD_MCP_URL}",
  "headers": { "Authorization": "Bearer ${PROD_MCP_TOKEN}" }
}
```

A game made before this calls `startProductionMcp` in its `index.ts` after `server.listen`, as the template's does.

## Prod image (`Dockerfile`)

A game deploys to the platform as one service: preffect-home's `docs/deploying-an-app.md` has the steps. The `Dockerfile` builds the server and client, and the image runs the built server, which also serves the built client when `GAME_CLIENT_DIR` names it (`packages/server/src/platform/client-files.ts`). So the page, `/api` and the WebSocket at `/ws` are one port on one origin, as the client expects. Neither MCP is mounted: the image sets no `DEBUG_MCP` or `MCP_PORT`.

The image runs as user 65532, with no package manager left in it. `scripts/check-image.sh` builds it and runs it as the platform does: read-only, with no capabilities and `PORT` set. It checks health, the page, a client-side route, that both MCP paths answer 404, and a WebSocket at `/ws`, and that every audio file the client's `index.json` and `manifest.json` files name is in the image (`scripts/check-media.mjs`). It needs Docker, which neither a dev pod nor the cluster's Forgejo runners have, so it runs by hand; CI (`.forgejo/workflows/image.yml`) builds the image and checks its user.

A top-level `public/`, for a client whose `angular.json` takes assets from it, goes into the build when the game has one. Files `.gitignore` leaves out aren't in the image, so a game commits its generated audio (music, voices, sound effects) with the manifests that name it, and the image check fails on a named file that's missing. A game whose manifests run ahead of its generated audio sets `MEDIA_CHECK=report` in `scripts/check-image.env` to only warn.

A game made before this gets the owned files by `preffect-dev sync-template`, and then needs two changes of its own, as a sync never touches dependencies or `index.ts`:

- `@fastify/static` in `packages/server`'s dependencies;
- a call to `serveClientFiles(server)` before `server.listen` in `packages/server/src/index.ts`, as the template's does.

## ha-router integration

This template targets the local `ha-router` Traefik reverse proxy. Ready-to-copy integration
artifacts live under `ha-router/` (`route.template.yml` and `landing-card.html`);
see **`ha-router/HA-ROUTER.md`** for how to wire the game into ha-router (route config, host slug,
landing-page card). Final slug, ports, and icon hue are chosen during the init step.

## Trust model

**LOCAL-ONLY play.** Client-side trust where convenient — we do not care about security or
cheating. Prefer simplicity over anti-cheat.
