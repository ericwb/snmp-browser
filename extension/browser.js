import { SnmpHost, HostMissingError, ext } from "./native.js";
import { MibTree, parseMib } from "./smi.js";
import {
  parseTarget, formatValue, decodeIndex, toCsv, vendorFor, decodeServices, compareOids, formatTimeTicks,
  hexDump, helperCommand,
} from "./snmp-util.js";

/* =====================================================================
 * Small DOM helpers. Agent data is untrusted: it only ever reaches the
 * page through textContent / attribute setters, never innerHTML.
 * ===================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node[k] = v;
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const ICON_PATHS = {
  oid: "M2 4.5v8h12v-7H8L6.5 3.5H2v1Z",
  table: "M2 3h12v10H2zM2 6.5h12M2 9.75h12M6.5 6.5V13",
  row: "M2 3h12v10H2zM2 6.5h12M2 9.75h12",
  column: "M2 3h12v10H2zM6.5 3v10M10 3v10",
  scalar: "M8 4.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 1 1 0-7Z",
  notification: "M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11L4 11ZM6.5 13.5a1.5 1.5 0 0 0 3 0",
  module: "M3.5 2.5h8.5v11H4.5a1 1 0 0 1-1-1v-10Zm0 9a1 1 0 0 1 1-1H12",
  group: "M3 3h10v10H3zM5.5 8l2 2 3-4",
  chevron: "M5 2.5 10.5 8 5 13.5",
};

function icon(kind) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICON_PATHS[kind] || ICON_PATHS.oid);
  path.setAttribute("fill", kind === "scalar" ? "currentColor" : "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", kind === "chevron" ? "2" : "1.4");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

const ROLE_ICON = { compliance: "group", group: "group" };

function kindIcon(role) {
  const k = ROLE_ICON[role] || (ICON_PATHS[role] ? role : "oid");
  return el("span", { class: `kind-icon k-${k}` }, icon(k));
}

let toastTimer;
function toast(text) {
  const t = $("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2400);
}

function download(filename, text, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = el("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function safeFileName(s) {
  return (s || "export").replace(/[^\w.-]+/g, "_").slice(0, 80);
}

async function copy(text, message = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast("Couldn't copy to the clipboard");
  }
}

function showError(sel, err) {
  const box = $(sel);
  if (!err) {
    box.hidden = true;
    return;
  }
  box.textContent = err.message || String(err);
  box.hidden = false;
}

const fmtInt = (n) => Number(n).toLocaleString("en-US");

/* =====================================================================
 * State
 * ===================================================================== */

const state = {
  host: null,
  info: null, // result of "connect"
  helper: null, // result of the helper's "hello"
  mib: null, // MibTree
  bundled: null, // parsed standard.json
  selected: null, // MIB node
  rows: new Map(), // oid -> tree <li>
  results: [], // varbinds in the Results tab
  table: null, // { node, columns, rows }
  busy: null, // { stop: false } while a walk runs
  pendingOid: null, // from an snmp:// URL, applied after connecting
};

const DEV_VERSION = "0.0.0";

function addonVersion() {
  try {
    return ext.runtime.getManifest().version;
  } catch {
    return null;
  }
}

/** Whether the extension and helper come from the same release (development builds always match). */
function versionsMatch(hello) {
  const addon = addonVersion();
  const helper = hello && hello.version;
  return !addon || addon === DEV_VERSION || helper === DEV_VERSION || helper === addon;
}

/* =====================================================================
 * Helper setup: when the helper is missing, outdated or broken, show the
 * one command that installs it for this OS, and watch until it answers.
 * ===================================================================== */

const OPEN_TERMINAL = {
  mac: "Open Terminal: press ⌘ Space, type Terminal and press Return.",
  win: "Open PowerShell: press the Windows key, type PowerShell and press Enter.",
  linux: "Open a terminal.",
};

const SETUP_TITLES = {
  missing: "One more step: install the SNMP helper",
  update: "Update the SNMP helper",
  broken: "The SNMP helper didn't start: reinstall it",
};

let helperWatch = null;

async function showSetup(mode, detail) {
  let os = "mac";
  try {
    os = (await ext.runtime.getPlatformInfo()).os;
  } catch {
    /* keep the default */
  }
  $("#setup-title").textContent = SETUP_TITLES[mode];
  $("#setup-open").textContent = OPEN_TERMINAL[os] || OPEN_TERMINAL.linux;
  $("#setup-enter").textContent = os === "mac" ? "Return" : "Enter";
  $("#setup-cmd").textContent = helperCommand(os, addonVersion());
  $("#setup-detail").textContent = detail || "";
  $("#setup").dataset.mode = mode;
  $("#setup").hidden = false;
  if (!helperWatch) helperWatch = setInterval(checkHelper, 2000);
}

function hideSetup() {
  const wasShown = !$("#setup").hidden;
  $("#setup").hidden = true;
  clearInterval(helperWatch);
  helperWatch = null;
  return wasShown;
}

/** Ask the helper for its version; show or hide the setup card to match. */
async function checkHelper() {
  if (document.hidden && helperWatch) return; // check again when the tab is visible
  const probe = new SnmpHost();
  try {
    const hello = await probe.request("hello");
    state.helper = hello;
    if (versionsMatch(hello)) {
      if (hideSetup()) toast("The SNMP helper is ready. You can connect now.");
    } else {
      showSetup(
        "update",
        hello.version
          ? `SNMP Browser is version ${addonVersion()}, but the helper is version ${hello.version}.`
          : `SNMP Browser is version ${addonVersion()}, but the helper is from an older release.`,
      );
    }
  } catch (err) {
    showSetup(err instanceof HostMissingError ? "missing" : "broken", err.message);
  } finally {
    probe.close();
  }
}

