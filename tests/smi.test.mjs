import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseMib, MibTree, tokenize } from "../extension/smi.js";

const bundle = JSON.parse(readFileSync(new URL("../extension/mibs/standard.json", import.meta.url), "utf8"));
const std = new MibTree();
std.addModules(bundle.modules);

const SAMPLE = `
ACME-MIB DEFINITIONS ::= BEGIN
IMPORTS
    MODULE-IDENTITY, OBJECT-TYPE, Integer32, enterprises, NOTIFICATION-TYPE
        FROM SNMPv2-SMI
    TEXTUAL-CONVENTION, DisplayString FROM SNMPv2-TC;

acmeMIB MODULE-IDENTITY
    LAST-UPDATED "202611300000Z"
    ORGANIZATION "Acme" CONTACT-INFO "ops@acme.test"
    DESCRIPTION "Test MIB -- with a comment-like string"
    ::= { enterprises 99999 }

AcmeLevel ::= TEXTUAL-CONVENTION
    DISPLAY-HINT "d-2"
    STATUS current
    DESCRIPTION "Hundredths."
    SYNTAX Integer32

acmeObjects OBJECT IDENTIFIER ::= { acmeMIB 1 }   -- trailing comment

acmeName OBJECT-TYPE
    SYNTAX DisplayString (SIZE (0..32))
    MAX-ACCESS read-only
    STATUS current
    DESCRIPTION "Name."
    ::= { acmeObjects 1 }

acmeTable OBJECT-TYPE
    SYNTAX SEQUENCE OF AcmeEntry
    MAX-ACCESS not-accessible
    STATUS current
    DESCRIPTION "Widgets."
    ::= { acmeObjects 2 }

acmeEntry OBJECT-TYPE
    SYNTAX AcmeEntry
    MAX-ACCESS not-accessible
    STATUS current
    DESCRIPTION "A widget."
    INDEX { acmeIndex, IMPLIED acmeKey }
    ::= { acmeTable 1 }

AcmeEntry ::= SEQUENCE { acmeIndex Integer32, acmeKey OCTET STRING, acmeState INTEGER, acmeTemp AcmeLevel }

acmeIndex OBJECT-TYPE SYNTAX Integer32 (1..100) MAX-ACCESS not-accessible STATUS current
    DESCRIPTION "Index." ::= { acmeEntry 1 }
acmeKey OBJECT-TYPE SYNTAX OCTET STRING (SIZE (1..8)) MAX-ACCESS not-accessible STATUS current
    DESCRIPTION "Key." ::= { acmeEntry 2 }
acmeState OBJECT-TYPE
    SYNTAX INTEGER { ok(1), broken(2), on-fire(3) }
    MAX-ACCESS read-only
    STATUS current
    DESCRIPTION "State." DEFVAL { ok }
    ::= { acmeEntry 3 }
acmeTemp OBJECT-TYPE SYNTAX AcmeLevel UNITS "degrees C" MAX-ACCESS read-only STATUS current
    DESCRIPTION "Temperature." ::= { acmeEntry 4 }

acmeAlarm NOTIFICATION-TYPE
    OBJECTS { acmeState }
    STATUS current
    DESCRIPTION "Alarm."
    ::= { acmeMIB 0 1 }
END
`;

test("tokenizer handles comments, strings and ::=", () => {
  const t = tokenize('a -- comment\nb -- inline -- c "x -- y" ::= { 1 }').map((x) => x.s);
  assert.deepEqual(t, ["a", "b", "c", "x -- y", "::=", "{", "1", "}"]);
});

