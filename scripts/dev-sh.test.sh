#!/usr/bin/env bash
# dev.sh copes with mistakes: each one gets a sentence and a next step, never a bare bash error, and nothing is started
# twice. Runs dev.sh in a throwaway project whose "game" is two small listeners. CI: dev-check.yml.
set -uo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="$(mktemp -d)"
fails=0
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
SERVER_PORT="$(free_port)"
export DEV_PORT
DEV_PORT="$(free_port)"
cleanup() { (cd "$dir" && ./dev.sh stop >/dev/null 2>&1); pkill -f "$dir/listen.py" 2>/dev/null; rm -rf "$dir"; }
trap cleanup EXIT

cp "$SRC/dev.sh" "$dir/dev.sh"
cat > "$dir/listen.py" <<'PY'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self): self.send_response(200); self.end_headers(); self.wfile.write(b"ok")
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
cat > "$dir/dev.conf" <<CONF
GAME_NAME="dev.sh test"
GAME_SERVER_PORT=$SERVER_PORT
GAME_SOCKET_PATH=/ws
dev_server_cmd() { exec python3 "$dir/listen.py" "\$GAME_SERVER_PORT"; }
dev_client_cmd() { exec python3 "$dir/listen.py" "\$DEV_PORT"; }
CONF
cd "$dir" || exit 1

# expect <description> <want exit: 0|nonzero> <text the output must have> -- <command...>
expect() {
  local what="$1" want="$2" text="$3" out rc
  shift 4
  out="$("$@" 2>&1)"; rc=$?
  local ok=true
  if [[ "$want" == 0 ]]; then (( rc == 0 )) || ok=false; else (( rc != 0 )) || ok=false; fi
  [[ "$out" == *"$text"* ]] || ok=false
  [[ "$out" == *"unexpected error"* || "$out" == *"line "*": "*"command not found"* ]] && ok=false
  if $ok; then echo "ok    $what"; else echo "FAIL  $what (exit $rc):"; printf '        %s\n' "${out//$'\n'/$'\n'        }"; fails=$((fails + 1)); fi
}
wait_ready() { for _ in $(seq 50); do [[ "$(./dev.sh state)" == ready ]] && return 0; sleep 0.2; done; return 1; }

expect "a typo gets a suggestion" nonzero "Did you mean ./dev.sh start?" -- ./dev.sh run
expect "an unknown command lists the commands" nonzero "The commands: start, stop" -- ./dev.sh frobnicate
expect "start takes no arguments" nonzero "takes no arguments" -- ./dev.sh start fast
expect "logs wants a number" nonzero "takes a number of lines" -- ./dev.sh logs lots
expect "status while stopped says so, exit 1" nonzero "stopped" -- ./dev.sh status
expect "state while stopped" 0 "stopped" -- ./dev.sh state
expect "stop while stopped is fine" 0 "was not running" -- ./dev.sh stop
expect "wait while stopped says to start it" nonzero "nothing to wait for" -- ./dev.sh wait 1
expect "restart while stopped starts it" 0 "wasn't running, so this starts it" -- ./dev.sh restart
wait_ready || { echo "FAIL  the test game didn't become ready"; fails=$((fails + 1)); }
expect "state is one word, no checks" 0 "ready" -- ./dev.sh state
expect "start while running says so" 0 "already running" -- ./dev.sh start
expect "restart while running restarts" 0 "Stopping" -- ./dev.sh restart
wait_ready
./dev.sh stop >/dev/null

# Two starts at once: one launches, the other waits for it and finds it running; one copy of each listener.
./dev.sh start > a.out 2>&1 & ./dev.sh start > b.out 2>&1; wait
n="$(pgrep -fc "$dir/listen.py $SERVER_PORT")"
if [[ "$n" == 1 ]] && grep -q "is starting" a.out b.out && ! grep -q "port .* is taken" a.out b.out; then echo "ok    two starts at once launch one copy"
else echo "FAIL  two starts at once: $n server copies"; sed 's/^/        /' a.out b.out; fails=$((fails + 1)); fi
wait_ready
# The lock isn't held by the running server: a stop right away doesn't wait.
expect "stop doesn't wait on the running server" 0 "stopped the server" -- timeout 10 ./dev.sh stop

# A leftover of this project on the port (a server started by hand) is stopped, and the start goes on.
python3 "$dir/listen.py" "$DEV_PORT" & sleep 0.5
expect "a leftover of this project on the port is stopped" 0 "leftover of this project" -- ./dev.sh start
./dev.sh stop >/dev/null
# Something else on the port is left alone, and named.
(cd / && exec python3 "$dir/listen.py" "$DEV_PORT") & other=$!; sleep 0.5
expect "another program on the port is named, not stopped" nonzero "taken by something dev.sh didn't start" -- ./dev.sh start
kill "$other" 2>/dev/null

# No dev.conf, or a broken one.
mv dev.conf dev.conf.keep
expect "no dev.conf says what it is" nonzero "has no dev.conf" -- ./dev.sh
printf 'GAME_NAME=x\n' > dev.conf
expect "a dev.conf missing a setting names it" nonzero "dev.conf sets no GAME_SERVER_PORT" -- ./dev.sh
mv dev.conf.keep dev.conf

if (( fails == 0 )); then echo "dev.sh copes with every mistake tried."; else echo "$fails failed."; exit 1; fi
