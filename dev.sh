#!/usr/bin/env bash
# dev.sh: run the game for play and testing. The client's dev server listens on 4300 (DEV_PORT) and proxies the game
# server's HTTP and WebSocket, so one origin carries everything: http://127.0.0.1:4300 for an agent in the workspace,
# the Coder workspace's "Play game" button (DEV_URL, set by the workspace template) for the owner. Both processes run
# detached with their logs in .dev/, so they outlive the shell that started them.
#
#   ./dev.sh [start]       start it detached and return in seconds (or say it's already running / still starting);
#                          prints the URLs. It is ready later: ./dev.sh status shows starting / ready / failed
#   ./dev.sh wait [S]      wait up to S seconds (default 120) until it's ready, then run the checks; non-zero with the
#                          logs' ends if it failed or isn't ready in time. Only when you need it ready now
#   ./dev.sh stop          stop both
#   ./dev.sh restart       stop, then start (after a change the dev server doesn't pick up by itself)
#   ./dev.sh status        starting / ready / failed, and when ready whether 4300 carries the page, HTTP and socket
#   ./dev.sh state         one word, no checks: stopped, preparing, starting, ready or failed (always exit 0; for tools
#                          deciding between start and restart, as RCAgent's and Coder's app server buttons do)
#   ./dev.sh logs [N]      the last N (default 80) lines of the logs (.dev/prepare.log, server.log, client.log)
#   ./dev.sh check         status's checks, with the Host and Origin of a Coder app; exits non-zero on a failure
#   ./dev.sh check --static  no game: the dev proxy and Coder hosts are configured, the client has no hard-coded
#                          localhost URL, and start returns without waiting (CI runs this)
#   ./dev.sh smoke         a headless browser loads the game at 127.0.0.1:4300 and must open the game socket
#
# Template-owned (base-multiplayer-game, template-files.txt): the same in every game. The game's own part is dev.conf.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
cd "$ROOT"

# Mistakes get a sentence and a next step, never a bare bash error: anything unforeseen names the command and line.
# (The top level only. Inside a function a failure still stops dev.sh, as set -e always did. Commands whose non-zero
# exit is their answer, like status's, are dispatched with || exit below; start, stop and restart aren't, so set -e
# keeps applying inside them.)
# shellcheck disable=SC2154
trap 'rc=$?; echo "dev.sh: stopped by an unexpected error (exit $rc) at line $LINENO: $BASH_COMMAND. ./dev.sh logs shows the game'"'"'s logs; ./dev.sh restart starts it over." >&2' ERR

[[ -f "$ROOT/dev.conf" ]] || { echo "dev.sh: this project has no dev.conf (GAME_NAME, ports, dev_server_cmd, dev_client_cmd), so there's nothing to start. See base-multiplayer-game's dev.conf for one." >&2; exit 1; }

# dev.conf: GAME_NAME, GAME_SERVER_PORT, GAME_SOCKET_PATH, dev_server_cmd and dev_client_cmd (both run with DEV_PORT and
# GAME_SERVER_PORT exported); optional dev_prepare (run first, inside the detached server launch: a long one, such as
# generating assets, never holds up ./dev.sh), GAME_SOCKET_QUERY, GAME_HTTP_PATH, DEV_SMOKE_PATH, DEV_WAIT_TIMEOUT
# (wait's default, 120), and for the static check DEV_CLIENT_SRC, DEV_PROXY_CONFIG, DEV_HOSTS_CONFIG and DEV_STATIC_REQUIRE ("<file>:<text>" entries).
# shellcheck source=/dev/null
source "$ROOT/dev.conf" || { echo "dev.sh: dev.conf failed to load (above): fix it, then run ./dev.sh again." >&2; exit 1; }
for need in GAME_NAME GAME_SERVER_PORT GAME_SOCKET_PATH; do
  [[ -n "${!need:-}" ]] || { echo "dev.sh: dev.conf sets no $need." >&2; exit 1; }
