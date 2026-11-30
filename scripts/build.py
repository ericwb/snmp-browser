#!/usr/bin/env python3
"""Build the Chrome and Firefox extensions from the shared source.

    python3 scripts/build.py                     build/chrome and build/firefox
    python3 scripts/build.py chrome              only one browser
    python3 scripts/build.py --version 1.2.0     stamp a release version
    python3 scripts/build.py --webstore chrome   Chrome without "key" (for the Web Store)

extension/ holds everything both browsers share. Its manifest is split in
three: manifest.base.json, plus manifest.chrome.json or manifest.firefox.json
merged on top. The two differ only in their browser glue:

    Chrome   background.service_worker, "key" (pins the unpacked extension ID)
    Firefox  background.scripts, browser_specific_settings.gecko, protocol_handlers

Only the Python standard library is used, so this runs anywhere the helper does.
"""

import argparse
import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "extension"
TARGETS = ("chrome", "firefox")
VERSION_RE = re.compile(r"^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})$")


def normalize_version(version):
    """'v1.2.3' -> '1.2.3'; reject anything Chrome won't accept."""
    m = VERSION_RE.match(version or "")
    if not m or any(int(p) > 65535 for p in m.groups()):
        raise ValueError("version must be MAJOR.MINOR.PATCH (each 0-65535), optionally prefixed with v: %r" % version)
    return ".".join(str(int(p)) for p in m.groups())


def manifest_for(target, version=None, webstore=False):
    if target not in TARGETS:
        raise ValueError("unknown target %r (expected one of %s)" % (target, ", ".join(TARGETS)))
    manifest = json.loads((SRC / "manifest.base.json").read_text(encoding="utf-8"))
    manifest.update(json.loads((SRC / ("manifest.%s.json" % target)).read_text(encoding="utf-8")))
    if version:
        manifest["version"] = normalize_version(version)
    if webstore:
        manifest.pop("key", None)
    return manifest


def build(target, out, version=None, webstore=False):
    """Write the `target` extension to directory `out`; return its Path."""
    out = Path(out)
    manifest = manifest_for(target, version, webstore)
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(SRC, out, ignore=shutil.ignore_patterns("manifest.*.json", ".DS_Store"))
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("targets", nargs="*", metavar="TARGET", help="chrome and/or firefox (default: both)")
    ap.add_argument("--version", help="release version to stamp into the manifest")
    ap.add_argument("--out", default=str(ROOT / "build"), help="output directory (default: build/)")
    ap.add_argument("--webstore", action="store_true", help="omit the Chrome 'key' (Chrome Web Store upload)")
    args = ap.parse_args(argv)
    bad = [t for t in args.targets if t not in TARGETS]
    if bad:
        ap.error("unknown target(s): %s (expected %s)" % (", ".join(bad), " or ".join(TARGETS)))
    for target in args.targets or TARGETS:
        path = build(target, Path(args.out) / target, args.version, args.webstore)
        print("Built %s extension in %s" % (target, path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
