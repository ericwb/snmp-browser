#!/bin/sh
# One-command install of the SNMP Browser helper on macOS and Linux:
#
#   curl -fsSL https://github.com/ericwb/snmp-browser/releases/download/v<ver>/get-helper.sh | sh
#
# It downloads the helper bundle from the same release, checks its SHA-256,
# unpacks it into a per-user folder, makes sure a supported Python (3.11+) is
# available, and runs the bundle's install.sh, which registers the helper with
# Firefox, Chrome and other Chromium-based browsers. No admin rights needed.
#
# If no Python 3.11+ is installed, it fetches a private one with uv (a pinned
# release, checked against its SHA-256) into the same folder; the system is
# left alone.
#
# Options (after `sh -s --` when piping):
#   --uninstall   remove the helper and everything this script installed
#
# Environment (mainly for testing):
#   SNMP_BROWSER_DOWNLOAD        base URL to fetch the helper bundle from
#   SNMP_BROWSER_PRIVATE_PYTHON  1 = always use a private Python
#   SNMP_BROWSER_HOME            install folder (default: see below)
set -eu

# Stamped by scripts/package.sh; "latest" means the newest release.
VERSION="@VERSION@"
REPO="ericwb/snmp-browser"
UV_VERSION="0.13.7"
PYTHON_VERSION="3.13"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in
  Darwin) DEFAULT_HOME="$HOME/Library/Application Support/SNMP Browser" ;;
  Linux)  DEFAULT_HOME="${XDG_DATA_HOME:-$HOME/.local/share}/snmp-browser" ;;
  *) die "Unsupported system $(uname -s). On Windows, run get-helper.ps1 in PowerShell." ;;
esac
DEST="${SNMP_BROWSER_HOME:-$DEFAULT_HOME}"

if [ "${1:-}" = "--uninstall" ]; then
  if [ -x "$DEST/helper/install.sh" ]; then "$DEST/helper/install.sh" --uninstall; fi
  rm -rf "$DEST"
  say "Removed the SNMP Browser helper from ${DEST}."
  exit 0
fi

command -v curl >/dev/null || die "curl is required."
fetch() { curl -fsSL --retry 3 -o "$2" "$1" || die "Couldn't download $1"; }
sha256() {
  if command -v shasum >/dev/null; then shasum -a 256 "$1" | cut -d' ' -f1
  else sha256sum "$1" | cut -d' ' -f1; fi
}

# --- which release --------------------------------------------------------------
case "$VERSION" in
  @*|latest|"")
    # Not stamped (run from a source checkout): use the newest release.
    url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")" \
      || die "Couldn't find the latest release."
    VERSION="${url##*/}"
    VERSION="${VERSION#v}" ;;
esac
BASE="${SNMP_BROWSER_DOWNLOAD:-https://github.com/$REPO/releases/download/v$VERSION}"
NAME="snmp-browser-helper-$VERSION"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

# --- helper bundle ------------------------------------------------------------
say "Downloading the SNMP Browser helper ${VERSION}..."
fetch "$BASE/$NAME.tar.gz" "$TMP/$NAME.tar.gz"
fetch "$BASE/$NAME.tar.gz.sha256" "$TMP/$NAME.tar.gz.sha256"
want="$(cut -d' ' -f1 < "$TMP/$NAME.tar.gz.sha256")"
[ "$(sha256 "$TMP/$NAME.tar.gz")" = "$want" ] || die "Checksum mismatch for $NAME.tar.gz; not installing."
tar -xzf "$TMP/$NAME.tar.gz" -C "$TMP"

mkdir -p "$DEST"
rm -rf "$DEST/helper.new"
mv "$TMP/$NAME" "$DEST/helper.new"
rm -rf "$DEST/helper"
mv "$DEST/helper.new" "$DEST/helper"

# --- Python -------------------------------------------------------------------
supported() {
  "$1" -c 'import sys; sys.exit(not (sys.version_info[0] == 3 and sys.version_info[1] >= 11))' 2>/dev/null
}

PYTHON=""
if [ "${SNMP_BROWSER_PRIVATE_PYTHON:-0}" != "1" ]; then
  for p in python3.15 python3.14 python3.13 python3.12 python3.11 python3; do
    if command -v "$p" >/dev/null && supported "$(command -v "$p")"; then
      PYTHON="$(command -v "$p")"; break
    fi
  done
fi

if [ -z "$PYTHON" ]; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64)   UV_TARGET=aarch64-apple-darwin;      UV_SHA=81b811b57e4624df7ed3aac148e0359100d9962f3d9dce00aec533dc2e086731 ;;
    Darwin-x86_64)  UV_TARGET=x86_64-apple-darwin;       UV_SHA=20c47e4c1f630b8abaff8c291fa9b9aa300fef92c4fbff95adf198b55287cda7 ;;
    Linux-x86_64)   UV_TARGET=x86_64-unknown-linux-gnu;  UV_SHA=c5221ff41b7892bfc223543883600125f6a47fe845093e0f5bdff4f359196d83 ;;
    Linux-aarch64)  UV_TARGET=aarch64-unknown-linux-gnu; UV_SHA=71279f8d3c67241e807b9d8db872d1bf541579fb9f08b7d1eb1682196d1e57dc ;;
    *) die "No Python 3.11+ found, and no private Python is available for $(uname -s) $(uname -m). Install Python 3.11 or newer and run this again." ;;
  esac
  say "No Python 3.11+ found; installing a private Python ${PYTHON_VERSION} into ${DEST}..."
  fetch "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$UV_TARGET.tar.gz" "$TMP/uv.tar.gz"
  [ "$(sha256 "$TMP/uv.tar.gz")" = "$UV_SHA" ] || die "Checksum mismatch for uv $UV_VERSION; not installing."
  tar -xzf "$TMP/uv.tar.gz" -C "$TMP"
  mkdir -p "$DEST/uv"
  cp "$TMP/uv-$UV_TARGET/uv" "$DEST/uv/uv"
  chmod 755 "$DEST/uv/uv"
  export UV_PYTHON_INSTALL_DIR="$DEST/python" UV_NO_CONFIG=1
  "$DEST/uv/uv" python install --quiet "$PYTHON_VERSION" || die "Installing a private Python failed."
  PYTHON="$("$DEST/uv/uv" python find --managed-python "$PYTHON_VERSION")" || die "Couldn't find the private Python."
fi

# --- install & register -------------------------------------------------------------
PYTHON="$PYTHON" SNMP_BROWSER_VIA_GET_HELPER=1 "$DEST/helper/install.sh"
say ""
say "The SNMP Browser helper ${VERSION} is installed. Go back to SNMP Browser: it notices by itself."