done

DEV_PORT="${DEV_PORT:-4300}"
export DEV_PORT GAME_SERVER_PORT
GAME_SOCKET_QUERY="${GAME_SOCKET_QUERY:-}"
GAME_HTTP_PATH="${GAME_HTTP_PATH:-}"
DEV_SMOKE_PATH="${DEV_SMOKE_PATH:-/}"
DEV_WAIT_TIMEOUT="${DEV_WAIT_TIMEOUT:-120}"
[[ -n "${DEV_STATIC_REQUIRE+set}" ]] || DEV_STATIC_REQUIRE=()
# Coder serves a workspace app at <app>--<workspace>--<owner>.<wildcard domain>; the checks send such a Host.
CODER_APP_DOMAIN=coder.preffect-ks.preffect-home.net
STATE="$ROOT/.dev"
AGENT_URL="http://127.0.0.1:${DEV_PORT}"

die() { echo "dev.sh: $*" >&2; exit 1; }

# The tools a command needs, each named with what to do when it's missing.
need_tools() { # <tool>...
  local t missing=()
  for t in "$@"; do command -v "$t" >/dev/null 2>&1 || missing+=("$t"); done
  (( ${#missing[@]} == 0 )) || die "missing ${missing[*]}: install it (the workspace's devcontainer should have it), then run ./dev.sh again"
}

# One start, stop or restart at a time: two at once (Coder's button and RCAgent's, say) would launch two copies that
# fight over the ports. The second waits for the first, then finds it running.
take_lock() {
  mkdir -p "$STATE"
  exec 9> "$STATE/.lock"
  if ! flock -n 9; then
    echo "dev.sh: another ./dev.sh start, stop or restart is running; waiting for it (up to 2 minutes)..."
    flock -w 120 9 || die "the other ./dev.sh hasn't finished after 2 minutes; find the other one with: pgrep -af dev.sh"
  fi
}

# The pids listening on a port.
port_pids() { # <port>
  if command -v lsof >/dev/null 2>&1; then lsof -t -iTCP:"$1" -sTCP:LISTEN 2>/dev/null || true
  elif command -v ss >/dev/null 2>&1; then ss -ltnpH "sport = :$1" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 || true
  fi
}

# A port held by this project's own leftover (a dev server started by hand, or one from before .dev/ was cleared): its
# working directory is inside this project, so it's stopped and the start goes on. Anything else is left alone.
free_own_port() { # <port>
  local pid cwd ours=()
  for pid in $(port_pids "$1" | sort -u); do
    cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null)" || continue
    [[ "$cwd" == "$ROOT" || "$cwd" == "$ROOT/"* ]] || continue
    echo "  port $1 was held by a leftover of this project (pid $pid, in ${cwd#"$ROOT"/}); stopping it"
    kill -TERM "$pid" 2>/dev/null || true
    ours+=("$pid")
  done
  (( ${#ours[@]} )) || return 0
  for _ in $(seq 25); do listening "$1" || return 0; sleep 0.2; done
  # Only the ones found to be ours; anything else on the port is named by the start, not killed.
  for pid in "${ours[@]}"; do kill -KILL "$pid" 2>/dev/null || true; done
  sleep 0.5
}

coder_host() {
  if [[ -n "${DEV_URL:-}" ]]; then
    local host="${DEV_URL#*://}"
    echo "${host%%/*}"
  else
    echo "dev--workspace--owner.${CODER_APP_DOMAIN}"
  fi
}

# A pid file holds "<pid> <id>": the process group dev.sh started and the DEV_SH_ID it launched it with. A live pid
# alone proves nothing: .dev/ outlives a workspace restart, and pids are reused after one. So the group counts as ours
# only while its leader, or a process left in its group, still carries that DEV_SH_ID in its environment.
running() { # <name>
  local file="$STATE/$1.pid" pid="" id="" p
  [[ -f "$file" ]] || return 1
  read -r pid id < "$file" || true
  [[ "$pid" =~ ^[0-9]+$ && -n "$id" ]] || return 1
  for p in "$pid" $(pgrep -g "$pid" 2>/dev/null); do
    { tr '\0' '\n' < "/proc/$p/environ"; } 2>/dev/null | grep -qxF "DEV_SH_ID=$id" && return 0
  done
  return 1
}

group_of() { # <name>
  local pid _
  read -r pid _ < "$STATE/$1.pid"
  echo "$pid"
}

require_running() {
  if ! running client || ! running server; then die "not running; start it with ./dev.sh"; fi
}

listening() { # <port>
  (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

# Who holds a port, for the message when it isn't us.
holder() { # <port>
  local pids
  pids="$(lsof -t -iTCP:"$1" -sTCP:LISTEN 2>/dev/null | head -3 | tr '\n' ' ')" || true
  if [[ -n "$pids" ]]; then
    # shellcheck disable=SC2086
    ps -o pid=,args= -p ${pids// /,} 2>/dev/null | cut -c1-120
  else
    echo "an unknown process"
  fi
}

http_code() { # <url> [host]
  local host="${2:-}"
  local args=(-s -o /dev/null -w '%{http_code}' --max-time 10)
  [[ -n "$host" ]] && args+=(-H "Host: $host")
  curl "${args[@]}" "$1" 2>/dev/null || echo 000
}

# A WebSocket upgrade through the dev server, as the browser on the Coder app sends it: 101 means the dev server
# proxied it and the game server accepted it.
ws_upgrade() { # <host>
  node "$ROOT/scripts/dev-check.mjs" ws "127.0.0.1" "$DEV_PORT" "${GAME_SOCKET_PATH}${GAME_SOCKET_QUERY}" "$1"
}

print_urls() {
  echo "  Agent (in this workspace): ${AGENT_URL}${DEV_SMOKE_PATH}"
  if [[ -n "${DEV_URL:-}" ]]; then
    echo "  Owner: ${DEV_URL}  (the workspace's \"Play game\" button in Coder)"
  else
    echo "  Owner: the workspace's \"Play game\" button in Coder (on this machine: ${AGENT_URL})"
  fi
  echo "  Logs:  .dev/prepare.log  .dev/server.log  .dev/client.log   (./dev.sh logs)"
  echo "  Stop:  ./dev.sh stop"
}

# The live checks: the page under a Coder host, the server's HTTP through 4300, the socket through 4300.
live_checks() {
  local host failed=0 code
  host="$(coder_host)"
  code="$(http_code "$AGENT_URL/" "$host")"
  if [[ "$code" == 200 ]]; then echo "  ok    page on :$DEV_PORT for Host $host"
  else echo "  FAIL  page on :$DEV_PORT for Host $host answered $code (allowedHosts?)"; failed=1; fi
  if [[ -n "$GAME_HTTP_PATH" ]]; then
    code="$(http_code "$AGENT_URL$GAME_HTTP_PATH" "$host")"
    if [[ "$code" =~ ^2 ]]; then echo "  ok    game server HTTP through :$DEV_PORT ($GAME_HTTP_PATH: $code)"
    else echo "  FAIL  game server HTTP through :$DEV_PORT ($GAME_HTTP_PATH answered $code)"; failed=1; fi
  fi
  if ws_upgrade "$host"; then echo "  ok    game socket through :$DEV_PORT ($GAME_SOCKET_PATH, Origin https://$host)"
  else echo "  FAIL  game socket through :$DEV_PORT ($GAME_SOCKET_PATH)"; failed=1; fi
  return "$failed"
}

do_stop() {
  local name pid any=false
  for name in client server; do
    if running "$name"; then
      pid="$(group_of "$name")"
      kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
      for _ in $(seq 50); do running "$name" || break; sleep 0.2; done
      if running "$name"; then kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true; fi
      echo "  stopped the $name (process group $pid)"
      any=true
    fi
    rm -f "$STATE/$name.pid"
  done
  $any || echo "  $GAME_NAME was not running (from dev.sh)."
}

launch() { # <name>
  local id
  id="$ROOT:$1:$(date +%s%N):$RANDOM"
  mkdir -p "$STATE"
  : > "$STATE/$1.log"
  # setsid: its own session and process group, which stop kills whole; nohup and the redirections: it outlives the
  # shell, the terminal and the agent's tool call that started it. It runs this script's own __run, so no path or
  # command is ever parsed as shell code here.
  # 9>&-: the lock stays with this ./dev.sh, not with the server it leaves running.
  DEV_SH_ID="$id" setsid nohup "$ROOT/dev.sh" __run "$1" >> "$STATE/$1.log" 2>&1 < /dev/null 9>&- &
  echo "$! $id" > "$STATE/$1.pid"
  # Until the child has exec'd, its environment is still this shell's: wait for the id to show.
  for _ in $(seq 40); do running "$1" && return 0; sleep 0.05; done
}

# Inside a launched group. The server's runs dev_prepare first (its output in .dev/prepare.log), the client's waits
# for it; either way the start that launched them has long returned.
run_launched() { # <name>
  if declare -F dev_prepare >/dev/null; then
    if [[ "$1" == server ]]; then
      echo "dev.sh: dev_prepare (.dev/prepare.log)"
      if ! (dev_prepare) > "$STATE/prepare.log" 2>&1 < /dev/null; then
        touch "$STATE/prepare.failed"
        echo "dev.sh: dev_prepare failed; the end of .dev/prepare.log:"
        tail -n 20 "$STATE/prepare.log"
        exit 1
      fi
      touch "$STATE/prepared"
    else
      until [[ -e "$STATE/prepared" ]]; do
        [[ -e "$STATE/prepare.failed" ]] && { echo "dev.sh: dev_prepare failed, so the client doesn't start"; exit 1; }
        sleep 1
      done
    fi
  fi
  # The commands run as they would from a plain shell, not under this script's strict mode.
  set +euo pipefail
  if [[ "$1" == server ]]; then dev_server_cmd; else dev_client_cmd; fi
}

# stopped (nothing dev.sh started), failed (a part exited, or dev_prepare failed), preparing, starting, or ready (the
# page answers on the dev port and the server listens).
state() {
  if [[ ! -f "$STATE/server.pid" && ! -f "$STATE/client.pid" ]]; then echo stopped; return; fi
  if [[ -e "$STATE/prepare.failed" ]] || ! running server || ! running client; then echo failed; return; fi
  if declare -F dev_prepare >/dev/null && [[ ! -e "$STATE/prepared" ]]; then echo preparing; return; fi
  if listening "$GAME_SERVER_PORT" && [[ "$(http_code "$AGENT_URL/")" == 200 ]]; then echo ready; else echo starting; fi
}

# What went wrong: the part that's gone, and the end of its log.
explain_failure() {
  local name
  if [[ -e "$STATE/prepare.failed" ]]; then
    echo "dev.sh: dev_prepare failed. The end of .dev/prepare.log:" >&2
    tail -n 30 "$STATE/prepare.log" >&2
    return
  fi
  for name in server client; do
    if ! running "$name"; then
      echo "dev.sh: the $name exited. The end of .dev/$name.log:" >&2
      tail -n 30 "$STATE/$name.log" >&2
    fi
  done
}

do_start() {
  case "$(state)" in
    ready)
      echo "$GAME_NAME is already running and ready."
      print_urls
      return 0 ;;
    preparing | starting)
      echo "$GAME_NAME is still starting ($(state)): ./dev.sh status shows when it's ready, ./dev.sh wait waits for it."
      print_urls
      return 0 ;;
    failed)
      echo "==> $GAME_NAME had failed (a part exited); starting it over"
      explain_failure 2>&1 | sed 's/^/    /'
      do_stop >/dev/null ;;
  esac
  local port
  for port in "$DEV_PORT" "$GAME_SERVER_PORT"; do
    listening "$port" && free_own_port "$port"
    if listening "$port"; then
      die "port $port is taken by something dev.sh didn't start: $(holder "$port")
  Stop that first (another ./run.sh or dev server?), or pick another client port with DEV_PORT=<port> ./dev.sh"
    fi
  done
  mkdir -p "$STATE"
  rm -f "$STATE/prepared" "$STATE/prepare.failed"
  : > "$STATE/prepare.log"
  launch server
  launch client
  # A moment to catch a part that dies at once (a bad command, a missing dependency), then hand the shell back.
  for _ in $(seq 6); do
    [[ "$(state)" == failed ]] && { explain_failure; do_stop >/dev/null; exit 1; }
    sleep 0.5
  done
  echo "==> $GAME_NAME is starting (game server on :$GAME_SERVER_PORT, client on :$DEV_PORT), detached."
  echo "    ./dev.sh status shows when it's ready; ./dev.sh wait waits for it (only if you need it ready now)."
  print_urls
}

do_wait() { # [seconds]
  local limit="${1:-$DEV_WAIT_TIMEOUT}" st
  [[ "$(state)" == stopped ]] && die "not running, so there's nothing to wait for; start it with ./dev.sh (or ./dev.sh start, then ./dev.sh wait)"
  [[ "$limit" =~ ^[0-9]+$ ]] || die "wait takes a number of seconds, not '$limit'"
  local deadline=$((SECONDS + limit))
  while :; do
    st="$(state)"
    case "$st" in
      ready) break ;;
      stopped) die "not running; start it with ./dev.sh" ;;
      failed) explain_failure; exit 1 ;;
    esac
    if (( SECONDS >= deadline )); then
      echo "dev.sh: still $st after ${limit}s; it keeps starting in the background (./dev.sh status, ./dev.sh wait)." >&2
      do_logs 15 >&2
      exit 1
    fi
    sleep 1
  done
  echo "$GAME_NAME is ready. Checking the one origin:"
  if ! live_checks; then
    echo "dev.sh: ready, but a check failed (above). ./dev.sh logs" >&2
    print_urls
    exit 1
  fi
  print_urls
}

do_status() {
  local st name
  st="$(state)"
  case "$st" in
    stopped)
      echo "  stopped"
      listening "$DEV_PORT" && echo "  (port $DEV_PORT is held by: $(holder "$DEV_PORT"))"
      echo "  Start it: ./dev.sh"
      return 1 ;;
    failed)
      echo "  failed"
      explain_failure 2>&1 | sed 's/^/  /'
      echo "  Start it over: ./dev.sh"
      return 1 ;;
  esac
  for name in server client; do echo "  $name: running (process group $(group_of "$name"))"; done
  if [[ "$st" != ready ]]; then
    echo "  $st: not ready yet (./dev.sh logs shows where it is; ./dev.sh wait waits for it)"
    print_urls
    return 0
  fi
  echo "  ready"
  local failed=0
  live_checks || failed=1
  print_urls
  return "$failed"
}

