# Base Multiplayer Game — Claude Code Guidance

> # 🟢 START HERE — is this game defined yet?
>
> **If this game has NOT been defined yet** — it was just scaffolded with `new-game.sh`,
> gameplay is still the placeholder **echo** game, and **`docs/GAME-DESIGN.md` does not exist** —
> then your **FIRST action in this session, before anything else**, is:
>
> 👉 **Read [`docs/INIT-GAME.md`](./docs/INIT-GAME.md) and follow it.**
>
> It interviews the user about the game, then produces `docs/GAME-DESIGN.md` and the game's first
> build epic + tickets as Forgejo issues (planning lives in issues, not in files). **Do NOT start
> editing game source files yet.** When it is done it removes itself and this banner.

> **Build environment — work INSIDE the devcontainer.** Assume every command here (and in
> any helper prompt such as `docs/INIT-GAME.md`) runs inside the
> devcontainer. Open it from the host with `./dev-container.sh`. **All dependency installs
> (`pnpm install`, `./run.sh --install`) happen in the container — never install on the host.**
> System tools belong in `.devcontainer/Dockerfile`; project deps go in the workspace via pnpm.

## Commands

### Validation (always use `./validate.sh` instead of running tools directly)

```bash
./validate.sh test                    # unit tests with coverage floors (vitest for shared/server, ng test for client)
./validate.sh integration             # *.integration.* tier + *.gameplay.test.ts scenarios (opt-in)
./validate.sh typecheck               # type check all packages
./validate.sh lint                    # eslint + prettier --check + eslint-disable / TODO audit + docs/INDEX.md freshness + lockfile check
./validate.sh duplication             # jscpd against .jscpd.json
./validate.sh all                     # run lint, duplication, typecheck, test in sequence

# Output filters (work with any command):
./validate.sh test -t20               # show last 20 lines
./validate.sh typecheck -h50          # show first 50 lines
./validate.sh lint -G 'error'         # grep output for pattern
./validate.sh test -- --filter shared # pass extra args to underlying command (never cached)
./validate.sh all --fresh             # ignore the content-addressed result cache (docs/ENGINEERING.md §1)
```

### Running the game: `./dev.sh`

```bash
./dev.sh                # start the game server + client, detached; returns in seconds and prints the URLs
./dev.sh status         # starting / ready / failed; when ready, whether :4300 carries the page, HTTP and socket
./dev.sh wait [S]       # only when you need it ready now: waits up to S s (default 120), non-zero + logs if not
./dev.sh logs [N]       # the last N lines of .dev/prepare.log, server.log and client.log
./dev.sh stop           # stop both (./dev.sh restart after a change the server doesn't pick up)
./dev.sh smoke          # headless Chrome loads the game at :4300 and must open the game socket and get its handshake
```

- **Don't sit waiting for it:** `./dev.sh` hands your shell back while the game builds (a first start can take
  minutes). Keep talking to the owner; run `./dev.sh wait` (or `status`) only when you need it ready.
- **See the game in a browser yourself:** `./dev.sh smoke` (after `./dev.sh`) is the proof the game loads and connects:
  it loads http://127.0.0.1:4300 in the image's headless Chrome (`$CHROME_BIN`, from dev-base), prints the socket's
  frames and the page's errors, and fails if the socket never opens. For screenshots and clicking through, use the
  `playwright` MCP. Both work in a Coder workspace with no download.

- **One origin, port 4300:** the client's dev server serves the page and proxies the game server's `/api` and `/ws`
  (`packages/client/proxy.conf.json`), so the client only ever uses its own origin (`location.host`), never a
  `localhost:<port>` URL. `./dev.sh check --static` (CI) fails if that stops being true.
- **You (the agent) test at http://127.0.0.1:4300** — curl, the debug MCP (`game-debug`, always connected: see "MCP Servers"), or `./dev.sh smoke`.
- **The owner plays through Coder:** the workspace's **Play game** button opens
  `https://dev--<workspace>--<owner>.coder.preffect-ks.preffect-home.net` (`$DEV_URL`), which reaches the same :4300.
- The processes outlive your shell; their logs are `.dev/prepare.log` (dev.conf's `dev_prepare`, run
  inside the detached start), `.dev/server.log` and `.dev/client.log`. This game's part of it
  (commands, ports, paths) is `dev.conf`; `dev.sh` is the template's, the same in every game.

### Running the dev servers on their own ports (`./run.sh`)

