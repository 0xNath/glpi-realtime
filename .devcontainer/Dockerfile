# Reproducible Linux development environment for glpi-realtime.
# Includes Rust (>= 1.89), Node 22, PHP 8.4 with phpredis, Composer, and Valkey 9.1
# so contributors on any OS can run `./scripts/test-all.sh` out of the box.

FROM docker.io/valkey/valkey:9.1.5 AS valkey
FROM docker.io/library/node:22.24.0-trixie-slim AS node

FROM docker.io/library/rust:1.100.1-trixie

# Debian Trixie ships PHP 8.4 by default.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        composer \
        curl \
        gettext \
        git \
        php-cli \
        php-curl \
        php-igbinary \
        php-mbstring \
        php-redis \
        php-xml \
        python3 \
        unzip \
    && rm -rf /var/lib/apt/lists/*

# Valkey 9.1 binary (hash field TTLs) — same approach as .github/workflows/ci.yml.
COPY --from=valkey /usr/local/bin/valkey-server /usr/local/bin/valkey-server
COPY --from=valkey /usr/local/bin/valkey-cli /usr/local/bin/valkey-cli

# Node 22 + npm.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

RUN rustup component add clippy rustfmt

# Non-root user so rootless Podman/Docker and scripts/test-deploy.sh work cleanly.
RUN groupadd --gid 1000 dev \
    && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash dev \
    && mkdir -p /home/dev/.cargo \
    && chown -R dev:dev /home/dev

ENV CARGO_HOME=/home/dev/.cargo
USER dev
WORKDIR /workspace
