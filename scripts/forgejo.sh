#!/usr/bin/env bash
# This repo's issues and pull requests on Forgejo (forgejo.preffect-ks.preffect-home.net), where it lives since its move
# from GitHub (preffect-home#602). GitHub is only a backup copy: never push there, and its issues are off. What `gh`
# did here, through Forgejo's API:
#   scripts/forgejo.sh issue view N                 title, state, labels and body
#   scripts/forgejo.sh issue list [open|closed]     number, title and status, newest first
#   scripts/forgejo.sh issue create TITLE [BODY]    prints the new issue's number and link; status Todo
#   scripts/forgejo.sh issue comment N TEXT
#   scripts/forgejo.sh issue close N TEXT           comments TEXT (the commit and the evidence), closes it, status Done
#   scripts/forgejo.sh status N todo|in-progress|requires-human-action|done   the board's status, as a status/* label
#   scripts/forgejo.sh pr create TITLE [BODY]       a pull request from the current branch into main
#   scripts/forgejo.sh pr view N                    state, head commit, its statuses and whether it can merge
#   scripts/forgejo.sh pr review N COMMIT SUMMARY   the REVIEWER only: agent-review passed on COMMIT (the PR's head)
#   scripts/forgejo.sh pr merge N                   merges it at its head now if main's required checks pass there,
#                                                   else once they do (preffect-home#720)
#   scripts/forgejo.sh api METHOD PATH [JSON]       anything else: /api/v1 + PATH, e.g. GET /repos/preffect/base-multiplayer-game
# The token: in a Coder workspace, a fresh one from Coder's Forgejo link on each call (`coder external-auth
# access-token forgejo`, short-lived, refreshed by Coder); elsewhere FORGEJO_TOKEN. It's sent as a header from a file
# that only this process reads, never on a command line, and never printed.
set -euo pipefail

FORGEJO_URL="${FORGEJO_URL:-https://forgejo.preffect-ks.preffect-home.net}"
REPO="${FORGEJO_REPO:-preffect/base-multiplayer-game}"
STATUSES=(todo in-progress requires-human-action "done")

die() { echo "forgejo.sh: $*" >&2; exit 1; }
token() {
  if [[ -n "${FORGEJO_TOKEN:-}" ]]; then printf '%s' "$FORGEJO_TOKEN"
  elif command -v coder >/dev/null && [[ -n "${CODER_AGENT_URL:-}" ]]; then
    coder external-auth access-token forgejo \
      || die "link Forgejo in Coder first (Account, External authentication), then run this again"
  else die "no token: set FORGEJO_TOKEN, or run this in a Coder workspace with Forgejo linked"
  fi
}
# The token's header file, readable by this user alone, made here so every call, in a subshell or not, writes the same
# one, and removed however the script ends.
header="$(umask 077 && mktemp)"
trap 'rm -f "$header"' EXIT
api() {
  local method="$1" path="$2" body="${3:-}" secret
  secret="$(token)" || exit 1
  printf 'Authorization: token %s\n' "$secret" >"$header"
  local args=(--silent --show-error --fail-with-body --max-time 60 --header "@$header" --header 'Accept: application/json'
    --request "$method")
  [[ -z "$body" ]] || args+=(--header 'Content-Type: application/json' --data-binary "$body")
  curl "${args[@]}" "$FORGEJO_URL/api/v1$path"
}
number() { [[ "$1" =~ ^[0-9]+$ ]] || die "$1 isn't an issue number"; }
label_id() {
  api GET "/repos/$REPO/labels?limit=100" | jq --exit-status --arg name "status/$1" '.[] | select(.name == $name) | .id' \
    || die "the repo has no status/$1 label: make the four status/* labels (exclusive) in its Labels settings"
}
set_status() {
  local issue="$1" status="$2" id other
  printf '%s\n' "${STATUSES[@]}" | grep --quiet --line-regexp --fixed-strings -- "$status" \
    || die "status is one of ${STATUSES[*]}, not $status"
  id="$(label_id "$status")"
  # status/* labels are exclusive, so adding one drops the others; this removes them anyway, should one not be.
  for other in $(api GET "/repos/$REPO/issues/$issue/labels" | jq --raw-output '.[] | select(.name | startswith("status/")) | .id'); do
    [[ "$other" == "$id" ]] || api DELETE "/repos/$REPO/issues/$issue/labels/$other" >/dev/null
  done
  api POST "/repos/$REPO/issues/$issue/labels" "$(jq --null-input --argjson id "$id" '{labels: [$id]}')" >/dev/null
  echo "#$issue: $status"
}

