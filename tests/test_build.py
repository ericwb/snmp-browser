"""The per-browser manifests (scripts/build.py), release packaging and installer scripts."""

import json
import os
import shutil
import subprocess
import sys
import zipfile

import pytest

import build


def manifest(path):
    return json.loads((path / "manifest.json").read_text())


def test_chrome_manifest(built):
    m = manifest(built["chrome"])
    assert m["manifest_version"] == 3
    assert m["background"] == {"service_worker": "background.js"}
    assert m["key"] and m["minimum_chrome_version"]
    assert "browser_specific_settings" not in m and "protocol_handlers" not in m
    assert set(m["permissions"]) == {"nativeMessaging", "storage"}
    assert m["omnibox"] == {"keyword": "snmp"}


def test_firefox_manifest(built):
    m = manifest(built["firefox"])
    assert m["background"] == {"scripts": ["background.js"]}
    gecko = m["browser_specific_settings"]["gecko"]
    assert gecko["id"] == "snmp-browser@ericwb.github.io"
    assert gecko["data_collection_permissions"] == {"required": ["none"]}
    assert m["protocol_handlers"][0]["protocol"] == "ext+snmp"
    assert "key" not in m and "minimum_chrome_version" not in m


@pytest.mark.parametrize("target", build.TARGETS)
def test_build_contents(built, target):
    out = built[target]
    names = {p.name for p in out.iterdir()}
    assert {"manifest.json", "browser.html", "browser.js", "native.js", "smi.js", "snmp-util.js",
            "background.js", "browser.css", "icons", "mibs"} <= names
    assert not any(n.startswith("manifest.") and n != "manifest.json" for n in names)
    m = manifest(out)
    for path in list(m["icons"].values()) + list(m["action"]["default_icon"].values()):
        assert (out / path).is_file()


def test_webstore_and_version(tmp_path):
    out = build.build("chrome", tmp_path / "c", version="v1.2.3", webstore=True)
    m = manifest(out)
    assert m["version"] == "1.2.3" and "key" not in m


@pytest.mark.parametrize("bad", ["1.2", "1.2.3-rc1", "70000.0.0", "x"])
def test_bad_versions(bad):
    with pytest.raises(ValueError):
        build.normalize_version(bad)


def test_unknown_target(tmp_path):
    with pytest.raises(ValueError):
        build.build("edge", tmp_path / "e")


ROOT = build.ROOT


@pytest.mark.parametrize("script", ["install.sh", "install.ps1", "scripts/get-helper.sh", "scripts/get-helper.ps1",
                                    "scripts/package.sh", "scripts/build.py"])
def test_scripts_are_ascii(script):
    """macOS /bin/sh (bash 3.2) misreads non-ASCII text after a variable name in
    a UTF-8 locale ("$VERSION..." -> unbound variable), and Windows PowerShell 5.1
    reads BOM-less scripts as ANSI. Keep the installers plain ASCII."""
    data = (ROOT / script).read_bytes()
    bad = [(n, line) for n, line in enumerate(data.splitlines(), 1) if any(b > 127 for b in line)]
    assert not bad, bad[:3]


@pytest.mark.skipif(sys.platform == "win32" or not shutil.which("zip"), reason="package.sh needs bash and zip")
def test_package_stamps_version_everywhere(tmp_path):
    env = dict(os.environ, DIST=str(tmp_path))
    subprocess.run(["bash", str(ROOT / "scripts" / "package.sh"), "v1.2.3"], check=True, capture_output=True, env=env)
    names = {p.name for p in tmp_path.iterdir()}
    for f in ["snmp-browser-chrome-1.2.3.zip", "snmp-browser-chrome-1.2.3-webstore.zip",
              "snmp-browser-firefox-1.2.3.xpi", "snmp-browser-helper-1.2.3.tar.gz", "snmp-browser-helper-1.2.3.zip",
              "get-helper.sh", "get-helper.ps1"]:
        assert f in names and f + ".sha256" in names, f
    with zipfile.ZipFile(tmp_path / "snmp-browser-firefox-1.2.3.xpi") as z:
        m = json.loads(z.read("manifest.json"))
        assert m["version"] == "1.2.3" and m["browser_specific_settings"]["gecko"]["id"]
    # The one-command installers fetch this same version; the source stays unstamped.
    assert 'VERSION="1.2.3"' in (tmp_path / "get-helper.sh").read_text()
    assert '$Version = "1.2.3"' in (tmp_path / "get-helper.ps1").read_text()
    assert "@VERSION@" in (ROOT / "scripts" / "get-helper.sh").read_text()
    helper = (tmp_path / "stage" / "snmp-browser-helper-1.2.3" / "host" / "snmp_browser_host.py").read_text()
    assert '__version__ = "1.2.3"' in helper
    assert '__version__ = "0.0.0"' in (ROOT / "host" / "snmp_browser_host.py").read_text()


@pytest.mark.skipif(sys.platform == "win32", reason="package.sh needs bash")
def test_package_rejects_prerelease_tags(tmp_path):
    env = dict(os.environ, DIST=str(tmp_path))
    proc = subprocess.run(["bash", str(ROOT / "scripts" / "package.sh"), "v1.2.3-rc1"], capture_output=True, env=env)
    assert proc.returncode != 0 and b"not a valid extension version" in proc.stderr
