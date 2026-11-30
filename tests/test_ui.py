"""UI tests: the built extension page, the real native helper and the test
agent, driven with Playwright's Chromium.

The page is served over HTTP with a small WebExtension shim whose
connectNative() relays messages to a helper subprocess through /native, so
everything except the browser's own native-messaging plumbing is exercised.
The shim comes in two flavours, each run in its own engine: Chrome
(`chrome.*`, errors in runtime.lastError) in Playwright's Chromium, and
Firefox (`browser.*`, errors in port.error) in Playwright's Firefox.

Run with:  pytest tests/test_ui.py   (needs `pip install playwright` and
`playwright install chromium firefox`). Set UI_SHOTS=dir to keep screenshots and
UI_SCHEME=dark to test dark mode.
"""

import json
import os
import struct
import subprocess
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

pw = pytest.importorskip("playwright.sync_api")

ROOT = Path(__file__).resolve().parent.parent
HOST = ROOT / "host" / "snmp_browser_host.py"

SHIM = """
(() => {
  const flavour = %(flavour)s;
  const data = {};
  const api = {
    runtime: {
      id: flavour === "firefox" ? "snmp-browser@ericwb.github.io" : "embjmimnijhhceoppbnloegdjeokpdib",
      lastError: undefined,
      getURL: (p) => new URL(p, location.href).href,
      getManifest: () => ({ version: window.__addonVersion || "0.0.0" }),
      getPlatformInfo: async () => ({ os: window.__os || "mac", arch: "x86-64" }),
      connectNative() {
        const onMsg = [], onDisc = [];
        const port = {
          error: null,
          onMessage: { addListener: (f) => onMsg.push(f) },
          onDisconnect: { addListener: (f) => onDisc.push(f) },
          postMessage(msg) {
            // Tests can make the browser refuse to start the helper.
            if (window.__nativeError) {
              setTimeout(() => {
                if (flavour === "firefox") {
                  port.error = { message: window.__nativeError };
                  onDisc.forEach((f) => f(port));
                } else {
                  api.runtime.lastError = { message: window.__nativeError };
                  onDisc.forEach((f) => f(port));
                  api.runtime.lastError = undefined;
                }
              });
              return;
            }
            fetch("/native", { method: "POST", body: JSON.stringify(msg) })
              .then((r) => r.json())
              .then((frames) => frames.forEach((fr) => {
                if (window.__helperVersion && fr.result && fr.result.protocol) {
                  fr.result.version = window.__helperVersion;
                }
                onMsg.forEach((f) => f(fr));
              }))
              // A reload aborts requests from the previous page; Firefox reports
              // that as an unhandled rejection. (Real browsers have no fetch here.)
              .catch(() => {});
          },
          disconnect() {},
        };
        return port;
      },
    },
    storage: { local: {
      async get(k) { return { [k]: data[k] }; },
      async set(o) { Object.assign(data, o); },
    } },
  };
  window.__storage = data;
  if (flavour === "firefox") {
    Object.defineProperty(window, "chrome", { configurable: true, writable: true, value: undefined });
    window.browser = api;
  } else {
    // Chromium defines window.chrome on ordinary pages too; replace it.
    Object.defineProperty(window, "chrome", { configurable: true, writable: true, value: api });
  }
})();
"""


class Bridge:
    """Relays framed messages to one native host subprocess."""

    def __init__(self):
        self.proc = subprocess.Popen([sys.executable, str(HOST)], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.lock = threading.Lock()

    def send(self, msg):
        data = json.dumps(msg).encode()
        with self.lock:
            self.proc.stdin.write(struct.pack("@I", len(data)) + data)
            self.proc.stdin.flush()
            frames = []
            while True:
                (n,) = struct.unpack("@I", self.proc.stdout.read(4))
                frame = json.loads(self.proc.stdout.read(n))
                frames.append(frame)
                if "chunk" not in frame or len(frames) == frame["of"]:
                    return frames

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=10)


