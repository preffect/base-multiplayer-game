# The cluster's standard dev image, preffect/dev-base (preffect-home's images/dev-base): Node 24, pnpm 10, gh, Claude
# Code, python3, jq, ripgrep, tmux, ImageMagick, ffmpeg, rsvg-convert and DejaVu fonts, Google Chrome (CHROME_BIN, which
# ./dev.sh smoke drives headless) and Playwright's Chromium with @playwright/mcp (the playwright MCP). A Coder workspace
# pulls it through its registry sidecar at localhost:5000, so the build downloads nothing. Outside Coder there's no
# registry at localhost:5000: dev-container.sh builds dev-base from a preffect-home checkout and passes it as DEVBASE.
# To take a newer dev-base, put the digest its main build prints (preffect-home's dev-base workflow) here.
ARG DEVBASE=localhost:5000/preffect/dev-base@sha256:b428414fb832a806d7aeb288ea7c6254571d8c08bb9d1c50359fe4625c1f99a0
FROM ${DEVBASE}

# dev-base runs as uid 1000 with no sudo. This build, and postCreateCommand in a Coder workspace, run as root, as before.
USER root

# git trusts the template checkout dev-container.sh mounts (dev-base already trusts /workspace, sends git@github.com:
# remotes over HTTPS and uses gh as git's credential helper).
RUN git config --system --add safe.directory /base-multiplayer-game # KEEP_TEMPLATE_NAME

# Copy tmux config
COPY .tmux.conf /tmp/.tmux.conf
RUN cp /tmp/.tmux.conf /root/.tmux.conf && \
    for user_home in /home/vscode /home/node; do \
      if [ -d "$user_home" ]; then \
        cp /tmp/.tmux.conf "$user_home/.tmux.conf" && \
        chown "$(stat -c '%U:%G' "$user_home")" "$user_home/.tmux.conf"; \
      fi; \
    done && \
    rm /tmp/.tmux.conf
