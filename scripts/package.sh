#!/usr/bin/env bash
# Build release artifacts into dist/:
#
#   snmp-browser-chrome-<ver>.zip           the Chrome extension, in a folder for "Load unpacked"
#                                           (keeps the manifest "key", so the extension ID
#                                           matches the one the helper installer allows)
#   snmp-browser-chrome-<ver>-webstore.zip  the same without "key", for Chrome Web Store upload
#   snmp-browser-firefox-<ver>.xpi          the Firefox add-on, unsigned (the release workflow can
#                                           also have it signed on addons.mozilla.org)
#   snmp-browser-helper-<ver>.tar.gz        native helper + installers (macOS/Linux)
#   snmp-browser-helper-<ver>.zip           the same, for Windows
#   get-helper.sh / get-helper.ps1          one-command helper install (downloads the
#                                           helper bundle of this same version)
#   *.sha256                                checksums
#
# Usage: scripts/package.sh [VERSION]
#
# Versions come from release tags: the release workflow passes the tag (v1.2.3
# or 1.2.3). Without an argument, the tag on HEAD is used if there is one,
# otherwise 0.0.0 (a development build). The version is stamped into staged
# copies of the manifests and the helper; the source tree is never modified
# and always says 0.0.0.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="${1:-}"
VERSION="${VERSION#v}"
if [[ -z "$VERSION" ]]; then
  VERSION="$(git describe --tags --exact-match 2>/dev/null || echo 0.0.0)"
  VERSION="${VERSION#v}"
fi
# build.py rejects anything that isn't MAJOR.MINOR.PATCH with parts 0-65535.
python3 -c 'import sys; sys.path.insert(0, "scripts"); import build; build.normalize_version(sys.argv[1])' "$VERSION" \
  || { echo "error: '$VERSION' is not a valid extension version (e.g. 1.2.3)" >&2; exit 1; }

DIST="${DIST:-$ROOT/dist}"
STAGE="$DIST/stage"
rm -rf "$STAGE"
mkdir -p "$STAGE/unpacked"
rm -f "$DIST"/snmp-browser-* "$DIST"/get-helper.*

# Fixed timestamps and file order make the archives reproducible.
stamp() { find "$@" -exec touch -t 198001010000 {} +; }
zip_root() {  # zip_root <dir> <zip>: files at the root of the archive
  (cd "$1" && find . -type f ! -name '.*' | LC_ALL=C sort | sed 's|^\./||' | zip -X -q "$2" -@)
}

# --- extensions ----------------------------------------------------------------
CHROME="snmp-browser-chrome-$VERSION"
FIREFOX="snmp-browser-firefox-$VERSION"
python3 scripts/build.py chrome --version "$VERSION" --out "$STAGE/chrome" >/dev/null
python3 scripts/build.py chrome --version "$VERSION" --out "$STAGE/webstore" --webstore >/dev/null
python3 scripts/build.py firefox --version "$VERSION" --out "$STAGE/firefox" >/dev/null
for d in "$STAGE/chrome/chrome" "$STAGE/webstore/chrome" "$STAGE/firefox/firefox"; do cp LICENSE "$d/"; done
cp -R "$STAGE/chrome/chrome" "$STAGE/unpacked/$CHROME"
stamp "$STAGE"
# Unpacked Chrome build: files inside a snmp-browser-chrome-<ver>/ folder to unzip and load.
(cd "$STAGE/unpacked" && find "$CHROME" -type f ! -name '.*' | LC_ALL=C sort | zip -X -q "$DIST/$CHROME.zip" -@)
# Chrome Web Store build: manifest.json at the root, no "key" (the store assigns the ID).
zip_root "$STAGE/webstore/chrome" "$DIST/$CHROME-webstore.zip"
# Firefox: an .xpi is a zip with manifest.json at the root.
zip_root "$STAGE/firefox/firefox" "$DIST/$FIREFOX.xpi"

# --- helper bundle -----------------------------------------------------------
NAME="snmp-browser-helper-$VERSION"
B="$STAGE/$NAME"
mkdir -p "$B/host"
cp install.sh install.ps1 README.md LICENSE "$B/"
cp host/snmp_browser_host.py host/requirements.txt "$B/host/"
python3 - "$B/host/snmp_browser_host.py" "$VERSION" <<'PY'
import re, sys
path, version = sys.argv[1:]
src = open(path).read()
src, n = re.subn(r'^__version__ = ".*"$', '__version__ = "%s"' % version, src, count=1, flags=re.M)
assert n == 1, "__version__ not found in helper"
open(path, "w").write(src)
PY
chmod 755 "$B/install.sh"
stamp "$B"
tar -C "$STAGE" -czf "$DIST/$NAME.tar.gz" "$NAME"
(cd "$STAGE" && find "$NAME" -type f | LC_ALL=C sort | zip -X -q "$DIST/$NAME.zip" -@)

# --- one-command installers --------------------------------------------------------
for f in get-helper.sh get-helper.ps1; do
  sed "s/@VERSION@/$VERSION/" "scripts/$f" > "$DIST/$f"
  grep -q "\"$VERSION\"" "$DIST/$f" || { echo "error: version not stamped into $f" >&2; exit 1; }
done
chmod 755 "$DIST/get-helper.sh"

# --- checksums -----------------------------------------------------------------
cd "$DIST"
for f in "$CHROME".zip "$CHROME"-webstore.zip "$FIREFOX".xpi "$NAME".tar.gz "$NAME".zip get-helper.sh get-helper.ps1; do
  shasum -a 256 "$f" > "$f.sha256"
done
ls -l "$DIST"/snmp-browser-* "$DIST"/get-helper.*
