#!/usr/bin/env bash
# Installs the SNMP Browser native helper for Firefox, Chrome and other
# Chromium-based browsers (Chromium, Edge, Brave, Vivaldi) on macOS and Linux.
#
#   ./install.sh                                  install / update
#   ./install.sh --extension-id <id> [...]        also allow another Chrome extension ID
#                                                 (e.g. the Chrome Web Store build)
#   ./install.sh --firefox-id <id> [...]          also allow another Firefox add-on ID
#   ./install.sh --uninstall
#
# It is also what the one-command install (scripts/get-helper.sh) runs after
# unpacking a release's helper bundle; PYTHON=<path> picks the interpreter.
#
# It creates a private Python virtualenv in host/.venv, installs pysnmp into
# it, and registers host/snmp_browser_host with each installed browser via a
# native messaging manifest in your home directory. No root access is needed.
set -euo pipefail

NAME="snmp_browser_host"
# ID of the unpacked Chrome extension, fixed by the "key" in
# extension/manifest.chrome.json, and the Firefox add-on ID from
# extension/manifest.firefox.json.
EXT_IDS=("embjmimnijhhceoppbnloegdjeokpdib")
FIREFOX_IDS=("snmp-browser@ericwb.github.io")
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$ROOT/host"
VENV="$HOST_DIR/.venv"
LAUNCHER="$HOST_DIR/$NAME"

UNINSTALL=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --uninstall) UNINSTALL=1 ;;
    --extension-id)
      [[ $# -ge 2 && "$2" =~ ^[a-p]{32}$ ]] || { echo "--extension-id needs a 32-letter Chrome extension ID (a-p)." >&2; exit 1; }
      EXT_IDS+=("$2"); shift ;;
    --firefox-id)
      [[ $# -ge 2 && ( "$2" =~ ^[A-Za-z0-9._+-]*@[A-Za-z0-9._-]+$ || "$2" =~ ^\{[0-9a-fA-F-]{36}\}$ ) ]] \
        || { echo "--firefox-id needs a Firefox add-on ID (name@domain or {GUID})." >&2; exit 1; }
      FIREFOX_IDS+=("$2"); shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done

# Each Chromium-based browser reads native messaging manifests from its own
# per-user directory: <browser config dir>/NativeMessagingHosts. Firefox has
# one directory for all its profiles.
case "$(uname -s)" in
  Darwin)
    BASE="$HOME/Library/Application Support"
    BROWSERS=("Google/Chrome" "Google/Chrome Beta" "Google/Chrome Canary" "Chromium"
              "Microsoft Edge" "BraveSoftware/Brave-Browser" "Vivaldi")
    FIREFOX_DIR="$HOME/Library/Application Support/Mozilla/NativeMessagingHosts" ;;
  Linux)
    BASE="${XDG_CONFIG_HOME:-$HOME/.config}"
    BROWSERS=("google-chrome" "google-chrome-beta" "google-chrome-unstable" "chromium"
              "microsoft-edge" "BraveSoftware/Brave-Browser" "vivaldi")
    FIREFOX_DIR="$HOME/.mozilla/native-messaging-hosts" ;;
  *) echo "Unsupported OS: $(uname -s). On Windows run install.ps1." >&2; exit 1 ;;
esac

if [[ $UNINSTALL == 1 ]]; then
  for b in "${BROWSERS[@]}"; do
    m="$BASE/$b/NativeMessagingHosts/$NAME.json"
    [[ -f "$m" ]] && rm -f "$m" && echo "Removed $m"
  done
  m="$FIREFOX_DIR/$NAME.json"
  [[ -f "$m" ]] && rm -f "$m" && echo "Removed $m"
  rm -f "$LAUNCHER"
  rm -rf "$VENV"
  echo "Removed the helper's launcher and virtualenv."
  exit 0
fi

# Always register with Firefox and Chrome (a manifest for a browser that isn't
# installed is harmless, and it works once that browser is), plus every other
# Chromium-based browser that has a profile directory.
CHROME_TARGETS=("$BASE/${BROWSERS[0]}/NativeMessagingHosts")
for b in "${BROWSERS[@]:1}"; do
  if [[ -d "$BASE/$b" ]]; then CHROME_TARGETS+=("$BASE/$b/NativeMessagingHosts"); fi
done

# Oldest Python release that is still supported upstream (3.10 reached
# end-of-life on 2026-10-01). Bump this as releases age out:
# https://devguide.python.org/versions/
MIN_MINOR=11

