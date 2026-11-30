import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseTarget, applyOctetHint, applyIntegerHint, formatTimeTicks, formatDateAndTime, formatValue,
  decodeIndex, toCsv, vendorFor, decodeServices, hexToBytes, groupDigits, helperCommand,
} from "../extension/snmp-util.js";

test("parseTarget", () => {
  assert.deepEqual(parseTarget("switch1"), { host: "switch1", port: undefined, securityName: undefined, oid: undefined });
  assert.deepEqual(parseTarget("10.0.0.1:1161"), { host: "10.0.0.1", port: 1161, securityName: undefined, oid: undefined });
  assert.equal(parseTarget("[2001:db8::1]:161").host, "2001:db8::1");
  assert.equal(parseTarget("[2001:db8::1]:161").port, 161);
  assert.equal(parseTarget("2001:db8::1").host, "2001:db8::1");
  assert.equal(parseTarget("udp:router:162").port, 162);
  assert.deepEqual(parseTarget("snmp://public@router.example:1161/1.3.6.1.2.1.2.2"), {
    host: "router.example", port: 1161, securityName: "public", oid: "1.3.6.1.2.1.2.2",
  });
  assert.equal(parseTarget("ext+snmp://router/").oid, undefined);
  assert.equal(parseTarget("SNMP://[::1]/1.3.6.1.2.1.1.1.0").host, "::1");
  assert.equal(parseTarget("snmp://a%40b@h/").securityName, "a@b");
});

test("octet-string display hints", () => {
  const b = (hex) => hexToBytes(hex);
  assert.equal(applyOctetHint("1x:", b("001a2b3c4d5e")), "00:1a:2b:3c:4d:5e");
  assert.equal(applyOctetHint("1d.1d.1d.1d", b("c0000201")), "192.0.2.1");
  assert.equal(applyOctetHint("255a", b("6869")), "hi");
  assert.equal(applyOctetHint("2d-1d-1d,1d:1d:1d.1d,1a1d:1d", b("07ea0b1e0c070503") ), "2026-11-30,12:7:5.3");
  assert.equal(applyOctetHint("4x", b("deadbeef")), "deadbeef");
  assert.equal(applyOctetHint("*1x:/", b("02aabb01cc")), "aa:bb/cc");
  assert.equal(applyOctetHint("bogus", b("00")), null);
});

test("integer display hints", () => {
  assert.equal(applyIntegerHint("d-2", "1234"), "12.34");
  assert.equal(applyIntegerHint("d-2", "-5"), "-0.05");
  assert.equal(applyIntegerHint("x", "255"), "ff");
  assert.equal(applyIntegerHint("d", "7"), "7");
  assert.equal(applyIntegerHint("q", "7"), null);
});

test("time values", () => {
  assert.equal(formatTimeTicks("12345"), "0:02:03.45");
  assert.equal(formatTimeTicks(String(100 * 86400 + 360000 + 6100)), "1 day, 1:01:01.00");
  assert.equal(formatTimeTicks(String(3 * 100 * 86400)), "3 days, 0:00:00.00");
  assert.equal(formatDateAndTime(hexToBytes("07ea0b1e0c0705032b0100")), "2026-11-30 12:07:05.3 +01:00");
  assert.equal(formatDateAndTime(hexToBytes("0102")), null);
});

