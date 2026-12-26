# The Codespace's machine (D78): Node 22 (.nvmrc), Chromium and psql. The features
# of devcontainer.json add Docker, gh and the web desktop.
# Pinned by digest, because it runs privileged: move tag and digest together, by hand.
FROM mcr.microsoft.com/devcontainers/javascript-node:5.2.7-22-trixie@sha256:cd275c65a4b27a7790de915909be221d585fe645cf976cb1113b1ea9f62610d3

# No version on purpose: each new Codespace takes Debian's security fixes.
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    chromium chromium-l10n chromium-sandbox postgresql-client \
  && rm -rf /var/lib/apt/lists/*
