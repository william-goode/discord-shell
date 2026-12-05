#!/usr/bin/env bash
# Launches the shell against Discord's login page with a throwaway profile and
# checks the plumbing (see scripts/smoke.js). Needs the runtime installed by
# scripts/install.sh. A window appears for about 30 seconds; leave the mouse
# off it while it runs.
#
# It tests the files in this repo, not the installed copy, and runs them on its
# own copy of the runtime, so it is safe while the installed app is open.
#
# Prints result.json; window.png and the state-*.png and corner-*.png pictures
# of the four collapse states land beside it. Exit 0 means every check passed.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/install.sh"

[[ -f "$INSTALL_DIR/$EXE_NAME" ]] || die "runtime missing; run scripts/install.sh first"

STAGE="$(wslpath "$(win_env TEMP)")/discord-shell-smoke"
[[ "$STAGE" == /mnt/*/discord-shell-smoke ]] || die "unexpected staging path: $STAGE"

rm -rf "$STAGE"
mkdir -p "$STAGE/scripts"
cp -r "$REPO/app" "$STAGE/app"
cp "$REPO/scripts/smoke.js" "$STAGE/scripts/smoke.js"

# Electron runs a script named on the command line only when no app is
# installed beside it, so the runtime is copied without resources\app.
copied=0
(cd /mnt/c && robocopy.exe "$(wslpath -w "$INSTALL_DIR")" "$(wslpath -w "$STAGE/runtime")" /E \
  /XD "$(wslpath -w "$INSTALL_DIR/resources/app")" /NFL /NDL /NJH /NJS /NP >/dev/null) || copied=$?
(( copied < 8 )) || die "runtime copy failed (robocopy exit $copied)"

# Whatever happens, no test window stays on screen and the runtime copy goes.
cleanup() {
  (cd /mnt/c && powershell.exe -NoProfile -NonInteractive -Command \
    'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "*\discord-shell-smoke\runtime\*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }' \
    >/dev/null 2>&1) || true
  rm -rf "$STAGE/runtime" || true
}
trap cleanup EXIT

status=0
(cd /mnt/c && "$STAGE/runtime/$EXE_NAME" "$(wslpath -w "$STAGE/scripts/smoke.js")") || status=$?
cat "$STAGE/out/result.json" 2>/dev/null || die "no result written (exit $status)"
printf '\n'
log "exit $status; screenshots in $(wslpath -w "$STAGE/out")"
exit "$status"
