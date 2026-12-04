#!/usr/bin/env bash
# Installs or updates Discord Shell on the Windows side, from WSL.
#
#   bash scripts/install.sh                         install, or refresh the app files
#   ELECTRON_VERSION=x.y.z bash scripts/install.sh  move to another Electron release
#
# The runtime is only downloaded when the Electron version changes; otherwise
# this just copies app/ into place, which is safe while the app is running.
set -euo pipefail

ELECTRON_VERSION="${ELECTRON_VERSION:-45.6.1}"
EXE_NAME="discord-shell.exe"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

win_env() { (cd /mnt/c && cmd.exe /c "echo %$1%" 2>/dev/null | tr -d '\r'); }

LOCALAPPDATA_WSL="$(wslpath "$(win_env LOCALAPPDATA)")"
INSTALL_DIR="$LOCALAPPDATA_WSL/Programs/discord-shell"
MARKER="$INSTALL_DIR/.electron-version"

# Guards the rm -rf calls below against a mangled path.
[[ "$INSTALL_DIR" == /mnt/*/Programs/discord-shell ]] || die "unexpected install path: $INSTALL_DIR"

app_running() {
  (cd /mnt/c && tasklist.exe /FI "IMAGENAME eq $EXE_NAME" /NH 2>/dev/null) | grep -qi "$EXE_NAME"
}

install_runtime() {
  local zip="electron-v$ELECTRON_VERSION-win32-x64.zip"
  local base="https://github.com/electron/electron/releases/download/v$ELECTRON_VERSION"
  local staging="$INSTALL_DIR.download"

  if app_running; then die "$EXE_NAME is running; close it before changing the runtime"; fi

  rm -rf "$staging"
  mkdir -p "$staging"
  log "downloading Electron $ELECTRON_VERSION"
  curl -fsSL --retry 3 -o "$staging/$zip" "$base/$zip"
  curl -fsSL --retry 3 -o "$staging/SHASUMS256.txt" "$base/SHASUMS256.txt"
  (cd "$staging" && grep " \*\?$zip\$" SHASUMS256.txt | sha256sum -c -) || die "checksum mismatch for $zip"

  log "extracting to $INSTALL_DIR"
  rm -rf "$INSTALL_DIR"
  mkdir -p "$INSTALL_DIR"
  (cd /mnt/c && tar.exe -xf "$(wslpath -w "$staging/$zip")" -C "$(wslpath -w "$INSTALL_DIR")")
  mv "$INSTALL_DIR/electron.exe" "$INSTALL_DIR/$EXE_NAME"
  printf '%s\n' "$ELECTRON_VERSION" > "$MARKER"
  rm -rf "$staging"
}

# Copies app/ into the runtime, refusing a main.js that does not parse so a
# broken edit never replaces the working copy.
install_app() {
  local staged="$INSTALL_DIR/resources/app.new"
  rm -rf "$staged"
  cp -r "$REPO/app" "$staged"
  if ! (cd /mnt/c && WSLENV="${WSLENV:+$WSLENV:}ELECTRON_RUN_AS_NODE" ELECTRON_RUN_AS_NODE=1 \
      "$INSTALL_DIR/$EXE_NAME" --check "$(wslpath -w "$staged/main.js")"); then
    rm -rf "$staged"
    die "app/main.js does not parse; the installed copy was left unchanged"
  fi
  rm -rf "$INSTALL_DIR/resources/app"
  mv "$staged" "$INSTALL_DIR/resources/app"
  log "app files copied"
}

# Borrows the icon of the Discord client installed on this machine, if there is one.
install_icon() {
  local source="$LOCALAPPDATA_WSL/Discord/app.ico"
  if [[ ! -f "$INSTALL_DIR/icon.ico" && -f "$source" ]]; then
    cp "$source" "$INSTALL_DIR/icon.ico"
    log "icon copied from the installed Discord client"
  fi
}

install_shortcut() {
  (cd /mnt/c && "$INSTALL_DIR/$EXE_NAME" --install-shortcut) \
    || die "Start Menu shortcut not written; see %APPDATA%\\discord-shell\\shell.log"
  log "Start Menu shortcut written"
}

main() {
  if [[ ! -f "$MARKER" || "$(cat "$MARKER")" != "$ELECTRON_VERSION" ]]; then
    install_runtime
  fi
  install_app
  install_icon
  install_shortcut
  log "installed: $(wslpath -w "$INSTALL_DIR/$EXE_NAME")"
}

# scripts/smoke.sh sources this file for its paths and helpers.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main
fi