async function copySetupCommand() {
  const text = $("#setup-cmd").textContent;
  const btn = $("#btn-copy-cmd");
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Fall back to selecting the command so the user can copy it.
    const range = document.createRange();
    range.selectNodeContents($("#setup-cmd"));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    if (!document.execCommand("copy")) {
      toast("Press ⌘C or Ctrl+C to copy the selected command");
      return;
    }
  }
  btn.textContent = "Copied";
  setTimeout(() => (btn.textContent = "Copy"), 2000);
}

/* =====================================================================
 * MIBs: the bundled standard set plus the user's imports
 * ===================================================================== */

async function loadImportedMibs() {
  const { mibs = [] } = await ext.storage.local.get("mibs");
  return mibs;
}

async function buildMibTree() {
  if (!state.bundled) {
    const res = await fetch(ext.runtime.getURL("mibs/standard.json"));
    state.bundled = await res.json();
  }
  const tree = new MibTree();
  tree.addModules(state.bundled.modules, "bundled");
  const imported = await loadImportedMibs();
  const parsed = [];
  for (const f of imported) {
    try {
      parsed.push(...parseMib(f.text).map((m) => ({ ...m, file: f.file })));
    } catch {
      /* a broken import shouldn't stop the page */
    }
  }
  const { unresolved } = tree.addModules(parsed, "imported");
  state.mib = tree;
  return { unresolved };
}

/** Label for a numeric OID: "ifDescr.3" (or the OID itself). */
function label(oid) {
  return state.mib ? state.mib.resolve(oid).label : oid;
}

/** Turn "ifDescr.3", "IF-MIB::ifDescr.3", ".1.3.6.1" or "1.3.6.1" into a numeric OID. */
function toNumeric(text) {
  const q = (text || "").trim().replace(/^\./, "");
  if (!q) return null;
  if (/^\d+(\.\d+)*$/.test(q)) return q;
  const m = /^([A-Za-z][\w-]*(?:::[A-Za-z][\w-]*)?)((?:\.\d+)*)$/.exec(q);
  if (!m) return null;
  const node = state.mib.find(m[1]);
  return node ? node.oid + m[2] : null;
}

/* =====================================================================
 * Saved agents (storage.local; never community strings or passphrases)
 * ===================================================================== */

const PROFILE_FIELDS = [
  "host", "port", "version", "user", "securityLevel", "authProtocol", "privProtocol", "context", "timeout", "retries",
];

async function loadProfiles() {
  const { profiles = [] } = await ext.storage.local.get("profiles");
  return profiles;
}

async function saveProfiles(profiles) {
  await ext.storage.local.set({ profiles });
}

function formValues() {
  const f = $("#connect-form");
  const out = {};
  for (const name of [...PROFILE_FIELDS, "community", "authKey", "privKey", "profileName"]) {
    const v = f[name].value;
    out[name] = f[name].type === "password" ? v : v.trim();
  }
  return out;
}

function fillForm(p) {
  const f = $("#connect-form");
  for (const k of PROFILE_FIELDS) {
    if (p[k] !== undefined && p[k] !== null) f[k].value = p[k];
  }
  if (p.name !== undefined) f.profileName.value = p.name;
  syncFormHints();
}

function syncFormHints() {
  const f = $("#connect-form");
  const v3 = f.version.value === "3";
  const level = f.securityLevel.value;
  $$(".v12", f).forEach((n) => (n.hidden = v3));
  $$(".v3", f).forEach((n) => (n.hidden = !v3));
  $$(".auth", f).forEach((n) => (n.hidden = !v3 || level === "noAuthNoPriv"));
  $$(".priv", f).forEach((n) => (n.hidden = !v3 || level !== "authPriv"));
  const warn = $("#plain-warning");
  if (!v3) {
    warn.textContent =
      `SNMPv${f.version.value} sends the community string and all data in clear text. ` +
      "Use SNMPv3 with authPriv on untrusted networks.";
    warn.hidden = false;
  } else if (level !== "authPriv") {
    warn.textContent = "Without privacy (authPriv), the agent's data crosses the network unencrypted.";
    warn.hidden = false;
  } else {
    warn.hidden = true;
  }
}

function profileSubtitle(p) {
  const t = parseTarget(p.host);
  const port = p.port || t.port;
  const host = t.host.includes(":") ? `[${t.host}]` : t.host;
  const v = p.version === "3" ? `v3 ${p.user || ""}`.trim() : `v${p.version || "2c"}`;
  return `${host}${port ? ":" + port : ""} · ${v}`;
}

async function renderProfiles(activeName) {
  const profiles = await loadProfiles();
  const list = $("#profile-list");
  list.replaceChildren();
  $("#profile-empty").hidden = profiles.length > 0;
  for (const p of profiles) {
    list.append(
      el(
        "li",
        {
          class: p.name === activeName ? "active" : "",
          title: profileSubtitle(p),
          onclick: () => {
            const f = $("#connect-form");
            fillForm(p);
            f.community.value = f.authKey.value = f.privKey.value = "";
            renderProfiles(p.name);
            const next = p.version === "3"
              ? (p.securityLevel === "noAuthNoPriv" ? $("#btn-connect") : f.authKey)
              : f.community;
            next.focus();
          },
        },
        el("div", { class: "ptext" },
          el("span", { class: "pname", text: p.name }),
          el("span", { class: "phost", text: profileSubtitle(p) })),
        el("button", {
          class: "del",
          title: "Delete",
          text: "✕",
          onclick: async (e) => {
            e.stopPropagation();
            await saveProfiles((await loadProfiles()).filter((x) => x.name !== p.name));
            renderProfiles();
          },
        }),
      ),
    );
  }
}

