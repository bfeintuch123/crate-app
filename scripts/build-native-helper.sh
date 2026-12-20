#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$ROOT_DIR/native/crate-helper"
OUT_DIR="$ROOT_DIR/native/bin"
OUT_BIN="$OUT_DIR/crate-helper"

mkdir -p "$OUT_DIR"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/crate-helper-build.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

compile_slice() {
  local target="$1"
  local slice_out="$2"
  /usr/bin/swiftc \
    -O \
    -whole-module-optimization \
    -parse-as-library \
    -target "$target" \
    -lz \
    -framework Foundation \
    -framework CryptoKit \
    -framework CoreText \
    -framework CoreServices \
    "$SRC_DIR/main.swift" \
    "$SRC_DIR/PsdParser.swift" \
    "$SRC_DIR/PdfAiParser.swift" \
    "$SRC_DIR/PackageOps.swift" \
    "$SRC_DIR/WatchOps.swift" \
    "$SRC_DIR/FsEventsOps.swift" \
    "$SRC_DIR/FontOps.swift" \
    -o "$slice_out"
}

compile_slice "arm64-apple-macosx13.0" "$TMP_DIR/crate-helper-arm64"
compile_slice "x86_64-apple-macosx13.0" "$TMP_DIR/crate-helper-x86_64"

/usr/bin/lipo -create \
  "$TMP_DIR/crate-helper-arm64" \
  "$TMP_DIR/crate-helper-x86_64" \
  -output "$OUT_BIN"

chmod 755 "$OUT_BIN"
echo "Built universal $OUT_BIN ($(wc -c < "$OUT_BIN" | tr -d ' ') bytes)"
