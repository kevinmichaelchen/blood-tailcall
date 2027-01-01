# Blood and what the tests need, for scripts/linux.sh.
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates clang curl git lld lsof openssl python3 unzip && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL --retry 3 -o /tmp/blood.tar.gz https://github.com/anomalyco/blood/releases/download/v0.0.28/blood-0.0.28-linux-arm64.tar.gz \
 && echo "657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce  /tmp/blood.tar.gz" | sha256sum -c - \
 && mkdir -p /opt/blood && tar -xzf /tmp/blood.tar.gz -C /opt/blood && rm /tmp/blood.tar.gz \
 && ln -s "$(find /opt/blood -type f -name blood | head -1)" /usr/local/bin/blood && blood --version
RUN curl -fsSL --retry 3 -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-aarch64.zip \
 && unzip -q /tmp/bun.zip -d /opt && ln -s /opt/bun-linux-aarch64/bun /usr/local/bin/bun && rm /tmp/bun.zip && bun --version
