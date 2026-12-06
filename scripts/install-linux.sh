#!/usr/bin/env bash
# Install THECAST-AI for the current user (no root, no FUSE required).
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$HOME/.local/opt/thecast-ai"
BIN_DIR="$HOME/.local/bin"
ICON_DIR="$HOME/.local/share/icons/hicolor/512x512/apps"
DESKTOP_DIR="$HOME/.local/share/applications"

SOURCE="${1:-}"
if [ -z "$SOURCE" ]; then
  if [ -d "$HERE/dist/linux-unpacked" ]; then SOURCE="$HERE/dist/linux-unpacked"; fi
fi
if [ -z "$SOURCE" ] || [ ! -e "$SOURCE" ]; then
  echo "THECAST-AI build not found." >&2
  echo "Run: npm run dist:linux" >&2
  exit 1
fi

mkdir -p "$APP_DIR" "$BIN_DIR" "$ICON_DIR" "$DESKTOP_DIR"
install -m 644 "$HERE/build/icon.png" "$ICON_DIR/thecast-ai.png"

if [ -d "$SOURCE" ]; then
  rm -rf "$APP_DIR/app"
  cp -a "$SOURCE" "$APP_DIR/app"
  EXEC_PATH="$APP_DIR/app/thecast-ai"
elif [ "${SOURCE##*.}" = "AppImage" ]; then
  install -m 755 "$SOURCE" "$APP_DIR/THECAST-AI.AppImage"
  EXEC_PATH="$APP_DIR/THECAST-AI.AppImage"
else
  echo "Unsupported source: $SOURCE" >&2
  exit 1
fi

printf '%s\n' '#!/usr/bin/env bash' "exec \"$EXEC_PATH\" \"\$@\"" > "$BIN_DIR/thecast-ai"
chmod 755 "$BIN_DIR/thecast-ai"

cat > "$DESKTOP_DIR/thecast-ai.desktop" <<ENTRY
[Desktop Entry]
Version=1.0
Type=Application
Name=THECAST-AI
GenericName=AI Desktop Client
Comment=DeepSeek Harness 데스크톱 앱
Exec=$EXEC_PATH %U
Icon=thecast-ai
Terminal=false
Categories=Development;Utility;
StartupWMClass=thecast-ai
StartupNotify=true
ENTRY

if command -v update-desktop-database >/dev/null; then update-desktop-database "$DESKTOP_DIR" >/dev/null 2>&1 || true; fi
if command -v gtk-update-icon-cache >/dev/null; then gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" >/dev/null 2>&1 || true; fi

echo "Installed THECAST-AI"
echo "  app      : $APP_DIR"
echo "  launcher : $BIN_DIR/thecast-ai"
echo "  menu     : $DESKTOP_DIR/thecast-ai.desktop"