```bash
./run.sh                # start server (4400) + Angular client (4402)
./run.sh --server-only  # start only the game server
./run.sh --client-only  # start only the Angular dev server
./run.sh --stop         # stop all running processes
./run.sh --status       # check what's running
./run.sh --logs         # tail server and client logs
./run.sh --install      # run pnpm install before starting
./run.sh --live-reload  # serve the client with live reload + HMR (off by default)
```

The client is served without live reload and HMR unless `./run.sh --live-reload` asks for them: with
either on, a dropped dev-server socket (an idle timeout or a blip through a proxy) reloads the page
and the player loses the game. Source edits still rebuild; refresh the browser to see them.

### Dev container

```bash
./dev-container.sh          # start or attach to container
./dev-container.sh rebuild  # force rebuild (DEVCONTAINER_YES=1 to confirm non-interactively)
./dev-container.sh stop     # stop the container
./dev-container.sh status   # show container status
```

`dev.yaml` and the committed `pnpm-lock.yaml` serve the PreffectHome standard dev environment, an
unprivileged pod from a shared image with no Docker inside. The devcontainer keeps working beside
it; a script that needs to know it is inside either one uses `in_container` from
`scripts/lib/identity.sh`.

## Where it lives, and how changes land

- **The repo lives on the home cluster's Forgejo** (`https://forgejo.preffect-ks.preffect-home.net`, under `preffect/`; the `origin` remote): clone, branches, issues and pull requests are there. GitHub, if the repo has a copy there, is a backup only, pushed by the home cluster: never push to it, and its issues are off. Workflows go in `.forgejo/workflows/` and run on the repo's own runner in the cluster (a commit that adds `.github/workflows/` is refused). `scripts/forgejo.sh` does what `gh` did (issues, statuses, pull requests, their review mark and merge, the API); `gh` doesn't work on the repo, so the `gh`-based helpers below (`scripts/project-sync.sh`, `issue-status.sh`, `pr-threads.sh`, `land-pr.sh`, `github-setup.sh`) and the GitHub Project board are retired until they're ported: this section wins over `docs/WORKFLOW.md` and `docs/TEAM.md` where they differ. A repo that moved from GitHub keeps GitHub's issue numbers, so `#N` still means the same issue; its GitHub pull requests stay there, as closed `[GitHub PR]` placeholders on Forgejo.
- **`main` takes changes only through a pull request** (the owner's decision, preffect-home#253). Forgejo's protection on `main` refuses every push, from anyone, and merges a PR only once its required checks pass on its head: **`agent-review`** and, on a repo with runners, `no-github-workflows` and `pr-links-issue` (the body closes a ticket, `docs/WORKFLOW.md` §5). So, once `./validate.sh` is green:
  1. Work on a branch of your own, in a worktree of your own (`git worktree add -b <branch> ../<repo>-<branch> origin/main`), never on `main`. `Closes #N` in the PR's body (every PR closes a ticket).
  2. Push the branch to Forgejo (`git push -u origin <branch>`) and open the PR: `scripts/forgejo.sh pr create "<title>" "<what and why, the validation run, Closes #N>"`.
  3. **A separate reviewer subagent**, never the author, reviews the PR at its head commit (`scripts/forgejo.sh pr view N`, then the diff against this file's rules and `.github/PULL_REQUEST_TEMPLATE.md`). If it passes, the reviewer runs `scripts/forgejo.sh pr review N <head commit> "<what it checked and found>"`, which comments and sets `agent-review` to success on that commit. It refuses a commit that isn't the PR's head; a push after the review needs a new review. Findings go back to the author, who fixes them on the branch.
  4. Merge it: `scripts/forgejo.sh pr merge N` (Forgejo refuses until the checks pass on the head; `pr view N` shows them). No owner approval is needed: the agent merges once the review passes. For a deployed game, preffect-home's main-mover then builds `main` and Argo CD Image Updater deploys it to the LAN game within minutes.

  Forgejo won't let you approve your own PR, and the reviewer signs in as the same person, so the review is the `agent-review` commit status, as on preffect-home. Never set it yourself on your own PR, or with `scripts/forgejo.sh api`.

- **Issues are the backlog**, with a status as a `status/*` label (`todo`, `in-progress`, `requires-human-action`, `done`; `scripts/forgejo.sh issue list`), in place of the GitHub board's Status. Set **in-progress** when you start (`scripts/forgejo.sh status N in-progress`), comment what landed and what's left when you stop partway (`scripts/forgejo.sh issue comment N …`), and close it once its PR merges (`scripts/forgejo.sh issue close N "<PR, merge commit and evidence>"`, which also sets **done**). A decision or blocker for the owner gets **requires-human-action** with the question in a comment. New issues: `scripts/forgejo.sh issue create` (sets **todo**).

## Project workflow (Forgejo issues, reviews)

**Planning lives in Forgejo issues** ("Where it lives, and how changes land", above, wins where this differs) — epics, tickets, roadmaps, task lists. Files under `docs/`
hold what is decided (design, architecture, standards, process), never what is planned; a
document with a to-do list in it is a ticket that was filed in the wrong place.

**[`docs/WORKFLOW.md`](docs/WORKFLOW.md)** is the single source of truth: tickets + labels on GitHub Issues,
stage on the linked Project board, epics as sub-issues, **assignee = waiting on the human**
(`pending` label + `Blocked`), PR required with **reviewers run on every PR and every review
thread resolved before merge**, labels updated as tickets complete. Everything is done via the
API — the human never clicks in GitHub's UI. Helpers: `scripts/project-sync.sh` (run at session
start), `scripts/issue-status.sh <Status> <N...>`, `scripts/pr-threads.sh` (batched review threads), `.github/PULL_REQUEST_TEMPLATE.md` (review checklist).
**Human dial: 1 (Informed)** during groundwork; build phases run at **2 (Consulted)** — see `docs/TEAM.md`.
**[`docs/TEAM.md`](docs/TEAM.md)** defines the agent roles (`.claude/agents/`, spawned with the Agent tool in
session, or headlessly with `scripts/agent.sh`) and the scripted review loop (`scripts/land-pr.sh`).

## Toolchain inside the devcontainer

The devcontainer is built on `preffect/dev-base`, the cluster's standard dev image (preffect-home's
`images/dev-base`; a Coder workspace pulls it from the cluster's registry, and `./dev-container.sh` builds it from a
preffect-home checkout, `$PREFFECT_HOME` or `../preffect-home`, or takes `$DEVBASE`). It brings
Node 24, pnpm 10, Claude Code, `gh` (authenticated via the mounted host `~/.config/gh`, or Coder's GitHub link), git
(pushes over HTTPS with `gh` as credential helper — no SSH key inside; identity from the host's
gh account unless the container already has one), python3, jq, ripgrep, ImageMagick, ffmpeg, Google Chrome
(`$CHROME_BIN`, for `./dev.sh smoke`) and Playwright Chromium for the `playwright` MCP (`.mcp.json`), rsvg-convert +
DejaVu fonts for SVG rendering. There is no sudo inside: a system tool goes in `.devcontainer/Dockerfile` (as root); the template checkout is mounted at `/base-multiplayer-game` so template-first fixes and <!-- KEEP_TEMPLATE_NAME -->
work inside too; a sync runs on the host or in a standard dev pod (`preffect-dev sync-template`). A host conversation continues inside with
`scripts/resume-in-container.sh`. Improvements to the container or the
process belong upstream in `base-multiplayer-game` so the next game inherits them. <!-- KEEP_TEMPLATE_NAME -->

## Standards & guidelines

These docs are the enforceable quality bar for any work in this repo. Read and follow them.

- **[`docs/ENGINEERING.md`](docs/ENGINEERING.md)** — coding, architecture, and testing rules. The single
  gate is **`./validate.sh all`** (lint + duplication + typecheck + test): no task is done until it is green;
  never run the underlying tools directly; never commit red. All new logic needs unit tests;
  cross-subsystem wiring needs `*.integration.test.ts`. See its **Definition of Done** checklist.
- **[`docs/ASSET-GENERATION.md`](docs/ASSET-GENERATION.md)** — visual asset quality bar. All visual assets
  are code-drawn (zero bitmaps); every player/monster/item is layered, shaded, palette-disciplined,
  animated, and silhouette-legible. "It renders" is not done — meet the per-asset checklist.
- **[`docs/AUDIO-PIPELINE.md`](docs/AUDIO-PIPELINE.md)** — the opt-in music + voice + SFX pipeline.
  **Google/Gemini is the default** for both music (Lyria) and voice (Chirp). `./ai-pipeline.sh check`
  is offline; `sync` spends money and never runs unsolicited.

> **The gate:** after any change, `./validate.sh all` must pass, the Definition of Done in
> `docs/ENGINEERING.md` must hold, and any new visual/audio asset must meet its doc's criteria.

## Architecture

Built from the base-multiplayer-game template: client/server, native WebSocket multiplayer, MCP game-state visibility. The generic multiplayer/lobby/room/connection/MCP plumbing is provided and working; game logic lives in the extension points below (`// TODO(game)` / `// TODO(init)` until the init step fills them). <!-- KEEP_TEMPLATE_NAME -->

### Monorepo Structure

pnpm monorepo with three packages:

- **`packages/shared`** — Shared types, constants, and logic (message envelope, branded ids). Pure TypeScript, no framework dependencies. Used by both server and client. Game-specific `GameInput` / `GameSnapshot` types are TODO hooks.
- **`packages/server`** — Fastify + WebSocket game server. Handles multiplayer coordination (lobby, rooms, the 60Hz broadcast loop) and exposes a debug MCP endpoint at `/debug-mcp`. The single game seam is `src/game/game-module.ts` (`defaultGameModuleFactory` ships a trust-client echo). No persistence by default.
- **`packages/client`** — Angular 21 application. Zoneless by default. Proxies `/api` and `/ws` to the server via `proxy.conf.json` (not `/debug-mcp`: agents reach it on 4400). The client game seam is `src/app/game/game-setup.ts`.

### Game extension points (left as TODOs)

- **Shared:** `packages/shared/src/types/messages.ts` — `GameInput`, `GameSnapshot`, `GameSessionConfig`.
- **Server:** `packages/server/src/game/game-module.ts` — `GameModule` impl (`submitInput` / `reduceGameState` / `serializeRoomState` / `add`/`removePlayer`); wire the factory into `src/index.ts`. MCP game-state visibility via `DebugContext.getRoomGameState(gameId)`.
- **Client:** `packages/client/src/app/game/game-setup.ts` — the game loop + renderer.
- **Init:** see `docs/INIT-GAME.md` to interview the user and produce `docs/GAME-DESIGN.md` + the first build epic.

### Trust model

LOCAL-ONLY play. Client-side trust where convenient — we do NOT care about security or cheating; prefer simplicity over anti-cheat.

### Ports

This game's ports are **pre-selected on the host** by `new-game.sh` (verified free against
both the host and the live `ha-router` config) and recorded in **`PORTS.env`** at the repo
root — read that file for the authoritative `SERVER_PORT` / `CLIENT_PORT`. Do **not** pick or
change ports inside the container; they are already baked into the integration files.