case "${1:-} ${2:-}" in
  "issue view")
    number "${3:-}"
    api GET "/repos/$REPO/issues/$3" | jq --raw-output '"#\(.number) \(.title) [\(.state)] \([.labels[].name] | join(", "))\n\(.html_url)\n\n\(.body)"'
    ;;
  "issue list")
    api GET "/repos/$REPO/issues?type=issues&state=${3:-open}&limit=50" \
      | jq --raw-output '.[] | "#\(.number)\t\([.labels[].name | select(startswith("status/"))] | join(","))\t\(.title)"'
    ;;
  "issue create")
    [[ -n "${3:-}" ]] || die "issue create needs a title"
    created="$(api POST "/repos/$REPO/issues" "$(jq --null-input --arg title "$3" --arg body "${4:-}" '{title: $title, body: $body}')")"
    issue="$(jq --raw-output .number <<<"$created")"
    echo "#$issue $(jq --raw-output .html_url <<<"$created")"
    set_status "$issue" todo
    ;;
  "issue comment")
    number "${3:-}"; [[ -n "${4:-}" ]] || die "issue comment needs the text"
    api POST "/repos/$REPO/issues/$3/comments" "$(jq --null-input --arg body "$4" '{body: $body}')" | jq --raw-output .html_url
    ;;
  "issue close")
    number "${3:-}"; [[ -n "${4:-}" ]] || die "issue close needs the comment: the commit and the evidence"
    api POST "/repos/$REPO/issues/$3/comments" "$(jq --null-input --arg body "$4" '{body: $body}')" >/dev/null
    set_status "$3" "done"
    api PATCH "/repos/$REPO/issues/$3" '{"state":"closed"}' | jq --raw-output '"#\(.number) closed: \(.html_url)"'
    ;;
  "status "*)
    number "${2:-}"; set_status "$2" "${3:-}"
    ;;
  "pr create")
    [[ -n "${3:-}" ]] || die "pr create needs a title"
    branch="$(git rev-parse --abbrev-ref HEAD)"
    [[ "$branch" != main && "$branch" != HEAD ]] || die "check out the pull request's branch first, and push it"
    api POST "/repos/$REPO/pulls" "$(jq --null-input --arg title "$3" --arg body "${4:-}" --arg head "$branch" \
      '{title: $title, body: $body, head: $head, base: "main"}')" | jq --raw-output '"#\(.number) \(.html_url)"'
    ;;
  "pr view")
    number "${3:-}"
    pr="$(api GET "/repos/$REPO/pulls/$3")"
    head="$(jq --raw-output .head.sha <<<"$pr")"
    jq --raw-output '"#\(.number) \(.title) [\(.state)\(if .merged then ", merged" else "" end)] \(.head.ref) -> \(.base.ref)\n\(.html_url)\nhead \(.head.sha), mergeable \(.mergeable)"' <<<"$pr"
    api GET "/repos/$REPO/commits/$head/status" | jq --raw-output '.statuses[]? | "  \(.context): \(.status) \(.description // "")"'
    ;;
  "pr review")
    # Forgejo's version of preffect-home's tools/mark_reviewed.sh. Forgejo won't let a PR's author approve it, and the
    # reviewer signs in as the same person, so a review is the commit status agent-review, which main's protection
    # requires. Run by the separate reviewer agent once its review of exactly COMMIT passes, never by the PR's author.
    # A push after it leaves the new head without the status, so it needs a review of its own.
    number "${3:-}"
    [[ "${4:-}" =~ ^[0-9a-f]{7,40}$ && -n "${5:-}" ]] || die "pr review N COMMIT SUMMARY: the reviewed commit and what the review found"
    head_of() { api GET "/repos/$REPO/pulls/$1" | jq --raw-output '"\(.state) \(.head.sha)"'; }
    read -r state head < <(head_of "$3")
    [[ "$state" == open ]] || die "#$3 is $state, not open"
    [[ "$head" == "$4"* ]] || die "#$3's head is $head, not the reviewed $4: review the new commit"
    url="$(api POST "/repos/$REPO/issues/$3/comments" "$(jq --null-input --arg body "**Agent review passed** on $head.

$5" '{body: $body}')" | jq --raw-output .html_url)"
    # A status's description holds 140 characters at most here too; the comment has the rest.
    description="$5"
    (( ${#description} <= 140 )) || description="${description:0:137}..."
    api POST "/repos/$REPO/statuses/$head" "$(jq --null-input --arg description "$description" --arg url "$url" \
      '{state: "success", context: "agent-review", description: $description, target_url: $url}')" >/dev/null
    echo "agent-review passed on $head: $url"
    read -r _ now < <(head_of "$3")
    [[ "$now" == "$head" ]] || die "#$3 moved on to $now meanwhile: review that commit too"
    ;;
  "pr merge")
    # At the head it reads, so a push in between makes Forgejo refuse rather than merge unreviewed code. Forgejo v15's
    # merge_when_checks_succeed always only schedules (201), and a scheduled merge fires only on a commit status that
    # arrives after it, so a PR whose required checks already passed would wait forever (preffect-home#720). So it schedules first,
    # then tries the merge now: main's protection refuses that until every required context passes on the head, and
    # then the schedule stands, to fire on the last check's status; a check that lands in between fires it too.
    number "${3:-}"
    pr="$3"
    head="$(api GET "/repos/$REPO/pulls/$pr" | jq --raw-output .head.sha)"
    # merge_call JSON: POSTs the merge, setting code and said. Forgejo answers "Please try again later" while it rechecks
    # the PR after a push or a status: wait that out.
    merge_call() {
      local attempt answer secret
      for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
        secret="$(token)" || exit 1
        printf 'Authorization: token %s\n' "$secret" >"$header"
        answer="$(mktemp)"
        code="$(curl --silent --show-error --max-time 60 --header "@$header" --header 'Accept: application/json' \
          --header 'Content-Type: application/json' --data-binary "$1" --output "$answer" --write-out '%{http_code}' \
          "$FORGEJO_URL/api/v1/repos/$REPO/pulls/$pr/merge")" || code=000
        said="$(cat "$answer")"; rm -f "$answer"
        [[ "$said" == *"try again later"* && "$attempt" != 12 ]] || return 0
        sleep 5
      done
    }
    merged() { [[ "$(api GET "/repos/$REPO/pulls/$pr" | jq --raw-output .merged)" == true ]]; }
    merge_call "$(jq --null-input --arg head "$head" \
      '{Do: "merge", head_commit_id: $head, merge_when_checks_succeed: true, delete_branch_after_merge: true}')"
    case "$code" in
      200) echo "#$pr merged at $head"; exit 0 ;;
      201|409) ;;  # scheduled now, or already
      *) echo "$said" >&2; die "Forgejo refused to schedule the merge ($code)" ;;
    esac
    merge_call "$(jq --null-input --arg head "$head" '{Do: "merge", head_commit_id: $head, delete_branch_after_merge: true}')"
    if [[ "$code" == 200 ]] || merged; then
      # The schedule's job is done; Forgejo may already have dropped it.
      api DELETE "/repos/$REPO/pulls/$pr/merge" >/dev/null 2>&1 || true
      echo "#$pr merged at $head"; exit 0
    fi
    if [[ "$code" == 405 ]]; then
      echo "#$pr merges at $head once main's required checks pass (scripts/forgejo.sh pr view $pr)"; exit 0
    fi
    echo "$said" >&2
    die "Forgejo refused the merge ($code), though it's scheduled: scripts/forgejo.sh pr view $pr shows which check hasn't passed"
    ;;
  "api "*)
    [[ -n "${3:-}" ]] || die "api METHOD PATH [JSON]"
    api "$2" "$3" "${4:-}"
    ;;
  *)
    sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