async function saveCurrentProfile() {
  const v = formValues();
  if (!v.host) {
    toast("Enter an agent first");
    return;
  }
  const name = v.profileName || v.host;
  const profile = { name };
  for (const k of PROFILE_FIELDS) profile[k] = v[k];
  const profiles = (await loadProfiles()).filter((p) => p.name !== name);
  profiles.push(profile);
  profiles.sort((a, b) => a.name.localeCompare(b.name));
  await saveProfiles(profiles);
  $("#connect-form").profileName.value = name;
  renderProfiles(name);
  toast(`Saved “${name}”`);
}

/* =====================================================================
 * Connecting
 * ===================================================================== */

async function connect(ev) {
  ev.preventDefault();
  showError("#connect-error", null);
  const v = formValues();
  const target = parseTarget(v.host);
  const req = {
    host: target.host,
    port: v.port || target.port || undefined,
    version: v.version,
    timeout: v.timeout || undefined,
    retries: v.retries === "" ? undefined : v.retries,
  };
  if (v.version === "3") {
    Object.assign(req, {
      user: v.user,
      securityLevel: v.securityLevel,
      authProtocol: v.authProtocol,
      authKey: v.authKey,
      privProtocol: v.privProtocol,
      privKey: v.privKey,
      context: v.context || undefined,
    });
  } else {
    req.community = v.community || "public";
  }
  if (target.oid) state.pendingOid = target.oid;
  const btn = $("#btn-connect");
  btn.disabled = true;
  btn.textContent = "Connecting…";
  try {
    if (state.host) state.host.close();
    state.host = new SnmpHost();
    state.host.onclose = (err) => {
      if (!$("#view-browse").hidden) {
        toast("Connection to the SNMP helper was lost");
        showConnectView();
        showError("#connect-error", err);
      }
    };
    const [info] = await Promise.all([state.host.request("connect", req), state.mib ? null : buildMibTree()]);
    const f = $("#connect-form");
    f.community.value = f.authKey.value = f.privKey.value = "";
    onConnected(info);
  } catch (err) {
    if (err instanceof HostMissingError) {
      showSetup("missing", err.message);
    } else {
      showError("#connect-error", err);
    }
    if (state.host) state.host.close();
    state.host = null;
  } finally {
    btn.disabled = false;
    btn.textContent = "Connect";
  }
}

function sysValue(info, name) {
  const node = state.mib.find(`SNMPv2-MIB::${name}`);
  const vb = node && info.system.find((x) => x.oid === `${node.oid}.0`);
  return vb || null;
}

function onConnected(info) {
  state.info = info;
  state.results = [];
  state.table = null;

  $("#status").hidden = false;
  $("#btn-disconnect").hidden = false;
  $("#status-server").textContent = info.server;
  $("#status-version").textContent = info.version === "3" ? "SNMPv3" : `SNMPv${info.version}`;
  const sec = $("#status-security");
  if (info.version === "3") {
    sec.textContent = info.securityLevel === "authPriv" ? `🔒 ${info.securityLevel}` : info.securityLevel;
    sec.className = info.securityLevel === "authPriv" ? "chip tls" : "chip insecure";
  } else {
    sec.textContent = "Clear text";
    sec.className = "chip insecure";
  }
  const sysName = sysValue(info, "sysName");
  const who = [sysName && sysName.value, info.who && `as ${info.who}`].filter(Boolean).join(" · ");
  $("#status-who").textContent = who;
  document.title = `${(sysName && sysName.value) || info.server} — SNMP Browser`;

  $("#view-connect").hidden = true;
  $("#view-browse").hidden = false;

  renderTree();
  renderDevice();
  renderMibList();
  renderResults();
  $("#table-view").hidden = true;
  $("#table-empty").hidden = false;
  $("#query-status").textContent = "";
  showError("#query-error", null);

  const pending = state.pendingOid;
  state.pendingOid = null;
  const start = pending ? toNumeric(pending) : null;
  if (start) {
    const node = nearestNode(start);
    if (node) reveal(node);
    const role = node && node.oid === start ? state.mib.role(node) : null;
    if (role === "table" || role === "row") {
      openTable(node);
    } else {
      $("#query-form").oid.value = label(start);
      switchTab("results");
      runQuery("walk");
    }
  } else {
    reveal(state.mib.find("SNMPv2-MIB::system"));
    switchTab("device");
  }
}

async function disconnect() {
  stopWalk();
  if (state.host) {
    state.host.onclose = null;
    try {
      await state.host.request("disconnect");
    } catch {
      /* already gone */
    }
    state.host.close();
  }
  state.host = null;
  showConnectView();
}

function showConnectView() {
  $("#status").hidden = true;
  $("#btn-disconnect").hidden = true;
  $("#view-browse").hidden = true;
  $("#view-connect").hidden = false;
  document.title = "SNMP Browser";
}

/* =====================================================================
 * MIB tree
 * ===================================================================== */

function nodeLabel(node) {
  const sub = node.oid.slice(node.oid.lastIndexOf(".") + 1);
  return el("span", { class: "label" }, node.name || sub, node.name ? el("span", { class: "sub", text: `(${sub})` }) : null);
}

function makeRow(node, depth) {
  const kids = node.children.size > 0;
  const role = state.mib.role(node);
  const li = el("li", { role: "treeitem", class: kids ? "" : "leaf" });
  const row = el(
    "div",
    {
      class: "row",
      title: `${node.module ? node.module + "::" : ""}${node.name || ""}  ${node.oid}`,
      onclick: (e) => {
        if (e.target.closest(".twisty")) toggle(node);
        else selectNode(node, { tab: true });
      },
      ondblclick: () => toggle(node),
    },
    el("span", { class: "twisty" }, icon("chevron")),
    kindIcon(role),
    nodeLabel(node),
  );
  row.setAttribute("style", `--depth:${depth}`);
  li.append(row);
  li._node = node;
  li._depth = depth;
  state.rows.set(node.oid, li);
  return li;
}

