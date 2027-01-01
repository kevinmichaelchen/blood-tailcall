#!/usr/bin/env bash
# Builds and tests the server on Linux arm64, in Docker. The binary ends up in dist/linux-arm64.
# It reads a copy of the files that git knows, so nothing in this folder changes but dist.
set -euo pipefail
cd "$(dirname "$0")/.."
docker build -q -t blood-tailcall-build -f scripts/linux.Dockerfile scripts >/dev/null
mkdir -p dist/linux-arm64
git ls-files -z --cached --others --exclude-standard |
  COPYFILE_DISABLE=1 tar --no-xattrs --null -T - -cf - |
  docker run --rm -i -v blood-tailcall-cache:/root/.cache -v "$PWD/dist/linux-arm64:/out" blood-tailcall-build \
    bash -c 'mkdir /src && cd /src && tar -xf - && scripts/check.sh && cp blood-tailcall /out/'
ls -l dist/linux-arm64