def make_handler(bridge, directory):
    class Handler(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            out = json.dumps(bridge.send(json.loads(body))).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

    return partial(Handler, directory=str(directory))


def _page(built, flavour):
    bridge = Bridge()
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(bridge, built[flavour]))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    p = pw.sync_playwright().start()
    engine = "firefox" if flavour == "firefox" else "chromium"
    try:
        browser = getattr(p, engine).launch()
    except Exception as exc:  # engine not installed
        p.stop()
        server.shutdown()
        bridge.close()
        pytest.skip(f"Playwright {engine} unavailable: {exc}")
    ctx = browser.new_context(
        viewport={"width": 1360, "height": 860}, color_scheme=os.environ.get("UI_SCHEME", "light")
    )
    ctx.add_init_script(SHIM % {"flavour": json.dumps(flavour)})
    pg = ctx.new_page()
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.engine = engine
    pg.base = f"http://127.0.0.1:{server.server_address[1]}/browser.html"
    pg.goto(pg.base)
    pg.errors = errors

    def close():
        browser.close()
        p.stop()
        server.shutdown()
        bridge.close()

    return pg, close


@pytest.fixture(params=["chrome", "firefox"])
def page(request, built, agent):
    pg, close = _page(built, request.param)
    pg.flavour = request.param
    yield pg
    close()


@pytest.fixture
def chrome_page(built):
    pg, close = _page(built, "chrome")
    yield pg
    close()


def shot(page, name):
    out = os.environ.get("UI_SHOTS")
    if out:
        Path(out).mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(Path(out) / f"{getattr(page, 'flavour', 'chrome')}-{name}.png"))


def connect_v2c(page, agent, community="public"):
    page.fill("input[name=host]", f"127.0.0.1:{agent['port']}")
    page.fill("input[name=community]", community)
    page.fill("input[name=timeout]", "1")
    page.click("#btn-connect")


def test_browse_device_tree_walk_and_table(page, agent):
    shot(page, "connect")
    connect_v2c(page, agent)
    page.wait_for_selector("#view-browse:not([hidden])")
    assert page.text_content("#status-version") == "SNMPv2c"
    assert page.text_content("#status-security") == "Clear text"

    # Device tab is shown first, with the system group.
    page.wait_for_selector("[data-panel=device]:not([hidden])")
    assert "PySNMP" in page.text_content("#device-system")
    assert "sysUpTime" in page.text_content("#device-system")
    shot(page, "device")

    # The tree is expanded down to system, which is selected.
    assert page.text_content("#tree .row.selected .label").startswith("system")

    # Find ifTable and open the table view.
    page.fill("#find", "ifTable")
    page.press("#find", "Enter")
    page.wait_for_selector("[data-panel=object]:not([hidden])")
    assert page.text_content("#object-name") == "ifTable"
    assert page.text_content("#object-oid") == "1.3.6.1.2.1.2.2"
    page.click("#btn-obj-table")
    page.wait_for_selector("#table-status:has-text('3 rows')")
    heads = page.locator("#snmp-table thead th").all_text_contents()
    assert heads[:3] == ["ifIndex", "ifIndex", "ifDescr"]
    rows = page.locator("#snmp-table tbody tr")
    assert rows.count() == 3
    eth0 = rows.nth(1).locator("td").all_text_contents()
    assert "eth0" in eth0
    assert "00:1a:2b:3c:4d:5e" in eth0  # PhysAddress display hint
    assert "ethernetCsmacd(6)" in eth0  # IANAifType enum
    assert "up(1)" in eth0
    assert "down(2)" in rows.nth(2).text_content()
    shot(page, "table")

    # ifXTable AUGMENTS ifEntry: indexed by ifIndex, Counter64 keeps precision.
    page.fill("#find", "ifXTable")
    page.press("#find", "Enter")
    page.click("#btn-obj-table")
    page.wait_for_selector("#table-status:has-text('3 rows')")
    assert "1,099,511,627,783" in page.text_content("#snmp-table tbody")

    # Walk a subtree of 1,300 objects in pages, from the Results tab.
    page.click(".tabs button[data-tab=results]")
    page.fill("#query-form input[name=oid]", "1.3.6.1.4.1.99999")
    page.click("#btn-walk")
    page.wait_for_selector("#query-status:has-text('Walked 1,300 objects')")
    assert page.locator("#results tbody tr").count() == 1300

    # Filter, then GET a scalar by name.
    page.fill("#results-filter", "99999.1.1299.0")
    assert page.locator("#results tbody tr:not([hidden])").count() == 1
    page.click("#btn-clear")
    page.fill("#results-filter", "")
    page.fill("#query-form input[name=oid]", "sysLocation.0")
    page.click("#btn-get")
    page.wait_for_selector("#results tbody tr")
    first = page.locator("#results tbody tr").first.locator("td").all_text_contents()
    assert first[0] == "sysLocation.0" and first[1] == "1.3.6.1.2.1.1.6.0" and first[2] == "OctetString"

    # Get next steps through the MIB.
    page.fill("#query-form input[name=oid]", "ifDescr")
    page.click("#btn-next")
    page.wait_for_function("document.querySelectorAll('#results tbody tr').length === 2")
    assert page.input_value("#query-form input[name=oid]") == "ifDescr.1"
    page.click("#btn-next")
    page.wait_for_function("document.querySelectorAll('#results tbody tr').length === 3")
    assert page.input_value("#query-form input[name=oid]") == "ifDescr.2"
    assert "eth0" in page.locator("#results tbody tr").nth(2).text_content()
    shot(page, "results")

    # An unknown name is reported without asking the agent.
    page.fill("#query-form input[name=oid]", "noSuchThing")
    page.click("#btn-get")
    assert "Unknown object" in page.text_content("#query-error")

    page.click("#btn-disconnect")
    page.wait_for_selector("#view-connect:not([hidden])")
    assert page.errors == []