function renderTree() {
  const tree = $("#tree");
  tree.replaceChildren();
  state.rows.clear();
  for (const top of state.mib.childrenOf(state.mib.root)) tree.append(makeRow(top, 0));
}

function expand(node) {
  const li = state.rows.get(node.oid);
  if (!li || li.classList.contains("leaf") || li.classList.contains("open")) return;
  li.classList.add("open");
  li.setAttribute("aria-expanded", "true");
  const ul = el("ul", { role: "group" });
  for (const c of state.mib.childrenOf(node)) ul.append(makeRow(c, li._depth + 1));
  li.append(ul);
}

function collapse(node) {
  const li = state.rows.get(node.oid);
  if (!li || !li.classList.contains("open")) return;
  li.classList.remove("open");
  li.setAttribute("aria-expanded", "false");
  const ul = li.querySelector(":scope > ul");
  if (ul) {
    for (const r of ul.querySelectorAll("li")) state.rows.delete(r._node.oid);
    ul.remove();
  }
}

function toggle(node) {
  const li = state.rows.get(node.oid);
  if (li && li.classList.contains("open")) collapse(node);
  else expand(node);
}

/** Expand the tree down to `node`, select it and scroll it into view. */
function reveal(node, opts = {}) {
  if (!node) return;
  const chain = [];
  for (let n = node.parent; n && n !== state.mib.root; n = n.parent) chain.unshift(n);
  for (const n of chain) expand(n);
  selectNode(node, opts);
}

function nearestNode(oid) {
  const r = state.mib.resolve(oid);
  return r.node || null;
}

function selectNode(node, { tab = false } = {}) {
  const prev = state.selected && state.rows.get(state.selected.oid);
  if (prev) prev.querySelector(".row").classList.remove("selected");
  state.selected = node;
  const li = state.rows.get(node.oid);
  if (li) {
    const row = li.querySelector(".row");
    row.classList.add("selected");
    row.scrollIntoView({ block: "nearest" });
  }
  renderObject(node);
  if (tab) switchTab("object");
}

function visibleRows() {
  return $$("#tree li").filter((li) => li.offsetParent !== null);
}

function onTreeKey(e) {
  const node = state.selected;
  if (!node) return;
  const rows = visibleRows();
  const i = rows.findIndex((li) => li._node === node);
  let handled = true;
  if (e.key === "ArrowDown" && i < rows.length - 1) selectNode(rows[i + 1]._node);
  else if (e.key === "ArrowUp" && i > 0) selectNode(rows[i - 1]._node);
  else if (e.key === "ArrowRight") {
    const li = rows[i];
    if (li && !li.classList.contains("open") && !li.classList.contains("leaf")) expand(node);
    else if (rows[i + 1] && rows[i + 1]._node.parent === node) selectNode(rows[i + 1]._node);
  } else if (e.key === "ArrowLeft") {
    const li = rows[i];
    if (li && li.classList.contains("open")) collapse(node);
    else if (node.parent && node.parent !== state.mib.root) selectNode(node.parent);
  } else if (e.key === "Enter") primaryAction(node);
  else handled = false;
  if (handled) e.preventDefault();
}

function find(text) {
  const oid = toNumeric(text);
  if (!oid) {
    // Fall back to a case-insensitive name prefix search.
    const q = text.trim().toLowerCase();
    for (const [name, list] of state.mib.byName) {
      if (name && name.toLowerCase().startsWith(q)) {
        reveal(list[0], { tab: true });
        return;
      }
    }
    toast(`No object named “${text}”`);
    return;
  }
  const node = nearestNode(oid);
  if (!node) {
    toast(`${oid} isn't in any loaded MIB`);
    return;
  }
  reveal(node, { tab: true });
  if (node.oid !== oid) {
    // An instance or an unknown OID below a known node: offer it as a query.
    $("#query-form").oid.value = label(oid);
  }
}

/* =====================================================================
 * Object tab
 * ===================================================================== */

/** What "Get" and "Walk" should query for a MIB node. */
function queryTarget(node) {
  const role = state.mib.role(node);
  if (role === "scalar") return { get: `${node.oid}.0`, walk: node.oid };
  return { get: null, walk: node.oid };
}

function primaryAction(node) {
  const role = state.mib.role(node);
  if (role === "table" || role === "row") openTable(node);
  else if (role === "scalar") runOn(node, "get");
  else runOn(node, "walk");
}

function runOn(node, op) {
  const t = queryTarget(node);
  $("#query-form").oid.value = label(op === "get" ? t.get : t.walk);
  switchTab("results");
  runQuery(op);
}