test("parses a vendor MIB on top of the bundle", () => {
  const tree = new MibTree();
  tree.addModules(bundle.modules);
  const mods = parseMib(SAMPLE);
  assert.equal(mods[0].name, "ACME-MIB");
  assert.equal(mods[0].imports.enterprises, "SNMPv2-SMI");
  const { unresolved } = tree.addModules(mods, "imported");
  assert.deepEqual(unresolved, []);

  const name = tree.find("acmeName");
  assert.equal(name.oid, "1.3.6.1.4.1.99999.1.1");
  assert.equal(tree.role(name), "scalar");
  assert.deepEqual(tree.typeInfo(name).tc, "DisplayString");

  const table = tree.find("ACME-MIB::acmeTable");
  assert.equal(tree.role(table), "table");
  const entry = tree.find("acmeEntry");
  assert.equal(tree.role(entry), "row");
  assert.deepEqual(entry.index, ["acmeIndex", "acmeKey"]);
  assert.equal(tree.role(tree.find("acmeState")), "column");
  assert.deepEqual(tree.find("acmeState").enums, { 1: "ok", 2: "broken", 3: "on-fire" });

  const temp = tree.typeInfo(tree.find("acmeTemp"));
  assert.equal(temp.tc, "AcmeLevel");
  assert.equal(temp.hint, "d-2");
  assert.equal(tree.find("acmeTemp").units, "degrees C");

  assert.equal(tree.find("acmeAlarm").oid, "1.3.6.1.4.1.99999.0.1");
  assert.equal(tree.find("acmeAlarm").kind, "notification");
  assert.equal(tree.find("acmeMIB").kind, "module");
  assert.equal(tree.resolve("1.3.6.1.4.1.99999.1.2.1.3.7.1.65").label, "acmeState.7.1.65");
  assert.equal(tree.modules.get("ACME-MIB").source, "imported");
});

test("imported modules don't override bundled definitions", () => {
  const tree = new MibTree();
  tree.addModules(bundle.modules);
  tree.addModules(parseMib(`X-MIB DEFINITIONS ::= BEGIN
    IMPORTS mib-2 FROM SNMPv2-SMI;
    bogusSystem OBJECT IDENTIFIER ::= { mib-2 1 }
    END`), "imported");
  assert.equal(tree.find("1.3.6.1.2.1.1").name, "system");
});

test("unresolvable parents are reported", () => {
  const tree = new MibTree();
  const { unresolved } = tree.addModules(parseMib(`Y-MIB DEFINITIONS ::= BEGIN
    orphan OBJECT IDENTIFIER ::= { nowhere 1 }
    END`));
  assert.deepEqual(unresolved, ["Y-MIB::orphan"]);
});

test("SMIv1 TRAP-TYPE", () => {
  const tree = new MibTree();
  tree.addModules(bundle.modules);
  tree.addModules(parseMib(`T-MIB DEFINITIONS ::= BEGIN
    IMPORTS enterprises FROM RFC1155-SMI TRAP-TYPE FROM RFC-1215;
    acme OBJECT IDENTIFIER ::= { enterprises 424242 }
    acmeTrap TRAP-TYPE ENTERPRISE acme VARIABLES { sysName } DESCRIPTION "t" ::= 3
    END`));
  assert.equal(tree.find("acmeTrap").oid, "1.3.6.1.4.1.424242.0.3");
});

test("bundle: standard MIB-2 objects", () => {
  assert.equal(std.find("sysDescr").oid, "1.3.6.1.2.1.1.1");
  assert.equal(std.find("sysDescr").module, "SNMPv2-MIB");
  assert.equal(std.find("ifTable").module, "IF-MIB", "SMIv2 module wins over RFC1213-MIB");
  assert.equal(std.find("ipRouteTable").module, "RFC1213-MIB", "SMIv1-only objects are kept");
  assert.equal(std.typeInfo(std.find("ifPhysAddress")).hint, "1x:");
  assert.equal(std.typeInfo(std.find("sysUpTime")).base, "TimeTicks");
  assert.equal(std.typeInfo(std.find("hrSystemDate")).tc, "DateAndTime");
  assert.deepEqual(std.indexOf(std.find("ifXEntry")).map((n) => n.name), ["ifIndex"]);
  assert.deepEqual(std.indexOf(std.find("ipAddressEntry")).map((n) => n.name), ["ipAddressAddrType", "ipAddressAddr"]);
  assert.equal(std.find("hrSWRunName").oid, "1.3.6.1.2.1.25.4.2.1.2");
  assert.equal(std.find("laLoad").oid, "1.3.6.1.4.1.2021.10.1.3");
  assert.equal(std.resolve("1.3.6.1.4.1.8072.3.2.10").label, "linux");
  assert.equal(std.resolve("1.3.6.1.2.1.2.2.1.10.3").label, "ifInOctets.3");
  assert.equal(std.resolve("1.3.6.1.9999").label, "internet.9999");
  assert.equal(std.resolve("1.3.6.1.2.1.1.3.0").label, "sysUpTime.0", "object-type beats an OID alias");
  assert.equal(std.resolve("1.3.6.1.2.1.1.3").label, "sysUpTime");
});