test("formatValue", () => {
  assert.deepEqual(formatValue({ type: "Integer32", value: "2" }, { enums: { 1: "up", 2: "down" } }), { text: "down(2)" });
  assert.deepEqual(formatValue({ type: "OctetString", value: null, hex: "001a2b3c4d5e" }, { tc: "PhysAddress", hint: "1x:" }),
    { text: "00:1a:2b:3c:4d:5e" });
  assert.deepEqual(formatValue({ type: "OctetString", value: null, hex: "001a2b3c4d5e" }, {}),
    { text: "00:1a:2b:3c:4d:5e", note: "hex" });
  assert.deepEqual(formatValue({ type: "OctetString", value: null, hex: "00ff10" }, {}), { text: "00 ff 10", note: "hex" });
  assert.deepEqual(formatValue({ type: "OctetString", value: "eth0", hex: "65746830" }, { tc: "DisplayString", hint: "255a" }),
    { text: "eth0" });
  assert.equal(formatValue({ type: "OctetString", value: null, hex: "07ea0b1e0c070503" }, { tc: "DateAndTime" }).text,
    "2026-11-30 12:07:05.3");
  assert.equal(formatValue({ type: "TimeTicks", value: "12345" }).text, "0:02:03.45");
  assert.equal(formatValue({ type: "Counter64", value: "1099511627783" }).text, "1,099,511,627,783");
  assert.equal(formatValue({ type: "Gauge32", value: "1500" }, {}, null, "octets").text, "1,500 octets");
  assert.deepEqual(formatValue({ type: "ObjectIdentifier", value: "1.3.6.1.4.1.8072.3.2.10" }, {}, () => "linux"),
    { text: "linux", note: "1.3.6.1.4.1.8072.3.2.10" });
  assert.equal(formatValue({ type: "noSuchInstance", value: null }).missing, true);
  assert.equal(formatValue({ type: "Integer32", value: "1234" }, { hint: "d-2" }, null, "C").text, "12.34 C");
  assert.equal(formatValue({ type: "OctetString", value: null, hex: "a0" }, { base: "BITS", enums: { 0: "a", 2: "c" } }).text,
    "a(0) c(2)");
});

test("decodeIndex", () => {
  const int = { name: "ifIndex", info: { base: "Integer32" } };
  assert.deepEqual(decodeIndex(["3"], [int]), [{ name: "ifIndex", value: "3" }]);
  assert.equal(decodeIndex(["3", "4"], [int]), null);
  const ip = { name: "ipAdEntAddr", info: { base: "IpAddress" } };
  assert.deepEqual(decodeIndex("10.0.0.1".split("."), [ip]), [{ name: "ipAdEntAddr", value: "10.0.0.1" }]);
  const type = { name: "ipAddressAddrType", info: { base: "INTEGER", enums: { 1: "ipv4", 2: "ipv6" } } };
  const addr = { name: "ipAddressAddr", info: { base: "OCTET STRING", tc: "InetAddress" } };
  assert.deepEqual(decodeIndex("1.4.192.0.2.9".split("."), [type, addr]), [
    { name: "ipAddressAddrType", value: "ipv4(1)" },
    { name: "ipAddressAddr", value: "192.0.2.9" },
  ]);
  const str = { name: "nsExtensionName", info: { base: "OCTET STRING", tc: "DisplayString" } };
  assert.deepEqual(decodeIndex("4.116.101.115.116".split("."), [str]), [{ name: "nsExtensionName", value: "test" }]);
  const implied = { name: "k", info: { base: "OCTET STRING" }, implied: true };
  assert.deepEqual(decodeIndex(["7", "65", "66"], [int, implied]), [{ name: "ifIndex", value: "7" }, { name: "k", value: "AB" }]);
  const mac = { name: "mac", info: { base: "OCTET STRING", tc: "MacAddress", hint: "1x:", range: "(SIZE(6))" } };
  assert.deepEqual(decodeIndex("0.26.43.60.77.94".split("."), [mac]), [{ name: "mac", value: "00:1a:2b:3c:4d:5e" }]);
});

test("CSV escapes and guards formulas", () => {
  assert.equal(toCsv(["a", "b"], [["x,y", '"q"'], ["=1+1", "-2"]]), 'a,b\r\n"x,y","""q"""\r\n\'=1+1,\'-2\r\n');
});

test("vendor and services", () => {
  assert.equal(vendorFor("1.3.6.1.4.1.9.1.1208"), "Cisco");
  assert.equal(vendorFor("1.3.6.1.4.1.4242424.1"), "enterprise 4242424");
  assert.equal(vendorFor("1.3.6.1.2.1"), null);
  assert.deepEqual(decodeServices("72"), ["end-to-end", "applications"]);
  assert.equal(groupDigits("123"), "123");
});

test("helperCommand picks the installer for the OS and the matching release", () => {
  assert.equal(
    helperCommand("mac", "1.2.3"),
    "curl -fsSL https://github.com/ericwb/snmp-browser/releases/download/v1.2.3/get-helper.sh | sh",
  );
  assert.equal(
    helperCommand("linux", "0.0.0"),
    "curl -fsSL https://github.com/ericwb/snmp-browser/releases/latest/download/get-helper.sh | sh",
  );
  assert.equal(
    helperCommand("win", "1.2.3"),
    "irm https://github.com/ericwb/snmp-browser/releases/download/v1.2.3/get-helper.ps1 | iex",
  );
});
