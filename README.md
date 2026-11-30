# SNMP Browser for Chrome and Firefox

A browser extension for browsing SNMP agents (routers, switches, firewalls,
printers, UPSes, servers) in a browser tab. One code base builds for
**Firefox** and for **Chrome** and the other Chromium-based browsers
(Chromium, Microsoft Edge, Brave and Vivaldi).

It is the SNMP sibling of LDAP Browser
([Chrome](https://github.com/ericwb/ldap-browser-chrome),
[Firefox](https://github.com/ericwb/ldap-browser-firefox)), and is built the
same way: a browser UI plus a small local native helper.

- **SNMPv1, v2c and v3**: v3 supports noAuthNoPriv, authNoPriv and
  authPriv, with MD5 and SHA-1/224/256/384/512 authentication and DES, 3DES,
  AES-128/192/256 privacy (including the Cisco variants of AES-192/256).
- **MIB tree** of about 2,100 objects from 44 bundled standard MIBs: SNMPv2,
  IF-MIB, IP/TCP/UDP-MIB, HOST-RESOURCES, BRIDGE, RMON, EtherLike, the
  SNMPv3 framework MIBs, Net-SNMP/UCD-SNMP and others. Each object shows its
  OID, syntax, textual convention, enumerations, display hint, units, access,
  INDEX and description.
- **Import your own MIBs** (vendor `.mib`/`.my` files). They are parsed in the
  browser and kept in the extension's storage.
- **GET, GET NEXT and walk.** Walks use GETBULK on v2c/v3 and GETNEXT on v1,
  and stream results in pages of 500 with a Stop button and a row limit.
- **Table view**: any conceptual table (`ifTable`, `ifXTable`,
  `hrStorageTable`, `ipAddressTable`, …) is shown as a grid. Index columns
  are decoded (integers, IP addresses, strings, InetAddress, IMPLIED), and
  AUGMENTS tables are followed.
- **Values are decoded using the MIB**: enums (`up(1)`), DISPLAY-HINTs (MAC
  addresses `00:1a:2b:…`, `d-2` fixed point), DateAndTime, TimeTicks
  (`3 days, 4:05:06.07`), OID values resolved to names, units, and Counter64
  values at full precision.
- **Device tab**: the system group, the vendor (from sysObjectID), decoded
  sysServices, sysORTable, and the SNMPv3 engine ID, boots and time.
- **CSV export** of results and tables.
- **Saved agents** go in the extension's storage. Community strings and
  passphrases are never stored.
- The extension is **read-only**. It never sends SET requests.

## How it works

Browser extensions can't send UDP datagrams, so they can't speak SNMP on port
161 themselves. The extension uses native messaging
([Chrome](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging),
[Firefox](https://developer.mozilla.org/docs/Mozilla/Add-ons/WebExtensions/Native_messaging))
to talk to a small local Python helper (`host/snmp_browser_host.py`, built on
[pysnmp](https://github.com/lextudio/pysnmp)), which sends the SNMP requests:

```
browser.html ──JSON over stdio──▶ snmp_browser_host.py ──SNMP/UDP──▶ agent
```

Each SNMP Browser tab starts its own helper process, so each tab has its own
session. The helper's manifest lists the extensions allowed to start it, and
the browser refuses every other extension.

MIB handling stays in the browser. `extension/smi.js` is a small SMIv1/SMIv2
parser, and the bundled MIBs ship pre-parsed in `extension/mibs/standard.json`.
That keeps the helper down to pysnmp and its crypto dependency.

## Install

Requires Firefox 128+ or Chrome 120+ (or a Chromium-based browser of the same
vintage). The helper needs Python 3.11 or newer; the one-command install
provides a private one if you don't have it.

1. **Add the extension.** Download it from the
   [latest release](https://github.com/ericwb/snmp-browser/releases/latest).
   - **Firefox:** open `snmp-browser-firefox-<ver>-signed.xpi` in Firefox.
     Release Firefox only installs signed add-ons; see
     [Firefox without a signed .xpi](#firefox-without-a-signed-xpi) if a release
     has no `-signed.xpi`.
   - **Chrome** (or Edge, Brave, ...): unzip `snmp-browser-chrome-<ver>.zip`
     somewhere permanent, open `chrome://extensions`, turn on **Developer mode**,
     click **Load unpacked**, and select the unzipped folder.

2. **Install the helper with one command.** SNMP Browser opens after you add
   it and shows this command for your system, with a **Copy** button. Paste it
   into Terminal (macOS/Linux) or PowerShell (Windows); the page notices by
   itself when the helper is ready.

   ```sh
   curl -fsSL https://github.com/ericwb/snmp-browser/releases/latest/download/get-helper.sh | sh
   ```
   ```powershell
   irm https://github.com/ericwb/snmp-browser/releases/latest/download/get-helper.ps1 | iex
   ```

   The command downloads the helper from the release that matches your
   extension, checks its SHA-256, installs it into your user folder
   (`~/Library/Application Support/SNMP Browser`, `~/.local/share/snmp-browser`
   or `%LOCALAPPDATA%\SNMP Browser`) and registers it with Firefox, Chrome
   and other Chromium-based browsers. No admin rights are needed. It uses
   your Python 3.11 or newer if you have one (and your pip settings, such as
   a company package mirror); otherwise it installs a private Python for the
   helper with a pinned, checksum-verified [uv](https://github.com/astral-sh/uv),
   without touching the rest of the system.

   When you update the extension, SNMP Browser shows the same command again
   if the helper needs updating too.

To uninstall the helper:

```sh
curl -fsSL https://github.com/ericwb/snmp-browser/releases/latest/download/get-helper.sh | sh -s -- --uninstall
```
```powershell
$env:SNMP_BROWSER_UNINSTALL = "1"; irm https://github.com/ericwb/snmp-browser/releases/latest/download/get-helper.ps1 | iex
```

### By hand

Each release also has the helper bundles the command installs:
`snmp-browser-helper-<ver>.tar.gz` (macOS/Linux) and `.zip` (Windows). Unpack
one somewhere permanent and run its `install.sh` (or
`powershell -ExecutionPolicy Bypass -File install.ps1`). This needs Python 3.11
or newer. You don't need the `-webstore.zip` (for the Chrome Web Store) or the
`.sha256` files (checksums).

### From source

```sh
./install.sh          # the helper (install.ps1 on Windows); also builds build/chrome and build/firefox
python3 scripts/build.py   # rebuild the extensions after changing the code
```

Then load `build/chrome` with **Load unpacked**, or `build/firefox/manifest.json`
from `about:debugging#/runtime/this-firefox` -> **Load Temporary Add-on...**.
Reload the extension after rebuilding. Source builds say version 0.0.0, which
marks a development build.

### Firefox without a signed .xpi

Releases get a `-signed.xpi` when the repository has AMO API credentials (see
[CI and releases](#ci-and-releases)). Without one, load the unsigned
`snmp-browser-firefox-<ver>.xpi` (or `build/firefox/manifest.json`) from
`about:debugging#/runtime/this-firefox` -> **Load Temporary Add-on...**; it
lasts until Firefox restarts. Firefox Developer Edition, Nightly and ESR can
install the unsigned `.xpi` permanently if you set
`xpinstall.signatures.required` to `false` in `about:config`.

### Extension IDs

The helper only answers these extensions:

| Browser | ID | Fixed by |
|---|---|---|
| Chrome & co. | `embjmimnijhhceoppbnloegdjeokpdib` | the public `key` in `extension/manifest.chrome.json`, so unpacked installs always get it |
| Firefox | `snmp-browser@ericwb.github.io` | `browser_specific_settings.gecko.id` in `extension/manifest.firefox.json` |

If you install the extension under a different ID (for example from the
Chrome Web Store, which assigns its own), re-run the installer with that ID:

```sh
./install.sh --extension-id <chrome-id> --firefox-id <addon-id>                  # macOS / Linux
powershell -ExecutionPolicy Bypass -File install.ps1 -ExtensionId <id> -FirefoxId <id>   # Windows
```

If the helper is registered for the wrong ID, the setup card says so and
shows the command to run.

## Use

- Click the toolbar button to open a new SNMP Browser tab, or
- type `snmp`, then Tab or Space, in the address bar, then an agent, for
  example `switch1.example`, `10.0.0.1:1161`, `[2001:db8::1]` or an
  [RFC 4088](https://www.rfc-editor.org/rfc/rfc4088) URL such as
  `snmp://public@router.example/1.3.6.1.2.1.2.2`. The host, port and
  community (or v3 user) are filled in from it. If the URL has an OID, the
  browser opens it after connecting: tables in the Table tab, anything else
  as a walk.
- **Firefox only**: `ext+snmp://...` links open in SNMP Browser
  (`protocol_handlers`). Chrome extensions can't register URL schemes; paste
  the URL after the `snmp` keyword instead.

In the MIB tree, click an object to see its definition, double-click or use
the arrow keys to expand, and press Enter to query it. A scalar is fetched,
a table opens in the Table tab, and anything else is walked. The **Find** box
accepts names (`ifTable`, `IF-MIB::ifDescr`), instances (`ifDescr.3`) and
numeric OIDs.

In the **Results** tab, **Get next** replaces the OID with the one it
returned, so pressing it repeatedly steps through the agent's MIB.

### Security notes

- SNMPv1 and v2c send the community string, and everything else, in clear
  text, and the connect form warns about it. Use SNMPv3 with **authPriv** on
  networks you don't trust.
- Agents don't answer requests with a wrong community or wrong v3
  credentials; they stay silent. A timeout is therefore the usual symptom of
  bad credentials as well as of a wrong address, and the error says so.

## Development

```sh
python3 -m venv .venv-dev && .venv-dev/bin/pip install -r host/requirements.txt pytest playwright flake8
.venv-dev/bin/playwright install chromium firefox   # only for the UI and end-to-end tests
.venv-dev/bin/pytest                         # helper, build, UI and Chrome E2E tests
node --test tests/                           # MIB parser, value formatting, URLs, CSV
python3 scripts/build.py                     # build/chrome and build/firefox
```

The integration tests start `tests/agent.py`, a throwaway pysnmp command
responder on a random localhost UDP port. It serves v1/v2c (community
`public`) and v3 users, a small `ifTable`/`ifXTable`, and 1,300 objects to
exercise walk paging. Because it is pure Python, these tests run on Linux,
macOS and Windows with nothing else installed.

There are two browser test suites:

- `tests/test_ui.py` serves the built extension over HTTP with a WebExtension
  shim that relays native messages to the real helper, then drives the page
  with Playwright. Every test runs twice: in Chromium with a Chrome-style
  shim (`chrome.*`, errors in `runtime.lastError`), and in Firefox with a
  Firefox-style shim (`browser.*`, errors in `port.error`). This includes the
  setup card: the command per OS, Copy, and the card going away once the
  helper answers.
- `tests/test_chrome_e2e.py` loads the built Chrome extension into a real
  Chromium with a throwaway profile, registers the helper in that profile's
  `NativeMessagingHosts`, and connects through Chromium's own native
  messaging. It checks the manifest, the fixed extension ID, the service
  worker, `chrome.storage`, the `allowed_origins` check, and that installing
  the extension opens SNMP Browser. It runs on macOS and Linux. Set
  `E2E_HEADED=1` to watch it.

Playwright can't load an unsigned add-on into Firefox, so CI also checks the
Firefox build with Mozilla's [`web-ext lint`](https://extensionworkshop.com/documentation/develop/web-ext-command-reference/#web-ext-lint).
To try it in a real Firefox, run `npx web-ext run --source-dir build/firefox`.

Set `UI_SHOTS=/some/dir` to save screenshots, and `UI_SCHEME=dark` to test
dark mode.

### Bundled MIBs

The MIB sources are in `mibs/`. They are the IETF MIB modules and the
Net-SNMP MIBs, as shipped with Net-SNMP. After adding or updating one,
regenerate the bundle (CI fails if you forget):

```sh
node scripts/compile-mibs.mjs
```

SMIv1 modules (RFC1155-SMI, RFC1213-MIB, RFC-1215) are loaded last. Where
RFC1213-MIB and a newer SMIv2 module define the same object, the SMIv2
definition wins, and objects that only exist in RFC1213-MIB (`ipRouteTable`,
`atTable`, `egp`, …) are kept.

### Browser differences

The code in `extension/` is shared and uses `globalThis.browser ?? globalThis.chrome`.
`scripts/build.py` writes `manifest.json` from `manifest.base.json` plus the
per-browser part:

| | Firefox | Chrome |
|---|---|---|
| Background | event page (`background.scripts`) | service worker (`background.service_worker`) |
| API namespace | `browser.*` | `chrome.*` |
| Extension ID | `browser_specific_settings.gecko.id` | derived from the manifest `key` |
| Helper manifest | `allowed_extensions: [id]` | `allowed_origins: ["chrome-extension://id/"]` |
| Helper registration | `~/Library/Application Support/Mozilla/NativeMessagingHosts`, `~/.mozilla/native-messaging-hosts`, `HKCU\Software\Mozilla\…` | one directory (or registry key) per Chromium browser |
| Disconnect reason | `port.error` | `chrome.runtime.lastError` |
| URL scheme | `ext+snmp://` via `protocol_handlers` | not available to extensions |
| Distribution | `.xpi` signed by AMO (listed or unlisted) | unpacked zip, or Chrome Web Store |

### CI and releases

- **CI** (`.github/workflows/ci.yml`) runs on pushes to `main`, pull requests,
  and manual dispatch:
  - flake8, the JS unit tests, a check that `standard.json` matches `mibs/`,
    and `web-ext lint` on the Firefox build.
  - The helper tests on Python 3.11–3.15 on Ubuntu, macOS and Windows, and
    again with every dependency at its minimum version.
  - The Playwright UI tests and the real-Chromium end-to-end tests, with
    screenshots kept as an artifact.
  - The installers on all three OSes, and the one-command installers
    (`curl | sh`, `irm | iex`) against a release built from the commit, with
    both an existing and a private Python.
- **Releases** (`.github/workflows/release.yml`): publish a GitHub release with
  a tag such as `v1.2.0`. The workflow then:
  - stamps the version into both extensions and the helper, and runs the tests;
  - builds the artifacts with `scripts/package.sh`;
  - smoke-tests the one-command helper install against the built release;
  - if the `AMO_JWT_ISSUER` / `AMO_JWT_SECRET` secrets are set, has Mozilla
    sign the Firefox add-on as an unlisted (self-distributed)
    `-signed.xpi`;
  - writes SHA-256 files, attests build provenance, uploads everything to
    the release, and adds an Install section to the release notes.

  Run it by hand with a tag to rebuild that release, or with no tag for a dry
  run.

A release contains:

| File | What it is |
|---|---|
| `snmp-browser-chrome-<ver>.zip` | the Chrome extension in a `snmp-browser-chrome-<ver>/` folder: unzip, then **Load unpacked**. Keeps the manifest `key`, so its ID matches the helper installer. |
| `snmp-browser-chrome-<ver>-webstore.zip` | the same without `key`, ready to upload to the Chrome Web Store dashboard |
| `snmp-browser-firefox-<ver>.xpi` | the Firefox add-on (unsigned) |
| `snmp-browser-firefox-<ver>-signed.xpi` | the same, signed by Mozilla (when the AMO secrets are set) |
| `snmp-browser-helper-<ver>.tar.gz` / `.zip` | the helper and its installers, for both browsers |
| `get-helper.sh` / `get-helper.ps1` | the one-command helper install for this release (what the extension shows) |

`scripts/package.sh [version]` builds the same artifacts (except the signed
`.xpi`) locally into `dist/`.

Chrome only installs `.crx` packages from the Chrome Web Store (or through
enterprise policy), so releases don't include one. If you publish to the store,
add the store's ID to the helper with `--extension-id`.

### Versioning

The release tag is the only place a version is set. To release, create a GitHub
release with a tag like `v1.2.0` (`gh release create v1.2.0 --generate-notes`).
The release workflow stamps that version into the manifests and into the
helper (`__version__`), and names the artifacts after it.

- Tags must be `vMAJOR.MINOR.PATCH` (or the same without the `v`). Chrome
  versions are up to four integers of 0–65535 and don't accept pre-release
  suffixes such as `-rc1`.
- In the source tree, the manifest and the helper always say `0.0.0`, which
  marks a development build. Don't edit them by hand.
- The Device tab shows the extension's and the helper's versions. If a released
  extension finds a helper from a different release, the setup card shows the
  command that installs the matching helper. Development builds are exempt.

### Layout

```
extension/
  manifest.base.json      shared MV3 manifest (nativeMessaging, storage, omnibox "snmp")
  manifest.chrome.json    Chrome part: service worker, key
  manifest.firefox.json   Firefox part: event page, gecko ID, ext+snmp handler
  background.js           toolbar button + address-bar keyword
  browser.html/.css/.js   the browser UI
  native.js               promise client for the native port (reassembles >1 MB replies)
  smi.js                  SMI (MIB) parser and OID tree
  snmp-util.js            value formatting, table indexes, snmp:// URLs, CSV
  mibs/standard.json      the bundled MIBs, pre-parsed (generated)
  icons/                  PNG icons (rendered from assets/icon.svg)
mibs/                     MIB sources for the bundle
host/
  snmp_browser_host.py    the native helper (pysnmp)
  requirements.txt
install.sh / install.ps1  register the helper (run from a source checkout or a bundle)
scripts/
  get-helper.sh / .ps1    one-command install: fetch a release's helper bundle, then install it
  build.py                build/chrome and build/firefox
  compile-mibs.mjs        mibs/ -> extension/mibs/standard.json
  package.sh              release artifacts
  render-icons.py         assets/icon.svg -> extension/icons/*.png
.github/workflows/        CI, release, dependency review
tests/
```

### Helper protocol

The extension sends requests as `{"id": n, "op": "...", ...}` and gets back
`{"id": n, "ok": true, "result": ...}` or `{"id": n, "ok": false, "error": "..."}`.
Replies over ~768 KB are split into `{"id", "chunk", "of", "data"}` frames,
because Chrome limits messages from a native host to 1 MB.

| op | params | result |
|----|--------|--------|
| `hello` | none | `version, protocol, pysnmp, python` |
| `connect` | `host, port, version (1/2c/3), community` or `user, securityLevel, authProtocol, authKey, privProtocol, privKey, context`; `timeout, retries` | `server, address, version, who, securityLevel, system[], engine[]` |
| `get` | `oids[]` (up to 60) | `varbinds[]` |
| `next` | `oid` | `varbinds[]` (one) |
| `walk` | `oid, after, limit (≤ 5000), maxRepetitions` | `varbinds[], done, after` |
| `disconnect` | none | `{}` |

A varbind is `{"oid", "type", "value"}`. Numbers are sent as strings so
Counter64 keeps its precision. OCTET STRINGs also carry `"hex"`, and their
`value` is `null` when the bytes aren't printable UTF-8. The exception values
come through as the types `noSuchObject`, `noSuchInstance` and
`endOfMibView`.

## License

SNMP Browser is licensed under the [Apache License 2.0](LICENSE) (`Apache-2.0`).

The bundled MIB modules in `mibs/` (and the data generated from them in
`extension/mibs/standard.json`) keep their own terms. The IETF modules are
code components of their RFCs, under the Simplified BSD License per the
[IETF Trust Legal Provisions](https://trustee.ietf.org/documents/trust-legal-provisions/).
The NET-SNMP-* and UCD-* modules come from
[Net-SNMP](http://www.net-snmp.org/) under its BSD-style license.

The helper's dependencies are [pysnmp](https://github.com/lextudio/pysnmp)
(BSD-2-Clause), [pyasn1](https://github.com/pyasn1/pyasn1) (BSD-2-Clause) and
[cryptography](https://github.com/pyca/cryptography) (Apache-2.0 OR
BSD-3-Clause). They are not bundled in this repository or its releases; the
installer fetches them from PyPI into the helper's virtualenv.