do_logs() { # [N]
  local lines="${1:-80}" name
  [[ "$lines" =~ ^[0-9]+$ ]] || die "logs takes a number of lines, not '$lines' (./dev.sh logs 200)"
  for name in prepare server client; do
    [[ "$name" == prepare ]] && ! declare -F dev_prepare >/dev/null && continue
    echo "===== .dev/$name.log ====="
    tail -n "$lines" "$STATE/$name.log" 2>/dev/null || echo "(none yet)"
  done
}

free_port() {
  local port
  while :; do port=$((20000 + RANDOM % 20000)); listening "$port" || { echo "$port"; return; }; done
}

start_returns_at_once() {
  local dir began took ok=0
  dir="$(mktemp -d)"
  cp "$ROOT/dev.sh" "$dir/dev.sh"
  cat > "$dir/dev.conf" <<CONF
GAME_NAME="dev.sh self-test"
GAME_SERVER_PORT=$(free_port)
GAME_SOCKET_PATH=/ws
dev_prepare() { sleep 30; }
dev_server_cmd() { exec sleep 60; }
dev_client_cmd() { exec sleep 60; }
CONF
  began=$SECONDS
  DEV_PORT="$(free_port)" timeout 20 "$dir/dev.sh" start > "$dir/out" 2>&1 || ok=1
  took=$((SECONDS - began))
  (( took <= 10 )) || ok=1
  (( ok == 0 )) || sed 's/^/          /' "$dir/out"
  DEV_PORT=1 "$dir/dev.sh" stop > /dev/null 2>&1 || true
  rm -rf "$dir"
  return "$ok"
}