function renderObject(node) {
  const mib = state.mib;
  const role = mib.role(node);
  const info = mib.typeInfo(node);
  $("#object-empty").hidden = true;
  $("#object").hidden = false;
  $("#object-icon").replaceChildren(kindIcon(role));
  $("#object-icon").className = "kind-icon";
  $("#object-name").textContent = node.name || node.oid;
  $("#object-oid").textContent = node.oid;

  const chips = $("#object-chips");
  chips.replaceChildren();
  const roleText = { oid: "OID", object: "object", compliance: "compliance" }[role] || role;
  for (const c of [roleText, info.tc || info.syntax, node.access, node.status !== "current" ? node.status : null]) {
    if (c) chips.append(el("span", { class: "chip", text: c }));
  }

  const t = queryTarget(node);
  $("#btn-obj-get").disabled = !t.get;
  $("#btn-obj-get").textContent = t.get ? `Get ${node.name || ""}.0` : "Get";
  $("#btn-obj-walk").textContent = role === "column" ? "Walk column" : "Walk";
  $("#btn-obj-table").hidden = !["table", "row", "column"].includes(role);

  const body = $("#object-body");
  body.replaceChildren();
  const add = (k, v) => {
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)) return;
    body.append(el("tr", {}, el("td", { class: "name", text: k }), el("td", { class: "vals" }, v)));
  };
  add("Name", node.module ? `${node.module}::${node.name}` : node.name);
  add("OID", el("code", { text: node.oid }));
  add("Path", pathOf(node));
  if (node.kind === "object") {
    let syntax = info.syntax || "";
    if (info.tc && info.tc !== info.syntax) syntax += ` (${info.tc})`;
    if (info.base && info.base !== info.syntax && !["SEQUENCE", "SEQUENCE OF"].includes(info.base)) {
      syntax += ` → ${info.base}`;
    }
    if (node.entry) syntax = `SEQUENCE OF ${node.entry}`;
    add("Syntax", syntax);
    if (info.range) add("Range", info.range);
    if (info.hint) add("Display hint", el("code", { text: info.hint }));
    if (info.enums) {
      add("Values", el("div", { class: "enum-list" },
        Object.entries(info.enums).map(([n, name]) => el("span", { class: "chip", text: `${name}(${n})` }))));
    }
    add("Units", node.units);
    add("Access", node.access);
  }
  add("Status", node.status);
  if (role === "row") {
    const idx = mib.indexOf(node).filter(Boolean).map((n) => n.name);
    add(node.augments ? "Augments" : "Index", node.augments ? `${node.augments} (index ${idx.join(", ")})` : idx.join(", "));
  }
  if (role === "table") {
    const entry = mib.childrenOf(node)[0];
    if (entry) add("Index", mib.indexOf(entry).filter(Boolean).map((n) => n.name).join(", "));
  }
  if (node.objects) add("Objects", node.objects.join(", "));
  if (node.description) add("Description", el("div", { class: "desc", text: node.description }));
}

function pathOf(node) {
  const parts = [];
  for (let n = node; n && n !== state.mib.root; n = n.parent) parts.unshift(n.name || n.oid.split(".").pop());
  return parts.join(".");
}

/* =====================================================================
 * Results tab: GET / GETNEXT / walk
 * ===================================================================== */

function formatVarbind(vb) {
  const r = state.mib.resolve(vb.oid);
  const node = r.node && r.node.kind === "object" ? r.node : null;
  const info = node ? state.mib.typeInfo(node) : {};
  const f = formatValue(vb, info, (oid) => label(oid), node && node.units);
  return { label: r.label, node: r.node, ...f };
}

function resultRow(vb) {
  const f = formatVarbind(vb);
  const row = el(
    "tr",
    {
      title: f.node && f.node.description ? f.node.description.slice(0, 400) : "",
      onclick: () => f.node && reveal(f.node),
    },
    el("td", {}, el("span", { class: "name" }, kindIcon(f.node ? state.mib.role(f.node) : "oid"), f.label)),
    el("td", { class: "oid", text: vb.oid }),
    el("td", { class: "type", text: vb.type }),
    el("td", { class: f.missing ? "value missing" : "value" }, f.text, f.note ? el("span", { class: "note", text: f.note }) : null),
  );
  row._vb = vb;
  row._search = `${f.label} ${vb.oid} ${f.text}`.toLowerCase();
  return row;
}

function renderResults() {
  const body = $("#results tbody");
  body.replaceChildren(...state.results.map(resultRow));
  applyResultsFilter();
  $("#btn-export-results").disabled = !state.results.length;
}

function appendResults(vbs) {
  state.results.push(...vbs);
  const frag = document.createDocumentFragment();
  for (const vb of vbs) frag.append(resultRow(vb));
  $("#results tbody").append(frag);
  applyResultsFilter();
  $("#btn-export-results").disabled = !state.results.length;
}

function applyResultsFilter() {
  const q = $("#results-filter").value.trim().toLowerCase();
  for (const tr of $$("#results tbody tr")) tr.hidden = q && !tr._search.includes(q);
}

function setBusy(on) {
  for (const b of ["#btn-get", "#btn-next", "#btn-walk"]) $(b).disabled = on;
  $("#btn-stop").hidden = !on;
}

function stopWalk() {
  if (state.busy) state.busy.stop = true;
}

/**
 * Walk `oid` with the helper's paged walk, calling onRows(varbinds) per page.
 * Returns { count, done, stopped }.
 */
async function walk(oid, { limit = 10000, onRows, job }) {
  let after = null;
  let count = 0;
  while (true) {
    const page = Math.min(500, limit - count);
    const res = await state.host.request("walk", { oid, after, limit: page });
    count += res.varbinds.length;
    onRows(res.varbinds);
    if (res.done) return { count, done: true, stopped: false };
    if (job.stop) return { count, done: false, stopped: true };
    if (count >= limit) return { count, done: false, stopped: false };
    after = res.after;
  }
}

async function runQuery(op) {
  if (state.busy || !state.host) return;
  const f = $("#query-form");
  const text = f.oid.value.trim();
  const oid = toNumeric(text);
  showError("#query-error", null);
  if (!oid) {
    showError("#query-error", new Error(text ? `Unknown object or OID: ${text}` : "Enter an OID or an object name."));
    return;
  }
  const status = $("#query-status");
  const job = { stop: false };
  state.busy = job;
  setBusy(true);
  const t0 = performance.now();
  try {
    if (op === "get") {
      const res = await state.host.request("get", { oids: [oid] });
      appendResults(res.varbinds);
      status.textContent = "";
    } else if (op === "next") {
      const res = await state.host.request("next", { oid });
      appendResults(res.varbinds);
      const vb = res.varbinds[0];
      // Step through the MIB by pressing Get next repeatedly.
      if (vb && vb.type !== "endOfMibView") f.oid.value = label(vb.oid);
      status.textContent = vb && vb.type === "endOfMibView" ? "End of the MIB view" : "";
    } else {
      const limit = Math.max(1, Number(f.limit.value) || 10000);
      const name = label(oid);
      const r = await walk(oid, {
        limit,
        job,
        onRows: (vbs) => {
          appendResults(vbs);
          status.textContent = `Walking ${name}… ${fmtInt(state.results.length)} objects`;
        },
      });
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      status.textContent = r.stopped
        ? `Stopped after ${fmtInt(r.count)} objects`
        : r.done
          ? `Walked ${fmtInt(r.count)} object${r.count === 1 ? "" : "s"} under ${name} in ${secs} s`
          : `Stopped at the ${fmtInt(limit)}-row limit`;
    }
  } catch (err) {
    showError("#query-error", err);
    status.textContent = "";
  } finally {
    state.busy = null;
    setBusy(false);
  }
}