def test_v3_authpriv(page, agent):
    v3 = agent["v3"]
    page.fill("input[name=host]", f"127.0.0.1:{agent['port']}")
    page.select_option("select[name=version]", "3")
    assert page.locator("input[name=community]").is_hidden()
    page.fill("input[name=user]", v3["user"])
    page.select_option("select[name=authProtocol]", v3["authProtocol"])
    page.fill("input[name=authKey]", v3["authKey"])
    page.select_option("select[name=privProtocol]", v3["privProtocol"])
    page.fill("input[name=privKey]", v3["privKey"])
    assert page.locator("#plain-warning").is_hidden()
    page.click("#btn-connect")
    page.wait_for_selector("#view-browse:not([hidden])")
    assert page.text_content("#status-security") == "🔒 authPriv"
    assert "as authPrivUser" in page.text_content("#status-who")
    page.wait_for_selector("#device-engine-wrap:not([hidden])")
    assert "snmpEngineID" in page.text_content("#device-engine")
    # Secrets are cleared from the form after connecting.
    assert page.input_value("input[name=authKey]") == ""
    assert page.errors == []


def test_wrong_community_times_out(page, agent):
    page.fill("input[name=retries]", "0")
    page.fill("input[name=timeout]", "0.5")
    page.fill("input[name=host]", f"127.0.0.1:{agent['port']}")
    page.fill("input[name=community]", "wrong")
    page.click("#btn-connect")
    page.wait_for_selector("#connect-error:not([hidden])")
    assert "community string" in page.text_content("#connect-error")
    assert page.locator("#view-browse").is_hidden()


