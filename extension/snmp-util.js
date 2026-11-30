/* SNMP helpers that don't touch the DOM: value formatting, table indexes,
 * snmp:// URLs and CSV export. Runs in the page and under Node (tests).
 */

/* --------------------------------------------------------------- targets */

/**
 * Parse what the user typed in the Agent box or after the `snmp` keyword:
 *   host, host:port, [v6]:port, udp:host:port, snmp://[user@]host[:port][/oid]
 * (RFC 4088). Returns { host, port, securityName, oid }.
 */
export function parseTarget(raw) {
  let s = (raw || "").trim();
  const out = { host: "", port: undefined, securityName: undefined, oid: undefined };
  if (!s) return out;
  s = s.replace(/^(?:ext\+|web\+)?snmp:\/\//i, "snmp://");
  if (s.startsWith("snmp://")) {
    s = s.slice(7);
    const slash = s.indexOf("/");
    if (slash >= 0) {
      const path = decodeURIComponent(s.slice(slash + 1)).replace(/^\.|\.$/g, "");
      // snmp://host/1.3.6.1.2.1.1 (we ignore RFC 4088 context;oid forms beyond the oid)
      const oid = path.split(/[;/]/).pop();
      if (oid) out.oid = oid;
      s = s.slice(0, slash);
    }
    const at = s.lastIndexOf("@");
    if (at >= 0) {
      out.securityName = decodeURIComponent(s.slice(0, at));
      s = s.slice(at + 1);
    }
  }
  s = s.replace(/^udp6?:/i, "");
  const v6 = s.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6) {
    out.host = v6[1];
    if (v6[2]) out.port = Number(v6[2]);
    return out;
  }
  const colons = (s.match(/:/g) || []).length;
  if (colons === 1) {
    const [h, p] = s.split(":");
    out.host = h;
    if (/^\d+$/.test(p)) out.port = Number(p);
  } else {
    out.host = s; // a bare IPv6 address or a host name
  }
  return out;
}

/* ----------------------------------------------------------------- bytes */

