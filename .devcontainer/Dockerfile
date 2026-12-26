# The Codespace's machine (D78): Node 22 (.nvmrc), Chromium, psql, Compose and buildx.
# The features of devcontainer.json add Docker, gh and the web desktop.
# Pinned by digest, because the Docker feature runs it privileged: move tag and digest
# together, by hand.
FROM mcr.microsoft.com/devcontainers/javascript-node:5.2.7-22-trixie@sha256:cd275c65a4b27a7790de915909be221d585fe645cf976cb1113b1ea9f62610d3

# No version on purpose: each new Codespace takes Debian's security fixes.
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    chromium chromium-l10n chromium-sandbox postgresql-client \
  && rm -rf /var/lib/apt/lists/*

# Not from the Docker feature: it installs the newest buildx and the newest v2 of Compose.
ADD --chmod=755 --checksum=sha256:dba9d98e1ba5bfe11d88c99b9bd32fc4a0624a30fafe68eea34d61a3e42fd372 \
  https://github.com/docker/compose/releases/download/v2.40.3/docker-compose-linux-x86_64 \
  /usr/local/lib/docker/cli-plugins/docker-compose
ADD --chmod=755 --checksum=sha256:903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4 \
  https://github.com/docker/buildx/releases/download/v0.39.1/buildx-v0.39.1.linux-amd64 \
  /usr/local/lib/docker/cli-plugins/docker-buildx