function exportResults() {
  const rows = state.results.map((vb) => {
    const f = formatVarbind(vb);
    return [f.label, vb.oid, vb.type, f.text, vb.hex ?? ""];
  });
  download(`snmp-${safeFileName(state.info.server)}.csv`, toCsv(["name", "oid", "type", "value", "hex"], rows), "text/csv");
}

/* =====================================================================
 * Table tab
 * ===================================================================== */

function tableNodes(node) {
  const mib = state.mib;
  const role = mib.role(node);
  const table = role === "table" ? node : role === "row" ? node.parent : role === "column" ? node.parent.parent : null;
  if (!table) return null;
  const entry = role === "row" ? node : mib.childrenOf(table)[0];
  if (!entry) return null;
  return { table, entry };
}

async function openTable(node) {
  const t = tableNodes(node);
  if (!t || !state.host) return;
  if (state.busy) stopWalk();
  const mib = state.mib;
  const { table, entry } = t;
  const columns = mib.childrenOf(entry).filter((c) => c.kind === "object");
  const index = mib.indexOf(entry).map((n) => n && { name: n.name, info: mib.typeInfo(n) });
  // IMPLIED (variable-length last index without a length prefix).
  if (index.length && index.every(Boolean) && mib.indexRow(entry)?.implied) index[index.length - 1].implied = true;
  state.table = { node: table, entry, columns, index: index.every(Boolean) ? index : null, rows: new Map() };

  switchTab("table");
  $("#table-empty").hidden = true;
  $("#table-view").hidden = false;
  $("#table-title").textContent = table.name;
  showError("#table-error", null);
  const thead = $("#snmp-table thead");
  const idxHead = state.table.index ? state.table.index.map((i) => el("th", { class: "idx", text: i.name })) : [el("th", { class: "idx", text: "index" })];
  // Only columns the agent can return (not-accessible columns are index-only).
  const shown = columns.filter((c) => c.access !== "not-accessible");
  state.table.shown = shown;
  thead.replaceChildren(el("tr", {}, idxHead, shown.map((c) => el("th", { text: c.name, title: c.description ? c.description.slice(0, 300) : "" }))));
  $("#snmp-table tbody").replaceChildren();
  $("#btn-export-table").disabled = true;

  const status = $("#table-status");
  status.textContent = `Walking ${entry.name}…`;
  const job = { stop: false };
  state.busy = job;
  $("#btn-table-stop").hidden = false;
  setBusy(true);
  const t0 = performance.now();
  try {
    let pending = 0;
    const r = await walk(entry.oid, {
      limit: 200000,
      job,
      onRows: (vbs) => {
        pending += vbs.length;
        for (const vb of vbs) addTableCell(vb);
        status.textContent = `${fmtInt(state.table.rows.size)} rows…`;
      },
    });
    renderTableBody();
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    status.textContent = `${fmtInt(state.table.rows.size)} row${state.table.rows.size === 1 ? "" : "s"} · ${fmtInt(pending)} values in ${secs} s${r.stopped ? " (stopped)" : ""}`;
    $("#btn-export-table").disabled = !state.table.rows.size;
  } catch (err) {
    showError("#table-error", err);
    renderTableBody();
    status.textContent = "";
  } finally {
    state.busy = null;
    $("#btn-table-stop").hidden = true;
    setBusy(false);
  }
}

function addTableCell(vb) {
  const t = state.table;
  const rest = vb.oid.slice(t.entry.oid.length + 1).split(".");
  const col = rest[0];
  const suffix = rest.slice(1);
  const key = suffix.join(".");
  let row = t.rows.get(key);
  if (!row) {
    row = { suffix, cells: new Map() };
    t.rows.set(key, row);
  }
  row.cells.set(col, vb);
}

function renderTableBody() {
  const t = state.table;
  const keys = [...t.rows.keys()].sort(compareOids);
  const frag = document.createDocumentFragment();
  for (const key of keys) {
    const row = t.rows.get(key);
    frag.append(el("tr", {}, tableRowCells(row).map((c) => el("td", { class: c.cls, title: c.title || "" }, c.text))));
  }
  $("#snmp-table tbody").replaceChildren(frag);
}

function tableRowCells(row) {
  const t = state.table;
  const cells = [];
  const decoded = t.index ? decodeIndex(row.suffix, t.index) : null;
  if (decoded) for (const d of decoded) cells.push({ cls: "idx", text: d.value });
  else {
    for (let i = 0; i < (t.index ? t.index.length : 1); i++) cells.push({ cls: "idx", text: i === 0 ? row.suffix.join(".") : "" });
  }
  for (const c of t.shown) {
    const sub = c.oid.slice(c.oid.lastIndexOf(".") + 1);
    const vb = row.cells.get(sub);
    if (!vb) {
      cells.push({ cls: "missing", text: "" });
      continue;
    }
    const f = formatValue(vb, state.mib.typeInfo(c), (oid) => label(oid), c.units);
    cells.push({ cls: f.missing ? "missing" : "", text: f.text, title: f.note || vb.oid });
  }
  return cells;
}