def test_saved_agent_never_stores_secrets(page, agent):
    page.fill("input[name=host]", "switch1.example")
    page.select_option("select[name=version]", "3")
    page.fill("input[name=user]", "ops")
    page.fill("input[name=authKey]", "supersecret1")
    page.fill("input[name=privKey]", "supersecret2")
    page.fill("input[name=profileName]", "Core switch")
    page.click("#btn-save")
    page.wait_for_selector("#profile-list li:has-text('Core switch')")
    stored = page.evaluate("JSON.stringify(window.__storage)")
    assert "supersecret" not in stored and '"user":"ops"' in stored
    assert "switch1.example · v3 ops" in page.text_content("#profile-list")
    page.fill("input[name=host]", "")
    page.select_option("select[name=version]", "2c")
    page.click("#profile-list li")
    assert page.input_value("input[name=host]") == "switch1.example"
    assert page.input_value("select[name=version]") == "3"
    assert page.input_value("input[name=authKey]") == ""


def test_snmp_url_opens_table(page, agent):
    page.goto(page.base + "#" + f"snmp%3A%2F%2Fpublic%40127.0.0.1%3A{agent['port']}%2F1.3.6.1.2.1.2.2")
    page.reload()
    assert page.input_value("input[name=host]") == "127.0.0.1"
    assert page.input_value("input[name=port]") == str(agent["port"])
    assert page.input_value("input[name=community]") == "public"
    page.click("#btn-connect")
    page.wait_for_selector("#table-status:has-text('3 rows')")
    assert page.text_content("#table-title") == "ifTable"


def test_firefox_protocol_handler_url(built, agent):
    pg, close = _page(built, "firefox")
    try:
        pg.goto(pg.base + "#" + "ext%2Bsnmp%3A%2F%2Frouter.example%3A1161%2F1.3.6.1.2.1.1")
        pg.reload()
        assert pg.input_value("input[name=host]") == "router.example"
        assert pg.input_value("input[name=port]") == "1161"
    finally:
        close()


def test_import_mib(page, agent, tmp_path):
    mib = tmp_path / "TEST-AGENT-MIB.mib"
    mib.write_text(
        """TEST-AGENT-MIB DEFINITIONS ::= BEGIN
IMPORTS MODULE-IDENTITY, OBJECT-TYPE, Integer32, enterprises FROM SNMPv2-SMI;
testAgent MODULE-IDENTITY LAST-UPDATED "202611300000Z" ORGANIZATION "t" CONTACT-INFO "t"
    DESCRIPTION "Test agent objects." ::= { enterprises 99999 }
testObjects OBJECT IDENTIFIER ::= { testAgent 1 }
testCounter1 OBJECT-TYPE SYNTAX Integer32 UNITS "widgets" MAX-ACCESS read-only STATUS current
    DESCRIPTION "The first counter." ::= { testObjects 1 }
END
"""
    )
    connect_v2c(page, agent)
    page.wait_for_selector("#view-browse:not([hidden])")
    page.click(".tabs button[data-tab=mibs]")
    assert "IF-MIB" in page.text_content("#mib-body")
    page.set_input_files("#mib-file", str(mib))
    page.wait_for_selector("#mib-body tr:has-text('TEST-AGENT-MIB')")
    assert page.locator("#mib-message").is_hidden()

    page.fill("#find", "testCounter1")
    page.press("#find", "Enter")
    assert page.text_content("#object-oid") == "1.3.6.1.4.1.99999.1.1"
    page.click("#btn-obj-get")
    page.wait_for_selector("#results tbody tr")
    cells = page.locator("#results tbody tr").first.locator("td").all_text_contents()
    assert cells[0] == "testCounter1.0" and cells[3] == "1 widgets"

    # Removing it takes the names away again.
    page.click(".tabs button[data-tab=mibs]")
    page.click("#mib-body tr:has-text('TEST-AGENT-MIB') button.del")
    page.wait_for_function("!document.querySelector('#mib-body').textContent.includes('TEST-AGENT-MIB')")
    assert page.errors == []


