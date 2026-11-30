"""The per-browser manifests produced by scripts/build.py."""

import json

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
