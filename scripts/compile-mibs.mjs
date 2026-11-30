#!/usr/bin/env node
/* Compile the MIB sources in mibs/ into extension/mibs/standard.json.
 *
 *   node scripts/compile-mibs.mjs          rebuild the bundle
 *   node scripts/compile-mibs.mjs --check  fail if the bundle is out of date
 *
 * The extension parses user-imported MIBs at run time with the same parser
 * (extension/smi.js); the bundled ones are pre-parsed so the page starts fast.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMib, compileModules } from "../extension/smi.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(root, "mibs");
const outFile = join(root, "extension", "mibs", "standard.json");

// SMIv1 modules go last: where RFC1213-MIB and an SMIv2 module define the
// same OID, the first definition (the SMIv2 one) wins.
const SMIV1 = /^RFC/;
const files = readdirSync(srcDir)
  .filter((f) => /\.(txt|mib|my)$/i.test(f))
  .sort((a, b) => SMIV1.test(a) - SMIV1.test(b) || a.localeCompare(b));
const parsed = files.flatMap((f) => parseMib(readFileSync(join(srcDir, f), "utf8")));
const { modules, unresolved } = compileModules(parsed);
if (unresolved.length) {
  console.error(`Unresolved symbols (${unresolved.length}):\n  ${unresolved.join("\n  ")}`);
  process.exit(1);
}
const json = JSON.stringify({ modules }) + "\n";
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(outFile, "utf8");
  } catch {
    /* missing */
  }
  if (current !== json) {
    console.error("extension/mibs/standard.json is out of date; run: node scripts/compile-mibs.mjs");
    process.exit(1);
  }
  console.log("standard.json is up to date");
} else {
  writeFileSync(outFile, json);
  const count = modules.reduce((n, m) => n + m.nodes.length, 0);
  console.log(`Wrote ${outFile}: ${modules.length} modules, ${count} nodes, ${(json.length / 1024).toFixed(0)} KB`);
}
