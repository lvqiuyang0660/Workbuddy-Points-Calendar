#!/bin/bash
# Fetch portable Node.js LTS for macOS (Apple Silicon / Intel) into .node-runtime/node
cd "$(dirname "$0")" || exit 1

MIRRORS="https://nodejs.org/dist/ https://npmmirror.com/mirrors/node/ https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/"

VER=""
for MIRROR in $MIRRORS; do
  VER=$(curl -fsSL --max-time 20 "${MIRROR}index.json" 2>/dev/null \
    | tr '{}' '\n\n' | grep '"lts":' | grep -v '"lts":false' \
    | head -n 1 | grep -o '"version":"[^"]*"' | cut -d'"' -f4)
  if [ -n "$VER" ]; then break; fi
done
if [ -z "$VER" ]; then
  echo "Cannot resolve latest Node.js LTS version." >&2
  exit 1
fi

case "$(uname -m)" in
  arm64|aarch64) NODE_ARCH="arm64" ;;
  x86_64|amd64)  NODE_ARCH="x64" ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

PKG="node-${VER}-darwin-${NODE_ARCH}"
echo "Downloading Node.js ${VER} (${NODE_ARCH}) ..."

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

OK=0
for MIRROR in $MIRRORS; do
  if curl -fL --max-time 300 -o "$TMP/node.tar.gz" "${MIRROR}${VER}/${PKG}.tar.gz" 2>/dev/null; then
    OK=1
    break
  fi
done
if [ "$OK" -ne 1 ]; then
  echo "Download failed from all mirrors." >&2
  exit 1
fi

echo "Extracting..."
tar -xzf "$TMP/node.tar.gz" -C "$TMP" || exit 1
mkdir -p ".node-runtime"
cp "$TMP/${PKG}/bin/node" ".node-runtime/node" || exit 1
chmod +x ".node-runtime/node"
".node-runtime/node" -v >/dev/null 2>&1 || exit 1
echo "Node.js ${VER} ready."