function exportTable() {
  const t = state.table;
  if (!t) return;
  const head = [...(t.index ? t.index.map((i) => i.name) : ["index"]), ...t.shown.map((c) => c.name)];
  const keys = [...t.rows.keys()].sort(compareOids);
  const rows = keys.map((k) => tableRowCells(t.rows.get(k)).map((c) => c.text));
  download(`${safeFileName(t.node.name)}-${safeFileName(state.info.server)}.csv`, toCsv(head, rows), "text/csv");
}

/* =====================================================================
 * Device tab
 * ===================================================================== */

function renderDevice() {
  const info = state.info;
  const get = (name) => sysValue(info, name);
  const objectId = get("sysObjectID");
  const uptime = get("sysUpTime");
  const services = get("sysServices");

  const stat = (k, v, title) => el("div", { class: "stat", title: title || "" }, el("div", { class: "k", text: k }), el("div", { class: "v", text: v || "—" }));
  const vendor = objectId ? vendorFor(objectId.value) : null;
  const helper = state.helper ? `${state.helper.version} (pysnmp ${state.helper.pysnmp})` : "";
  $("#device-summary").replaceChildren(
    stat("Name", get("sysName")?.value),
    stat("Vendor", vendor, objectId ? objectId.value : ""),
    stat("Uptime", uptime ? formatTimeTicks(uptime.value) : null),
    stat("Location", get("sysLocation")?.value),
    stat("Contact", get("sysContact")?.value),
    stat("Agent", `${info.server}${info.address && !info.server.startsWith(info.address) ? ` (${info.address})` : ""}`),
    stat("SNMP", info.version === "3" ? `v3 · ${info.who} · ${info.securityLevel}` : `v${info.version} · community`),
    stat("Versions", `extension ${addonVersion() || "?"} · helper ${helper || "?"}`),
  );

  const sys = $("#device-system");
  sys.replaceChildren();
  const orRows = [];
  for (const vb of info.system) {
    const f = formatVarbind(vb);
    if (f.node && f.node.parent && f.node.parent.name === "sysOREntry") {
      orRows.push({ vb, f });
      continue;
    }
    let text = f.text;
    if (services && vb.oid === services.oid) {
      text = `${vb.value} (${decodeServices(vb.value).join(", ") || "none"})`;
    }
    sys.append(el("tr", {}, el("td", { class: "name", text: f.label }), el("td", { class: "vals desc" }, text, f.note ? el("span", { class: "muted small", text: `  ${f.note}` }) : null)));
  }

  // sysORTable: group by index, show sysORID → label and sysORDescr.
  const byIndex = new Map();
  for (const { vb, f } of orRows) {
    const idx = vb.oid.split(".").pop();
    const e = byIndex.get(idx) || {};
    e[f.node.name] = vb;
    byIndex.set(idx, e);
  }
  const orBody = $("#device-or");
  orBody.replaceChildren();
  for (const e of byIndex.values()) {
    const id = e.sysORID ? label(e.sysORID.value) : "";
    orBody.append(el("tr", {}, el("td", { class: "name", text: id, title: e.sysORID ? e.sysORID.value : "" }), el("td", { class: "vals", text: e.sysORDescr ? e.sysORDescr.value || "" : "" })));
  }
  $("#device-or-wrap").hidden = byIndex.size === 0;

  const eng = $("#device-engine");
  eng.replaceChildren();
  for (const vb of info.engine || []) {
    const f = formatVarbind(vb);
    const text = vb.type === "OctetString" && vb.value === null ? hexDump(vb.hex, "") : f.text;
    eng.append(el("tr", {}, el("td", { class: "name", text: f.label }), el("td", { class: "vals", text })));
  }
  $("#device-engine-wrap").hidden = !(info.engine && info.engine.length);
}

/* =====================================================================
 * MIBs tab
 * ===================================================================== */

function renderMibList() {
  const q = $("#mib-filter").value.trim().toLowerCase();
  const mods = [...state.mib.modules.values()].sort((a, b) =>
    a.source === b.source ? a.name.localeCompare(b.name) : a.source === "imported" ? -1 : 1);
  const body = $("#mib-body");
  body.replaceChildren();
  let shown = 0;
  for (const m of mods) {
    if (q && !m.name.toLowerCase().includes(q)) continue;
    shown++;
    body.append(el("tr", {},
      el("td", { class: "name", text: m.name }),
      el("td", { class: "num", text: fmtInt(m.count) }),
      el("td", { class: "src" }, el("span", { class: m.source === "imported" ? "chip tls" : "chip", text: m.source })),
      el("td", { class: "act" }, m.source === "imported"
        ? el("button", { class: "del", title: `Remove ${m.name}`, text: "✕", onclick: () => removeMib(m.name) })
        : null)));
  }
  $("#mib-count").textContent = `${shown} of ${mods.length} modules`;
}

async function importMibs(files) {
  const imported = await loadImportedMibs();
  const added = [];
  const problems = [];
  for (const file of files) {
    const text = await file.text();
    let mods;
    try {
      mods = parseMib(text);
    } catch (err) {
      problems.push(`${file.name}: ${err.message}`);
      continue;
    }
    if (!mods.length) {
      problems.push(`${file.name}: no "DEFINITIONS ::= BEGIN" module found`);
      continue;
    }
    for (const m of mods) {
      if (state.mib.modules.get(m.name)?.source === "bundled") {
        problems.push(`${m.name} is already bundled`);
      }
    }
    const names = mods.map((m) => m.name);
    // Replace earlier imports of the same modules.
    for (let i = imported.length - 1; i >= 0; i--) {
      if (imported[i].modules.some((n) => names.includes(n))) imported.splice(i, 1);
    }
    imported.push({ file: file.name, modules: names, text });
    added.push(...names);
  }
  await ext.storage.local.set({ mibs: imported });
  await reloadMibs(added, problems);
}

