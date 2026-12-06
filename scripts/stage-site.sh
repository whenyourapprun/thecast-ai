#!/usr/bin/env bash
# Copy built artifacts into the download page folder with the names the page expects.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/site/downloads"
mkdir -p "$OUT"
cp -v "$ROOT/dist/THECAST-AI-1.0.0.AppImage" "$OUT/" 2>/dev/null || true
cp -v "$ROOT/dist/thecast-ai_1.0.0_amd64.deb" "$OUT/" 2>/dev/null || true
cp -v "$ROOT/dist/THECAST-AI-Setup-1.0.0.exe" "$OUT/" 2>/dev/null || true
cp -v "$ROOT/dist/THECAST-AI-1.0.0-portable.exe" "$OUT/" 2>/dev/null || true
cp -v "$ROOT/dist/THECAST-AI-1.0.0-win-x64.zip" "$OUT/" 2>/dev/null || true
cp -v "$ROOT/dist/THECAST-AI-1.0.0.dmg" "$OUT/" 2>/dev/null || true
echo "staged into $OUT"
ls -lh "$OUT"