- **`SERVER_PORT`** (template default **4400**) — Game server (Fastify: REST API + WebSocket + debug MCP)
- **`CLIENT_PORT`** (template default **4402**) — Angular dev server (proxies to server)

### Tech Stack

- Node 24 LTS, pnpm 10
- Angular 21 (zoneless, standalone components, vitest)
- Fastify 5 + @fastify/websocket
- TypeScript strict mode
- ESLint (angular-eslint + typescript-eslint) + Prettier
- Vitest for testing

### Style Guide

- ESLint with angular-eslint for Angular-specific rules
- Prettier: 2-space indent, single quotes, trailing commas, semicolons, 120 char width
- TypeScript strict: noUnusedLocals, noUnusedParameters, noUncheckedIndexedAccess, verbatimModuleSyntax
- See **`docs/ENGINEERING.md`** for the full enforceable TS/lint/testing/architecture standards.

### MCP Servers

- **game-debug** — the game's debug tools (`debug_get_game_state`, `debug_list_games`, `debug_get_room`, `debug_get_connections`, `debug_get_performance`, and the game's own). **They are always in your tool list**, game running or not: `.mcp.json` starts `scripts/mcp-bridge.mjs`, a stdio bridge that forwards each call to the game's `/debug-mcp` on 4400. When the game is down a call says so and tells you to start it: run `./dev.sh` (and `./dev.sh wait` if it's still starting), then call again. It keeps working through `./dev.sh restart` and server reloads with no restart of Claude Code, and a changed tool list reaches you by itself. After you add or change a tool, run `node scripts/mcp-bridge.mjs --snapshot` with the game running and commit `debug-mcp-tools.json`: CI fails when it drifts. Dev only and loopback only: see README.md, "MCP visibility"
- **angular** — Angular's built-in MCP server for component introspection and development assistance
- **playwright** — headless Chromium (`@playwright/mcp`, installed in the image) for QA / graphics roles to drive and screenshot the running game; screenshots land in `.qa/screenshots/`