# CI's check, no processes: catches a dev setup that stops proxying the server through the dev port, drops Coder's
# hosts, or a client that hard-codes a localhost URL (which can't work through the Coder app's https origin).
static_check() {
  local failed=0
  for var in GAME_NAME GAME_SERVER_PORT GAME_SOCKET_PATH DEV_CLIENT_SRC DEV_PROXY_CONFIG DEV_HOSTS_CONFIG; do
    [[ -n "${!var:-}" ]] || { echo "  FAIL  dev.conf sets no $var"; failed=1; }
  done
  declare -F dev_server_cmd >/dev/null || { echo "  FAIL  dev.conf has no dev_server_cmd"; failed=1; }
  declare -F dev_client_cmd >/dev/null || { echo "  FAIL  dev.conf has no dev_client_cmd"; failed=1; }
  (( failed )) && return 1
  if declare -f dev_client_cmd | grep -q 'DEV_PORT'; then echo "  ok    the client serves on \$DEV_PORT"
  else echo "  FAIL  dev_client_cmd doesn't serve on \$DEV_PORT"; failed=1; fi
  # The proxy names the socket path's first segment (/ws) and forwards WebSockets. (The server's HTTP is checked live.)
  local stem
  stem="/$(cut -d/ -f2 <<<"/${GAME_SOCKET_PATH#/}")"
  if grep -qF -- "'$stem" "$DEV_PROXY_CONFIG" || grep -qF -- "\"$stem" "$DEV_PROXY_CONFIG" || grep -qF -- "^$stem" "$DEV_PROXY_CONFIG"; then
    echo "  ok    $DEV_PROXY_CONFIG proxies $stem"
  else echo "  FAIL  $DEV_PROXY_CONFIG doesn't proxy $stem to the game server"; failed=1; fi
  if grep -qE '"?ws"?[[:space:]]*:[[:space:]]*true' "$DEV_PROXY_CONFIG"; then echo "  ok    $DEV_PROXY_CONFIG forwards WebSockets (ws: true)"
  else echo "  FAIL  $DEV_PROXY_CONFIG forwards no WebSocket (ws: true)"; failed=1; fi
  if grep -qF ".${CODER_APP_DOMAIN}" "$DEV_HOSTS_CONFIG"; then echo "  ok    $DEV_HOSTS_CONFIG allows Coder's app hosts (.${CODER_APP_DOMAIN})"
  else echo "  FAIL  $DEV_HOSTS_CONFIG doesn't allow .${CODER_APP_DOMAIN} (allowedHosts)"; failed=1; fi
  if grep -qE '"?allowedHosts"?[[:space:]]*:[[:space:]]*true' "$DEV_HOSTS_CONFIG"; then
    echo "  FAIL  $DEV_HOSTS_CONFIG sets allowedHosts: true (any Host); list the hosts instead"; failed=1
  fi
  # What else this game's one origin rests on, as dev.conf names it: "<file>:<text that must be in it>".
  local need
  for need in "${DEV_STATIC_REQUIRE[@]}"; do
    if grep -qF -- "${need#*:}" "${need%%:*}" 2>/dev/null; then echo "  ok    ${need%%:*} has ${need#*:}"
    else echo "  FAIL  ${need%%:*} lacks ${need#*:} (dev.conf DEV_STATIC_REQUIRE)"; failed=1; fi
  done
  # start must hand the shell back at once, whatever dev.conf does: run this dev.sh on a stand-in game whose
  # dev_prepare takes 30 s, and time it.
  if start_returns_at_once; then echo "  ok    ./dev.sh start returns at once (a 30 s dev_prepare runs detached)"
  else echo "  FAIL  ./dev.sh start waited for the game (it must launch detached and return in seconds)"; failed=1; fi
  # A URL to localhost in the client's shipped code. Tests are exempt; a line that must keep one says dev-check: allow.
  local hits
  hits="$(grep -rnE '(https?|wss?)://(localhost|127\.0\.0\.1|0\.0\.0\.0)|(localhost|127\.0\.0\.1):[0-9]{2,5}' \
    --include='*.ts' --include='*.tsx' --include='*.js' --include='*.mjs' --include='*.html' "$DEV_CLIENT_SRC" \
    | grep -vE '\.(spec|test)\.[a-z]+:|/(tests?|__tests__|e2e)/|dev-check: allow' || true)"
  if [[ -z "$hits" ]]; then echo "  ok    no hard-coded localhost URL in $DEV_CLIENT_SRC"
  else echo "  FAIL  hard-coded localhost URLs in the client (use the page's own origin, location.host):"; printf '          %s\n' "${hits//$'\n'/$'\n'          }"; failed=1; fi
  return "$failed"
}

cmd="${1:-start}"
# Commands that take nothing more say so, rather than quietly ignoring a typo like "./dev.sh start fast".
case "$cmd" in
  start | stop | restart | status | state | smoke) (( $# <= 1 )) || die "'$cmd' takes no arguments (got: ${*:2}); ./dev.sh help lists the commands" ;;
esac
case "$cmd" in
  start | restart) need_tools setsid nohup pgrep curl flock ;;
  stop) need_tools pgrep flock ;;
