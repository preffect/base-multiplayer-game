#!/usr/bin/env bash
set -euo pipefail
# ---------------------------------------------------------------------------
# post-create.sh — one-time container setup shared by devcontainer.json (VS Code, Coder's envbuilder) and
# dev-container.sh (CLI). Runs INSIDE the container: as the vscode user from dev-container.sh and VS Code, as root
# in a Coder workspace (before it hands the checkout to vscode). Needs no sudo: dev-base has none.
#
#   * git trusts the workspace and pushes over HTTPS with gh as the credential helper: the image sets that up
#     (dev-base, and .devcontainer/Dockerfile for the template mount)
#   * git identity, when the container has none: GIT_AUTHOR_NAME/EMAIL if set, else the host's gh account
#     (dev-base's preffect-git-identity, into the user's own git config)
#   * pnpm install, then build the shared package, which typecheck and test need first
# ---------------------------------------------------------------------------
# The checkout is wherever this script is: /workspace from dev-container.sh and VS Code, /workspaces/<repo> in Coder.
workspace="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Identity: a failed lookup only skips it, so pnpm install still runs.
preffect-git-identity || true
cd "$workspace"
pnpm install
pnpm build:shared