export function hexToBytes(hex) {
  const out = new Uint8Array((hex || "").length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export function hexDump(hex, sep = " ") {
  return (hex || "").replace(/(..)(?=.)/g, `$1${sep}`);
}

/**
 * Apply an RFC 2579 octet-string DISPLAY-HINT, e.g. "1x:", "255a",
 * "1d.1d.1d.1d", "2d-1d-1d,1d:1d:1d.1d,1a1d:1d". Returns null if the hint
 * can't be parsed.
 */
export function applyOctetHint(hint, bytes) {
  const specs = [];
  const re = /(\*?)(\d+)([xdoat])([^0-9*]?)([^0-9*]?)/y;
  let m;
  re.lastIndex = 0;
  while (re.lastIndex < hint.length) {
    m = re.exec(hint);
    if (!m) return null;
    specs.push({ star: m[1] === "*", len: Number(m[2]), fmt: m[3], sep: m[4], term: m[5] });
  }
  if (!specs.length) return null;
  let out = "";
  let i = 0;
  let k = 0;
  while (i < bytes.length) {
    const spec = specs[Math.min(k, specs.length - 1)];
    let repeat = 1;
    if (spec.star) repeat = bytes[i++];
    for (let r = 0; r < repeat && i < bytes.length; r++) {
      const chunk = bytes.slice(i, i + spec.len);
      i += chunk.length;
      if (spec.fmt === "a" || spec.fmt === "t") {
        out += new TextDecoder(spec.fmt === "t" ? "utf-8" : "latin1").decode(chunk);
      } else {
        let n = 0n;
        for (const b of chunk) n = (n << 8n) | BigInt(b);
        const base = spec.fmt === "x" ? 16 : spec.fmt === "o" ? 8 : 10;
        let text = n.toString(base);
        if (spec.fmt === "x" && text.length < chunk.length * 2) text = text.padStart(chunk.length * 2, "0");
        out += text;
      }
      const last = i >= bytes.length;
      if (!last && spec.sep && !(spec.star && r === repeat - 1 && spec.term)) out += spec.sep;
    }
    if (spec.star && spec.term && i < bytes.length) out += spec.term;
    k++;
  }
  return out;
}

/** Apply an INTEGER DISPLAY-HINT ("d-2" → implied decimal point, "x", "o", "b"). */
export function applyIntegerHint(hint, value) {
  const m = /^([dxob])(?:-(\d+))?$/.exec(hint || "");
  if (!m) return null;
  let n;
  try {
    n = BigInt(value);
  } catch {
    return null;
  }
  if (m[1] === "x") return n.toString(16);
  if (m[1] === "o") return n.toString(8);
  if (m[1] === "b") return n.toString(2);
  const places = Number(m[2] || 0);
  if (!places) return n.toString();
  const neg = n < 0n;
  const digits = (neg ? -n : n).toString().padStart(places + 1, "0");
  return `${neg ? "-" : ""}${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

/** TimeTicks (hundredths of a second) → "3 days, 4:05:06.07". */
export function formatTimeTicks(ticks) {
  let t = Number(ticks);
  if (!Number.isFinite(t)) return String(ticks);
  const cs = t % 100;
  t = Math.floor(t / 100);
  const s = t % 60;
  t = Math.floor(t / 60);
  const m = t % 60;
  t = Math.floor(t / 60);
  const h = t % 24;
  const d = Math.floor(t / 24);
  const two = (x) => String(x).padStart(2, "0");
  const clock = `${h}:${two(m)}:${two(s)}.${two(cs)}`;
  return d ? `${d} day${d === 1 ? "" : "s"}, ${clock}` : clock;
}

/** SNMPv2-TC DateAndTime (8 or 11 octets) → "2026-11-30 12:07:05.3 +01:00". */
export function formatDateAndTime(bytes) {
  if (bytes.length !== 8 && bytes.length !== 11) return null;
  const year = (bytes[0] << 8) | bytes[1];
  const two = (x) => String(x).padStart(2, "0");
  let s = `${year}-${two(bytes[2])}-${two(bytes[3])} ${two(bytes[4])}:${two(bytes[5])}:${two(bytes[6])}.${bytes[7]}`;
  if (bytes.length === 11) s += ` ${String.fromCharCode(bytes[8])}${two(bytes[9])}:${two(bytes[10])}`;
  return s;
}

const BIG = /^-?\d{4,}$/;

/** "1234567" → "1,234,567" (works for Counter64 strings too). */
export function groupDigits(s) {
  return BIG.test(s) ? s.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : s;
}

/**
 * Format a varbind value for display using MIB information.
 *   vb:   { oid, type, value, hex }     (from the helper)
 *   info: tree.typeInfo(node) or {}     ({ tc, enums, hint, ... })
 *   resolveOid: (oid) => label          (for OBJECT IDENTIFIER values)
 * Returns { text, note } where note is an optional secondary rendering.
 */
export function formatValue(vb, info = {}, resolveOid = null, units = null) {
  const t = vb.type;
  if (t === "noSuchObject" || t === "noSuchInstance" || t === "endOfMibView") return { text: t, missing: true };
  if (t === "Null") return { text: "NULL" };
  if (t === "OctetString" || t === "Opaque" || t === "Bits") {
    const bytes = hexToBytes(vb.hex || "");
    if (t === "Bits" || info.base === "BITS") return formatBits(bytes, info.enums);
    if (info.tc === "DateAndTime") {
      const dt = formatDateAndTime(bytes);
      if (dt) return { text: dt, note: hexDump(vb.hex) };
    }
    if (info.hint && !/^\d+a$/.test(info.hint) && !/^\d+t$/.test(info.hint)) {
      const hinted = applyOctetHint(info.hint, bytes);
      if (hinted !== null && bytes.length) return { text: hinted };
    }
    if (vb.value !== null && vb.value !== undefined) return { text: vb.value };
    if (!bytes.length) return { text: "" };
    if (bytes.length === 6 && (info.tc === "PhysAddress" || info.tc === "MacAddress" || !info.tc)) {
      return { text: hexDump(vb.hex, ":"), note: "hex" };
    }
    return { text: hexDump(vb.hex), note: "hex" };
  }
  if (t === "ObjectIdentifier") {
    const label = resolveOid ? resolveOid(vb.value) : null;
    return label && label !== vb.value ? { text: label, note: vb.value } : { text: vb.value };
  }
  if (t === "TimeTicks") return { text: formatTimeTicks(vb.value), note: `${vb.value} ticks` };
  if (t === "IpAddress") return { text: vb.value ?? hexDump(vb.hex) };
  // Numbers
  if (info.enums && info.enums[vb.value] !== undefined) return { text: `${info.enums[vb.value]}(${vb.value})` };
  if (info.hint) {
    const hinted = applyIntegerHint(info.hint, vb.value);
    if (hinted !== null) return { text: units ? `${hinted} ${units}` : hinted };
  }
  const text = groupDigits(String(vb.value));
  return { text: units ? `${text} ${units}` : text };
}

function formatBits(bytes, enums = {}) {
  const set = [];
  for (let i = 0; i < bytes.length * 8; i++) {
    if (bytes[i >> 3] & (0x80 >> (i & 7))) set.push(enums[i] ? `${enums[i]}(${i})` : String(i));
  }
  return { text: set.length ? set.join(" ") : "(none)", note: hexDump(Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")) };
}

/* ---------------------------------------------------------- table indexes */

/**
 * Decode the instance part of a table column OID according to the row's
 * INDEX objects. `indexInfo` is a list of { name, info, implied } where
 * `info` is MibTree.typeInfo() of the index object.
 * Returns [{ name, value }] (value is a display string), or null when the
 * suffix doesn't fit (then show the raw suffix).
 */
export function decodeIndex(suffix, indexInfo) {
  const sub = suffix.map(Number);
  let i = 0;
  const out = [];
  for (let k = 0; k < indexInfo.length; k++) {
    const { name, info = {}, implied } = indexInfo[k];
    const last = k === indexInfo.length - 1;
    const base = info.base;
    const tc = info.tc || info.syntax;
    if (i >= sub.length) return null;
    if (base === "IpAddress" || tc === "IpAddress") {
      if (i + 4 > sub.length) return null;
      out.push({ name, value: sub.slice(i, i + 4).join(".") });
      i += 4;
    } else if (base === "OCTET STRING" || base === "OBJECT IDENTIFIER") {
      let len;
      const fixed = /^\(SIZE\((\d+)\)\)$/.exec((info.range || "").replace(/\s/g, ""));
      if (fixed) len = Number(fixed[1]);
      else if (implied && last) len = sub.length - i;
      else len = sub[i++];
      if (i + len > sub.length || sub.slice(i, i + len).some((b) => base === "OCTET STRING" && b > 255)) return null;
      const part = sub.slice(i, i + len);
      i += len;
      if (base === "OBJECT IDENTIFIER") out.push({ name, value: part.join(".") });
      else out.push({ name, value: octetIndexText(part, info) });
    } else {
      // INTEGER-like: one sub-identifier
      const v = sub[i++];
      out.push({ name, value: info.enums && info.enums[v] ? `${info.enums[v]}(${v})` : String(v) });
    }
  }
  return i === sub.length ? out : null;
}

function octetIndexText(bytes, info) {
  // InetAddress: rendered according to the preceding InetAddressType.
  if (info.tc === "InetAddress" || info.syntax === "InetAddress") {
    if (bytes.length === 4) return bytes.join(".");
    if (bytes.length === 16) return ipv6(bytes);
  }
  if (info.hint) {
    const s = applyOctetHint(info.hint, Uint8Array.from(bytes));
    if (s !== null) return s;
  }
  if (bytes.length && bytes.every((b) => b >= 32 && b < 127)) return String.fromCharCode(...bytes);
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join(":");
}

function ipv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return groups.join(":").replace(/\b(?:0:){2,}0?/, ":").replace(/:{3,}/, "::");
}

/* ------------------------------------------------------------------- CSV */

function csvCell(v) {
  const s = v === null || v === undefined ? "" : String(v);
  // Guard against spreadsheet formula injection.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(header, rows) {
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/* ---------------------------------------------------------------- vendors */

// IANA Private Enterprise Numbers for common network gear.
export const ENTERPRISES = {
  2: "IBM", 9: "Cisco", 11: "HP", 42: "Sun / Oracle", 43: "3Com", 63: "Apple", 171: "D-Link",
  207: "Allied Telesis", 232: "HPE (Compaq)", 311: "Microsoft", 318: "APC", 674: "Dell",
  1588: "Brocade", 1916: "Extreme Networks", 1991: "Brocade (Foundry)", 2011: "Huawei",
  2021: "UC Davis / Net-SNMP", 2272: "Nortel / Avaya", 2636: "Juniper", 3375: "F5", 4526: "Netgear",
  5951: "Citrix NetScaler", 6027: "Dell Force10", 6486: "Nokia (Alcatel-Lucent)", 6876: "VMware",
  8072: "Net-SNMP", 9148: "Oracle (Acme Packet)", 11863: "TP-Link", 12356: "Fortinet",
  14179: "Cisco (Airespace)", 14823: "Aruba", 14988: "MikroTik", 25461: "Palo Alto Networks",
  25506: "H3C", 26543: "IBM (BNT)", 30065: "Arista", 41112: "Ubiquiti", 47196: "pfSense / Netgate",
  50536: "Rubrik", 6574: "Synology", 24681: "QNAP", 21839: "Unifi Controller",
};

/** Vendor for a sysObjectID ("1.3.6.1.4.1.9.1.1208" → "Cisco"). */
export function vendorFor(sysObjectID) {
  const m = /^1\.3\.6\.1\.4\.1\.(\d+)/.exec(sysObjectID || "");
  return m ? ENTERPRISES[m[1]] || `enterprise ${m[1]}` : null;
}

/** Decode sysServices into OSI layer names. */
export function decodeServices(value) {
  const names = ["physical", "datalink", "internet", "end-to-end", "", "", "applications"];
  const n = Number(value);
  return names.filter((name, i) => name && n & (1 << i));
}

/** Numeric OID comparison. */
export function compareOids(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/* ---------------------------------------------------------------- helper */

/**
 * The one-line command that installs the helper matching this extension
 * `version` on `os` (as reported by runtime.getPlatformInfo: "mac", "win",
 * "linux", ...). Development builds (0.0.0) get the newest release.
 */
export function helperCommand(os, version) {
  const releases = "https://github.com/ericwb/snmp-browser/releases";
  const base = !version || version === "0.0.0" ? `${releases}/latest/download` : `${releases}/download/v${version}`;
  return os === "win" ? `irm ${base}/get-helper.ps1 | iex` : `curl -fsSL ${base}/get-helper.sh | sh`;
}
