"""End-to-end test through Chromium's real native messaging.

Unlike test_ui.py (which shims the extension APIs), this loads the built
Chrome extension into Playwright's Chromium, registers the helper in that
throwaway profile's NativeMessagingHosts directory, and lets Chromium itself
start the helper and talk to the test agent. It checks the parts only a real
browser exercises: the manifest, the fixed extension ID from "key", the
service worker, and the allowed_origins check on the helper manifest.

Needs `playwright install chromium`. Chromium only reads per-profile
NativeMessagingHosts on macOS and Linux, so it is skipped on Windows.
(Firefox can't load an unsigned extension under Playwright; CI lints the
Firefox build with web-ext instead.)
"""

import json
import os
import stat
import sys
import time
from pathlib import Path

import pytest

pw = pytest.importorskip("playwright.sync_api")

ROOT = Path(__file__).resolve().parent.parent
HOST = ROOT / "host" / "snmp_browser_host.py"
EXT_ID = "embjmimnijhhceoppbnloegdjeokpdib"

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="per-profile native hosts are macOS/Linux only")


def _register_helper(profile, ext_id):
    profile.mkdir(parents=True, exist_ok=True)
    launcher = profile / "snmp_browser_host"
    launcher.write_text(f'#!/bin/sh\nexec "{sys.executable}" -I "{HOST}" "$@"\n')
    launcher.chmod(launcher.stat().st_mode | stat.S_IXUSR)
    hosts = profile / "NativeMessagingHosts"
    hosts.mkdir(parents=True, exist_ok=True)
    (hosts / "snmp_browser_host.json").write_text(json.dumps({
        "name": "snmp_browser_host",
        "description": "SNMP Browser native helper (test)",
        "path": str(launcher),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{ext_id}/"],
    }))


def _launch(p, profile, ext):
    try:
        # channel="chromium" runs the full browser in new headless mode, which
        # (unlike the headless shell) can load extensions.
        return p.chromium.launch_persistent_context(
            str(profile),
            channel="chromium",
            headless=os.environ.get("E2E_HEADED") != "1",
            args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"],
        )
    except Exception as exc:  # browser not installed
        pytest.skip(f"Chromium unavailable: {exc}")


def _extension_id(ctx):
    workers = ctx.service_workers or [ctx.wait_for_event("serviceworker", timeout=15000)]
    return workers[0].url.split("/")[2]


def test_extension_talks_to_helper(tmp_path, built, agent):
    profile = tmp_path / "profile"
    _register_helper(profile, EXT_ID)
    with pw.sync_playwright() as p:
        ctx = _launch(p, profile, built["chrome"])
        try:
            assert _extension_id(ctx) == EXT_ID, "the manifest key should pin the extension ID"
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(f"chrome-extension://{EXT_ID}/browser.html")

            page.fill("input[name=host]", f"127.0.0.1:{agent['port']}")
            page.fill("input[name=community]", agent["community"])
            page.fill("input[name=profileName]", "Test agent")
            page.click("#btn-save")
            page.click("#btn-connect")
            page.wait_for_selector("#view-browse:not([hidden])")
            assert "PySNMP" in page.text_content("#device-system")
            assert page.locator("#setup").is_hidden()

            # The saved agent went through the real chrome.storage.local,
            # without the community string.
            stored = page.evaluate("chrome.storage.local.get('profiles')")["profiles"]
            assert [x["name"] for x in stored] == ["Test agent"]
            assert "community" not in json.dumps(stored)
            assert errors == []
        finally:
            ctx.close()


def test_helper_for_other_extension_is_forbidden(tmp_path, built):
    """A helper registered for a different ID shows the reinstall hint."""
    profile = tmp_path / "profile"
    _register_helper(profile, "a" * 32)
    with pw.sync_playwright() as p:
        ctx = _launch(p, profile, built["chrome"])
        try:
            _extension_id(ctx)
            page = ctx.new_page()
            page.goto(f"chrome-extension://{EXT_ID}/browser.html")
            page.wait_for_selector("#setup:not([hidden])")
            assert f"--extension-id {EXT_ID}" in page.text_content("#setup-detail")
        finally:
            ctx.close()


def test_first_install_opens_snmp_browser(tmp_path, built):
    """Installing the extension opens SNMP Browser, which then guides the
    helper install (here the helper isn't registered, so the setup shows)."""
    profile = tmp_path / "profile"
    profile.mkdir()
    with pw.sync_playwright() as p:
        ctx = _launch(p, profile, built["chrome"])
        try:
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
            url = f"chrome-extension://{EXT_ID}/browser.html"
            # Playwright doesn't report tabs an extension opened before it
            # attached, so ask the extension which tabs exist.
            deadline = time.time() + 15
            tabs = []
            while time.time() < deadline and url not in tabs:
                tabs = worker.evaluate("chrome.tabs.query({}).then((t) => t.map((x) => x.url || x.pendingUrl))")
                time.sleep(0.2)
            assert url in tabs, tabs
            page = ctx.new_page()
            page.goto(url)
            page.wait_for_selector("#setup:not([hidden])")
            assert "get-helper.sh | sh" in page.text_content("#setup-cmd")
        finally:
            ctx.close()
