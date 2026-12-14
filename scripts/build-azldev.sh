#!/usr/bin/env bash
# Cross-compile pinned microsoft/azure-linux-dev-tools (azldev) for linux/arm64 into .cache/
# and publish a gzip-compressed on-demand artifact + SHA-256 manifest into dist/tools/.
# Temporary workaround until an official azldev RPM is published on packages.microsoft.com.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE="$ROOT/.cache"
DL="$CACHE/downloads"
TOOLS_DIST="$ROOT/dist/tools"
PINS="$ROOT/guest/pins.json"

eval "$(node --input-type=module - "$PINS" <<'JS'
import { readFileSync } from "node:fs";
const pins = JSON.parse(readFileSync(process.argv[2], "utf8"));
const a = pins.azldev;
if (!a) throw new Error("Missing azldev section in guest/pins.json");
const os = process.platform === "darwin" ? "darwin" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "amd64";
const key = `${os}-${arch}`;
const goSha = a.goSha256?.[key];
if (!goSha) throw new Error(`No pinned Go SHA-256 for host ${key}`);
console.log(`AZLDEV_VER=${JSON.stringify(a.version)}`);
console.log(`AZLDEV_URL=${JSON.stringify(a.url)}`);
console.log(`AZLDEV_SHA=${JSON.stringify(a.sha256)}`);
console.log(`AZLDEV_DATE=${JSON.stringify(a.buildDate)}`);
console.log(`GO_VER=${JSON.stringify(a.goVersion)}`);
console.log(`GO_HOST=${JSON.stringify(key)}`);
console.log(`GO_SHA=${JSON.stringify(goSha)}`);
JS
)"

mkdir -p "$DL" "$CACHE/go" "$TOOLS_DIST"

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

OUT="$CACHE/azldev-${AZLDEV_VER}-linux-arm64"
if [ ! -x "$OUT" ]; then
  # 1. Ensure pinned Go toolchain is available in .cache/go/
  GO_DIR="$CACHE/go/go${GO_VER}"
  GO_BIN="$GO_DIR/go/bin/go"
  if [ ! -x "$GO_BIN" ]; then
    GO_TGZ="$DL/go${GO_VER}.${GO_HOST}.tar.gz"
    if [ ! -f "$GO_TGZ" ] || [ "$(sha256_file "$GO_TGZ")" != "$GO_SHA" ]; then
      echo "Downloading Go ${GO_VER} (${GO_HOST})..." >&2
      curl -fsSL "https://go.dev/dl/go${GO_VER}.${GO_HOST}.tar.gz" -o "${GO_TGZ}.tmp"
      GOT="$(sha256_file "${GO_TGZ}.tmp")"
      if [ "$GOT" != "$GO_SHA" ]; then
        rm -f "${GO_TGZ}.tmp"
        echo "Go tarball SHA-256 mismatch: expected $GO_SHA, got $GOT" >&2
        exit 1
      fi
      mv "${GO_TGZ}.tmp" "$GO_TGZ"
    fi
    rm -rf "$GO_DIR"
    mkdir -p "$GO_DIR"
    tar -xzf "$GO_TGZ" -C "$GO_DIR"
  fi

  # 2. Download & SHA-256 verify pinned azure-linux-dev-tools source tarball
  SRC_TGZ="$DL/azure-linux-dev-tools-${AZLDEV_VER}.tar.gz"
  if [ ! -f "$SRC_TGZ" ] || [ "$(sha256_file "$SRC_TGZ")" != "$AZLDEV_SHA" ]; then
    echo "Downloading azure-linux-dev-tools ${AZLDEV_VER}..." >&2
    curl -fsSL "$AZLDEV_URL" -o "${SRC_TGZ}.tmp"
    GOT="$(sha256_file "${SRC_TGZ}.tmp")"
    if [ "$GOT" != "$AZLDEV_SHA" ]; then
      rm -f "${SRC_TGZ}.tmp"
      echo "azldev source SHA-256 mismatch: expected $AZLDEV_SHA, got $GOT" >&2
      exit 1
    fi
    mv "${SRC_TGZ}.tmp" "$SRC_TGZ"
  fi

  # 3. Cross-compile pure-Go linux/arm64 static binary
  WORK="$(mktemp -d "${CACHE}/azldev-build.XXXXXX")"
  trap 'rm -rf "$WORK"' EXIT
  tar -xzf "$SRC_TGZ" -C "$WORK"
  SRC_DIR="$(find "$WORK" -mindepth 1 -maxdepth 1 -type d | head -n 1)"

  echo "Cross-compiling azldev ${AZLDEV_VER} (linux/arm64)..." >&2
  (
    cd "$SRC_DIR"
    export GOROOT="$GO_DIR/go"
    export GOPATH="$CACHE/go/gopath"
    export GOMODCACHE="$CACHE/go/modcache"
    export GOCACHE="$CACHE/go/buildcache"
    export GOTOOLCHAIN=local
    export CGO_ENABLED=0
    export GOOS=linux
    export GOARCH=arm64
    "$GO_BIN" build \
      -trimpath \
      -buildvcs=false \
      -ldflags="-s -w -X 'go.szostok.io/version.version=${AZLDEV_VER}' -X 'go.szostok.io/version.buildDate=${AZLDEV_DATE}'" \
      -o "${OUT}.tmp" \
      ./cmd/azldev
  )
  chmod 0755 "${OUT}.tmp"
  mv "${OUT}.tmp" "$OUT"
fi

# 4. Compress deterministically (gzip -9 -n) into dist/tools/ and emit tools.json
GZ_NAME="azldev-${AZLDEV_VER}-linux-arm64.gz"
GZ_PATH="$TOOLS_DIST/$GZ_NAME"
if [ ! -f "$GZ_PATH" ] || [ "$OUT" -nt "$GZ_PATH" ]; then
  gzip -9 -n -c "$OUT" > "${GZ_PATH}.tmp"
  mv "${GZ_PATH}.tmp" "$GZ_PATH"
fi

node --input-type=module - "$OUT" "$GZ_PATH" "$TOOLS_DIST/tools.json" "$AZLDEV_VER" <<'JS'
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const [, , binPath, gzPath, manifestPath, version] = process.argv;
const sha256 = createHash("sha256").update(readFileSync(binPath)).digest("hex");
const gzSha256 = createHash("sha256").update(readFileSync(gzPath)).digest("hex");
const file = path.basename(gzPath);
const hashedFile = `azldev-${version}-${gzSha256.slice(0, 16)}-linux-arm64.gz`;
const manifest = {
  tools: {
    azldev: {
      version,
      file,
      hashedFile,
      size: statSync(binPath).size,
      compressedSize: statSync(gzPath).size,
      sha256,
      gzSha256,
      installPath: "/usr/local/bin/azldev",
    },
  },
};
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
JS

echo "$TOOLS_DIST/tools.json"