async function removeMib(name) {
  const imported = (await loadImportedMibs()).filter((f) => !f.modules.includes(name));
  await ext.storage.local.set({ mibs: imported });
  await reloadMibs([], []);
  toast(`Removed ${name}`);
}

async function reloadMibs(added, problems) {
  const { unresolved } = await buildMibTree();
  const msgs = [...problems];
  if (unresolved.length) {
    const mods = [...new Set(unresolved.map((u) => u.split("::")[0]))];
    msgs.push(
      `${unresolved.length} object${unresolved.length === 1 ? "" : "s"} in ${mods.join(", ")} couldn't be placed in the tree. ` +
        "Import the MIBs they IMPORT from.",
    );
  }
  const box = $("#mib-message");
  box.textContent = msgs.join("\n");
  box.hidden = !msgs.length;
  if (added.length) toast(`Imported ${added.join(", ")}`);
  const sel = state.selected && state.selected.oid;
  renderMibList();
  if (state.info) {
    renderTree();
    const n = sel && state.mib.find(sel);
    if (n) reveal(n);
    renderResults();
    renderDevice();
  }
}

/* =====================================================================
 * Layout and wiring
 * ===================================================================== */

function switchTab(name) {
  for (const b of $$(".tabs button")) b.classList.toggle("active", b.dataset.tab === name);
  for (const p of $$(".tab-panel")) p.hidden = p.dataset.panel !== name;
}

function setupSplitter() {
  const splitter = $("#splitter");
  const pane = $(".tree-pane");
  pane.style.width = `${Number(localStorage.getItem("treeWidth")) || 340}px`;
  splitter.addEventListener("pointerdown", (e) => {
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add("drag");
    const move = (ev) => {
      const w = Math.min(Math.max(ev.clientX, 200), window.innerWidth - 400);
      pane.style.width = `${w}px`;
    };
    const up = () => {
      splitter.classList.remove("drag");
      splitter.removeEventListener("pointermove", move);
      splitter.removeEventListener("pointerup", up);
      try {
        localStorage.setItem("treeWidth", parseInt(pane.style.width, 10));
      } catch {
        /* ignore */
      }
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up);
  });
}

/** Prefill the form from #target (address-bar keyword or ext+snmp:// link). */
function applyHashTarget() {
  const raw = decodeURIComponent(location.hash.slice(1));
  if (!raw) return;
  const t = parseTarget(raw);
  if (!t.host) return;
  const f = $("#connect-form");
  f.host.value = t.host.includes(":") ? `[${t.host}]` : t.host;
  if (t.port) f.port.value = t.port;
  if (t.securityName !== undefined) {
    if (f.version.value === "3") f.user.value = t.securityName;
    else f.community.value = t.securityName;
  }
  state.pendingOid = t.oid || null;
  syncFormHints();
  const next = f.version.value === "3" ? (f.user.value ? f.authKey : f.user) : t.securityName ? $("#btn-connect") : f.community;
  next.focus();
}

function init() {
  const f = $("#connect-form");
  f.addEventListener("submit", connect);
  f.version.addEventListener("change", syncFormHints);
  f.securityLevel.addEventListener("change", syncFormHints);
  f.host.addEventListener("change", () => {
    const t = parseTarget(f.host.value);
    if (t.port && !f.port.value) f.port.value = t.port;
  });
  $("#btn-save").addEventListener("click", saveCurrentProfile);
  $("#btn-disconnect").addEventListener("click", disconnect);

  $("#tree").addEventListener("keydown", onTreeKey);
  $("#find").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.value.trim()) find(e.target.value.trim());
  });
  for (const b of $$(".tabs button")) b.addEventListener("click", () => switchTab(b.dataset.tab));
  for (const b of $$("[data-goto]")) b.addEventListener("click", () => {
    const n = state.mib && state.mib.find(b.dataset.goto);
    if (n) {
      reveal(n);
      openTable(n);
    }
  });

  $("#btn-obj-get").addEventListener("click", () => state.selected && runOn(state.selected, "get"));
  $("#btn-obj-walk").addEventListener("click", () => state.selected && runOn(state.selected, "walk"));
  $("#btn-obj-table").addEventListener("click", () => state.selected && openTable(state.selected));
  $("#btn-copy-oid").addEventListener("click", () => state.selected && copy(state.selected.oid, "OID copied"));

  const q = $("#query-form");
  q.addEventListener("submit", (e) => {
    e.preventDefault();
    runQuery("get");
  });
  $("#btn-next").addEventListener("click", () => runQuery("next"));
  $("#btn-walk").addEventListener("click", () => runQuery("walk"));
  $("#btn-stop").addEventListener("click", stopWalk);
  $("#btn-clear").addEventListener("click", () => {
    state.results = [];
    renderResults();
    $("#query-status").textContent = "";
  });
  $("#results-filter").addEventListener("input", applyResultsFilter);
  $("#btn-export-results").addEventListener("click", exportResults);

  $("#btn-table-stop").addEventListener("click", stopWalk);
  $("#btn-table-refresh").addEventListener("click", () => state.table && openTable(state.table.node));
  $("#btn-export-table").addEventListener("click", exportTable);

  $("#mib-file").addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (files.length) await importMibs(files);
  });
  $("#mib-filter").addEventListener("input", renderMibList);

  setupSplitter();
  syncFormHints();
  renderProfiles();
  applyHashTarget();
  window.addEventListener("hashchange", applyHashTarget);

  // Load MIBs in the background so the first connect is quick.
  buildMibTree().catch(() => {});

  // Check the helper up front, so a missing or outdated one is reported
  // (with the command that fixes it) before the user types a secret.
  $("#btn-copy-cmd").addEventListener("click", copySetupCommand);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && helperWatch) checkHelper();
  });
  checkHelper();
}

init();