supported() {
  "$1" -c "import sys; sys.exit(not (sys.version_info[0] == 3 and sys.version_info[1] >= $MIN_MINOR))" 2>/dev/null
}

PYTHON="${PYTHON:-}"
if [[ -n "$PYTHON" ]]; then
  supported "$PYTHON" || { echo "$PYTHON is older than Python 3.$MIN_MINOR (end-of-life). Install a supported Python." >&2; exit 1; }
else
  # Prefer the newest installed release.
  for p in python3.15 python3.14 python3.13 python3.12 python3.11 python3 python; do
    if command -v "$p" >/dev/null && supported "$p"; then
      PYTHON="$(command -v "$p")"; break
    fi
  done
fi
[[ -n "$PYTHON" ]] || {
  echo "Python 3.$MIN_MINOR or newer is required; older releases are end-of-life." >&2
  echo "Install a current Python (e.g. 'brew install python' or python.org), or set PYTHON=/path/to/python3." >&2
  exit 1
}

echo "Using $("$PYTHON" --version) at $PYTHON"
"$PYTHON" -m venv "$VENV"
"$VENV/bin/python" -m pip install --quiet --disable-pip-version-check -r "$HOST_DIR/requirements.txt"

# The browser starts the helper with a minimal environment, so the launcher
# uses absolute paths and runs Python isolated from the user's site/env settings.
cat > "$LAUNCHER" <<SH
#!/bin/sh
exec "$VENV/bin/python" -I "$HOST_DIR/snmp_browser_host.py" "\$@"
SH
chmod 755 "$LAUNCHER"

write_manifest() {  # write_manifest <file> chrome|firefox <ids...>
  "$VENV/bin/python" - "$@" "$LAUNCHER" <<'PY'
import json, sys
path, kind, *ids, launcher = sys.argv[1:]
ids = list(dict.fromkeys(ids))
manifest = {
    "name": "snmp_browser_host",
    "description": "SNMP Browser native helper",
    "path": launcher,
    "type": "stdio",
}
if kind == "chrome":
    manifest["allowed_origins"] = ["chrome-extension://%s/" % i for i in ids]
else:
    manifest["allowed_extensions"] = ids
with open(path, "w") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")
PY
}

for dir in "${CHROME_TARGETS[@]}"; do
  mkdir -p "$dir"
  write_manifest "$dir/$NAME.json" chrome "${EXT_IDS[@]}"
  echo "Registered $dir/$NAME.json"
done
mkdir -p "$FIREFOX_DIR"
write_manifest "$FIREFOX_DIR/$NAME.json" firefox "${FIREFOX_IDS[@]}"
echo "Registered $FIREFOX_DIR/$NAME.json"

# Smoke test: send a "hello" message through the launcher, passing the
# caller origin as its first argument as Chrome does.
"$VENV/bin/python" - "$LAUNCHER" "chrome-extension://${EXT_IDS[0]}/" <<'PY'
import json, struct, subprocess, sys
msg = json.dumps({"id": 1, "op": "hello"}).encode()
out = subprocess.run(sys.argv[1:], input=struct.pack("@I", len(msg)) + msg,
                     capture_output=True, timeout=60).stdout
(n,) = struct.unpack("@I", out[:4])
reply = json.loads(out[4:4 + n])
assert reply["ok"], reply
print("Helper OK: pysnmp %s on Python %s" % (reply["result"]["pysnmp"], reply["result"]["python"]))
PY

echo "Allowed Chrome extension IDs: ${EXT_IDS[*]}"
echo "Allowed Firefox add-on IDs:   ${FIREFOX_IDS[*]}"
# get-helper.sh prints its own closing message.
[[ -z "${SNMP_BROWSER_VIA_GET_HELPER:-}" ]] || exit 0
echo
if [[ -f "$ROOT/scripts/build.py" ]]; then
  "$VENV/bin/python" "$ROOT/scripts/build.py" >/dev/null
  echo "Built the extensions in $ROOT/build. Next, load one:"
  echo "  Chrome:  chrome://extensions -> Developer mode -> Load unpacked -> $ROOT/build/chrome"
  echo "  Firefox: about:debugging#/runtime/this-firefox -> Load Temporary Add-on -> $ROOT/build/firefox/manifest.json"
else
  echo "Next: install the SNMP Browser extension from the same release:"
  echo "  Firefox: open snmp-browser-firefox-<version>-signed.xpi in Firefox"
  echo "  Chrome:  unzip snmp-browser-chrome-<version>.zip, then chrome://extensions -> Developer mode -> Load unpacked"
fi