esac
case "$cmd" in
  start) take_lock; do_start ;;
  stop) take_lock; echo "==> Stopping $GAME_NAME"; do_stop ;;
  restart)
    take_lock
    # Restarting what isn't running is a start.
    if [[ "$(state)" == stopped ]]; then echo "$GAME_NAME wasn't running, so this starts it."; else echo "==> Stopping $GAME_NAME"; do_stop; fi
    do_start ;;
  wait) do_wait "${2:-}" || exit $? ;;
  __run) run_launched "$2" || exit $? ;;
  status) echo "$GAME_NAME:"; do_status || exit $? ;;
  state) state ;;
  logs) do_logs "${2:-}" || exit $? ;;
  check)
    if [[ "${2:-}" == "--static" ]]; then
      echo "dev.sh static check ($GAME_NAME):"; static_check || exit $?
    else
      echo "dev.sh check ($GAME_NAME):"
      require_running
      live_checks || exit $?
    fi
    ;;
  smoke)
    require_running
    node "$ROOT/scripts/dev-check.mjs" smoke "${AGENT_URL}${DEV_SMOKE_PATH}" "$GAME_SOCKET_PATH" || exit $?
    ;;
  -h | --help | help) sed -n '2,/^# Template-owned/p' "$0" | sed 's/^# \{0,1\}//' ;;
  *)
    hint=""
    case "$cmd" in
      run | up | serve | dev) hint=" Did you mean ./dev.sh start?" ;;
      down | kill | halt) hint=" Did you mean ./dev.sh stop?" ;;
      reload | reboot) hint=" Did you mean ./dev.sh restart?" ;;
      log) hint=" Did you mean ./dev.sh logs?" ;;
    esac
    die "unknown command '$cmd'.${hint} The commands: start, stop, restart, status, state, wait, logs, check, smoke (./dev.sh help explains each)" ;;
esac