def test_version_mismatch_shows_update(chrome_page):
    chrome_page.add_init_script("window.__addonVersion = '9.9.9'; window.__helperVersion = '1.0.0';")
    chrome_page.reload()
    chrome_page.wait_for_selector("#setup:not([hidden])")
    assert chrome_page.text_content("#setup-title") == "Update the SNMP helper"
    want = "SNMP Browser is version 9.9.9, but the helper is version 1.0.0."
    assert chrome_page.text_content("#setup-detail") == want
    # The command installs the helper from the extension's own release.
    assert chrome_page.text_content("#setup-cmd") == (
        "curl -fsSL https://github.com/ericwb/snmp-browser/releases/download/v9.9.9/get-helper.sh | sh"
    )


def test_matching_release_versions_have_no_setup(chrome_page):
    chrome_page.add_init_script("window.__addonVersion = '1.2.0'; window.__helperVersion = '1.2.0';")
    chrome_page.reload()
    chrome_page.wait_for_timeout(500)
    assert chrome_page.locator("#setup").is_hidden()


def test_dev_build_has_no_setup(chrome_page):
    chrome_page.add_init_script("window.__addonVersion = '1.2.0';")
    chrome_page.reload()
    chrome_page.wait_for_timeout(500)
    assert chrome_page.locator("#setup").is_hidden()


@pytest.mark.parametrize(
    "flavour, error, detail",
    [
        ("chrome", "Specified native messaging host not found.", "not found"),
        ("chrome", "Access to the specified native messaging host is forbidden.",
         "--extension-id embjmimnijhhceoppbnloegdjeokpdib"),
        ("firefox", "No such native application snmp_browser_host", "No such native application"),
        ("firefox", "This extension does not have permission to use native application snmp_browser_host",
         "--extension-id snmp-browser@ericwb.github.io"),
    ],
)
def test_helper_missing_shows_setup(built, flavour, error, detail):
    pg, close = _page(built, flavour)
    try:
        pg.add_init_script(f"window.__nativeError = {json.dumps(error)};")
        pg.reload()
        pg.wait_for_selector("#setup:not([hidden])")
        assert pg.text_content("#setup-title") == "One more step: install the SNMP helper"
        assert detail in pg.text_content("#setup-detail")
        assert pg.errors == []
    finally:
        close()


MISSING = "window.__nativeError = 'Specified native messaging host not found.';"


def test_setup_shows_the_command_for_the_os(page):
    page.context.add_init_script(MISSING)
    page.reload()
    page.wait_for_selector("#setup:not([hidden])")
    assert "Terminal" in page.text_content("#setup-open")
    assert page.text_content("#setup-cmd") == (
        "curl -fsSL https://github.com/ericwb/snmp-browser/releases/latest/download/get-helper.sh | sh"
    )
    shot(page, "setup-mac")

    page.context.add_init_script("window.__os = 'win';")
    page.reload()
    page.wait_for_selector("#setup:not([hidden])")
    assert "PowerShell" in page.text_content("#setup-open")
    assert page.text_content("#setup-enter") == "Enter"
    assert page.text_content("#setup-cmd") == (
        "irm https://github.com/ericwb/snmp-browser/releases/latest/download/get-helper.ps1 | iex"
    )
    assert page.errors == []


def test_setup_copy_button(page):
    if page.engine == "chromium":
        page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    page.context.add_init_script(MISSING)
    page.reload()
    page.wait_for_selector("#setup:not([hidden])")
    page.click("#btn-copy-cmd")
    page.wait_for_function("document.querySelector('#btn-copy-cmd').textContent === 'Copied'")
    if page.engine == "chromium":
        assert page.evaluate("navigator.clipboard.readText()") == page.text_content("#setup-cmd")
    assert page.errors == []


def test_setup_goes_away_once_the_helper_is_installed(page):
    """The page keeps checking, so installing the helper is all the user does."""
    page.context.add_init_script(MISSING)
    page.reload()
    page.wait_for_selector("#setup:not([hidden])")
    page.evaluate("window.__nativeError = undefined")  # the user ran the command
    page.wait_for_selector("#setup", state="hidden", timeout=6000)
    page.wait_for_selector("#toast:not([hidden])")
    assert "ready" in page.text_content("#toast")
    assert page.errors == []
