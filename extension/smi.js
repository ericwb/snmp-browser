/* A small SMIv1/SMIv2 MIB parser and an OID tree.
 *
 * It understands what a browser needs, not the whole of ASN.1: OBJECT
 * IDENTIFIER assignments, the OBJECT-TYPE / OBJECT-IDENTITY / MODULE-IDENTITY
 * / NOTIFICATION-TYPE / TRAP-TYPE / *-GROUP / MODULE-COMPLIANCE macros,
 * TEXTUAL-CONVENTIONs and plain type assignments (for enums, ranges and
 * DISPLAY-HINTs). MACRO definitions and anything else are skipped.
 *
 * Runs in the extension page and under Node (tests, scripts/compile-mibs.mjs).
 */

const MACROS = new Set([
  "OBJECT-TYPE", "OBJECT-IDENTITY", "MODULE-IDENTITY", "NOTIFICATION-TYPE", "TRAP-TYPE",
  "OBJECT-GROUP", "NOTIFICATION-GROUP", "MODULE-COMPLIANCE", "AGENT-CAPABILITIES",
]);

// Clause keywords that end a SYNTAX clause.
const CLAUSES = new Set([
  "SYNTAX", "UNITS", "MAX-ACCESS", "ACCESS", "MIN-ACCESS", "STATUS", "DESCRIPTION", "REFERENCE",
  "INDEX", "AUGMENTS", "DEFVAL", "DISPLAY-HINT", "OBJECTS", "NOTIFICATIONS", "ENTERPRISE",
  "VARIABLES", "LAST-UPDATED", "ORGANIZATION", "CONTACT-INFO", "REVISION", "MODULE",
  "MANDATORY-GROUPS", "GROUP", "OBJECT", "WRITE-SYNTAX", "PRODUCT-RELEASE", "SUPPORTS",
  "INCLUDES", "VARIATION", "CREATION-REQUIRES",
]);

const ROOTS = { ccitt: "0", iso: "1", "joint-iso-ccitt": "2" };

/* ------------------------------------------------------------- tokenizer */

export function tokenize(text) {
  const tokens = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f") {
      i++;
    } else if (c === "-" && text[i + 1] === "-") {
      // A comment runs to the end of the line or to the next "--".
      i += 2;
      while (i < n && text[i] !== "\n" && !(text[i] === "-" && text[i + 1] === "-")) i++;
      if (text[i] === "-") i += 2;
    } else if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j++;
      tokens.push({ s: text.slice(i + 1, j), str: true });
      i = j + 1;
    } else if (c === "'") {
      // '0101'B / 'ff'H literals
      let j = i + 1;
      while (j < n && text[j] !== "'") j++;
      tokens.push({ s: text.slice(i, j + 2) });
      i = j + 2;
    } else if (c === ":" && text.startsWith("::=", i)) {
      tokens.push({ s: "::=" });
      i += 3;
    } else if (c === "." && text[i + 1] === ".") {
      tokens.push({ s: ".." });
      i += 2;
    } else if (/[A-Za-z0-9_]/.test(c) || (c === "-" && /[0-9]/.test(text[i + 1] || ""))) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_-]/.test(text[j]) && !(text[j] === "-" && text[j + 1] === "-")) j++;
      tokens.push({ s: text.slice(i, j) });
      i = j;
    } else {
      tokens.push({ s: c });
      i++;
    }
  }
  return tokens;
}

/* ---------------------------------------------------------------- parser */

class Cursor {
  constructor(tokens) {
    this.t = tokens;
    this.i = 0;
  }
  get done() {
    return this.i >= this.t.length;
  }
  peek(k = 0) {
    const tok = this.t[this.i + k];
    return tok ? tok.s : undefined;
  }
  next() {
    return this.t[this.i++];
  }
  take(s) {
    if (this.peek() === s) {
      this.i++;
      return true;
    }
    return false;
  }
  /** Consume a balanced {...} or (...) group; return its inner tokens. */
  group(open = "{", close = "}") {
    if (this.peek() !== open) return [];
    this.i++;
    const start = this.i;
    let depth = 1;
    while (!this.done && depth) {
      const s = this.next().s;
      if (s === open) depth++;
      else if (s === close) depth--;
    }
    return this.t.slice(start, this.i - 1);
  }
}

const isUpper = (s) => /^[A-Z]/.test(s || "");
const isLower = (s) => /^[a-z]/.test(s || "");

/** Parse "{ parent 1 2 }" / "{ iso org(3) dod(6) 1 }" into components. */
function parseOidValue(tokens) {
  const parts = [];
  for (let i = 0; i < tokens.length; i++) {
    const s = tokens[i].s;
    if (/^\d+$/.test(s)) parts.push({ num: s });
    else if (isLower(s) || s in ROOTS) {
      if (tokens[i + 1] && tokens[i + 1].s === "(" && tokens[i + 3] && tokens[i + 3].s === ")") {
        parts.push({ name: s, num: tokens[i + 2].s });
        i += 3;
      } else {
        parts.push({ name: s });
      }
    }
  }
  return parts;
}

/** Turn SYNTAX tokens into { syntax, base, enums, range }. */
function parseSyntax(tokens) {
  const out = { syntax: tokens.map((t) => t.s).join(" ").replace(/\s*([(){},])\s*/g, "$1").trim() };
  const words = tokens.map((t) => t.s);
  if (words[0] === "SEQUENCE" && words[1] === "OF") {
    out.base = "SEQUENCE OF";
    out.entry = words[2];
    out.syntax = `SEQUENCE OF ${words[2]}`;
    return out;
  }
  if (words[0] === "SEQUENCE") {
    out.base = "SEQUENCE";
    out.syntax = "SEQUENCE";
    return out;
  }
  // Skip [APPLICATION n] IMPLICIT tags.
  let i = 0;
  if (words[0] === "[") {
    while (i < words.length && words[i] !== "]") i++;
    i++;
  }
  if (words[i] === "IMPLICIT" || words[i] === "EXPLICIT") i++;
  let base = words[i];
  if ((base === "OCTET" || base === "BIT") && words[i + 1] === "STRING") base += " STRING";
  if (base === "OBJECT" && words[i + 1] === "IDENTIFIER") base = "OBJECT IDENTIFIER";
  out.base = base;
  const brace = words.indexOf("{");
  if ((base === "INTEGER" || base === "Integer32" || base === "BITS") && brace >= 0) {
    out.enums = {};
    for (let j = brace + 1; j < words.length - 3; j++) {
      if (isLower(words[j]) && words[j + 1] === "(" && words[j + 3] === ")") {
        out.enums[words[j + 2]] = words[j];
        j += 3;
      }
    }
    out.syntax = base === "BITS" ? "BITS" : base;
  }
  const paren = words.indexOf("(");
  if (paren >= 0 && !out.enums) {
    const inner = out.syntax.slice(out.syntax.indexOf("("));
    if (inner) out.range = inner;
  }
  return out;
}

/** True when the cursor sits on the first token of a new definition. */
function atDefinition(cur) {
  const a = cur.peek(), b = cur.peek(1);
  if (a === undefined || a === "END") return true;
  if (b === "::=" || b === "MACRO") return true;
  if (isLower(a) && MACROS.has(b)) return true;
  return isLower(a) && b === "OBJECT" && cur.peek(2) === "IDENTIFIER" && cur.peek(3) === "::=";
}

/** A quoted string, with each line's MIB indentation removed. */
function str(cur) {
  const tok = cur.next();
  if (!tok) return "";
  if (!tok.str) return tok.s;
  return tok.s.replace(/\r\n/g, "\n").replace(/\n[ \t]+/g, "\n").trim();
}

function parseClauses(cur, node) {
  // Read clauses until "::=" (or, for a TEXTUAL-CONVENTION, the next definition).
  while (!cur.done && cur.peek() !== "::=" && !(node.tc && atDefinition(cur))) {
    const kw = cur.next().s;
    switch (kw) {
      case "SYNTAX": {
        const start = cur.i;
        if (cur.peek() === "SEQUENCE" && cur.peek(1) === "OF") {
          cur.i += 3;
        } else {
          const endsSyntax = () =>
            (CLAUSES.has(cur.peek()) && !(cur.peek() === "OBJECT" && cur.peek(1) === "IDENTIFIER")) ||
            cur.peek() === "::=" || atDefinition(cur);
          while (!cur.done && !endsSyntax()) {
            if (cur.peek() === "{") cur.group("{", "}");
            else if (cur.peek() === "(") cur.group("(", ")");
            else cur.i++;
          }
        }
        if (!node.syntaxTokens) node.syntaxTokens = cur.t.slice(start, cur.i);
        break;
      }
      case "UNITS":
        node.units = str(cur);
        break;
      case "MAX-ACCESS":
      case "ACCESS":
        node.access = cur.next().s;
        break;
      case "STATUS":
        node.status = cur.next().s;
        break;
      case "DESCRIPTION":
        if (!("description" in node)) node.description = str(cur);
        else str(cur);
        break;
      case "DISPLAY-HINT":
        node.hint = str(cur);
        break;
      case "INDEX": {
        const words = cur.group().map((t) => t.s);
        node.index = words.filter((s) => s !== "," && s !== "IMPLIED");
        if (words.includes("IMPLIED")) node.implied = true; // IMPLIED is only legal on the last index
        break;
      }
      case "AUGMENTS":
        node.augments = cur.group().map((t) => t.s).find((s) => isLower(s));
        break;
      case "ENTERPRISE":
        node.enterprise = cur.next().s;
        if (node.enterprise === "{") {
          cur.i--;
          node.enterprise = cur.group().map((t) => t.s).find(isLower);
        }
        break;
      case "OBJECTS":
      case "VARIABLES":
      case "NOTIFICATIONS":
        node.objects = cur.group().map((t) => t.s).filter((s) => s !== ",");
        break;
      case "DEFVAL":
        cur.group();
        break;
      case "REFERENCE":
      case "LAST-UPDATED":
      case "ORGANIZATION":
      case "CONTACT-INFO":
      case "REVISION":
        str(cur);
        break;
      default:
        if (cur.peek() === "{") cur.group();
        else if (cur.peek() === "(") cur.group("(", ")");
    }
  }
}

/**
 * Parse MIB text. Returns an array of modules:
 *   { name, imports: {symbol: module}, nodes: [...], types: {...} }
 * where each node is { name, kind, oidParts, ...clauses } (unresolved).
 */
export function parseMib(text) {
  const cur = new Cursor(tokenize(text));
  const modules = [];
  while (!cur.done) {
    // Find "Name DEFINITIONS ::= BEGIN"
    const name = cur.next().s;
    if (cur.peek() !== "DEFINITIONS") continue;
    while (!cur.done && cur.peek() !== "BEGIN") cur.i++;
    cur.i++;
    const mod = { name, imports: {}, nodes: [], types: {} };
    modules.push(mod);
    parseModuleBody(cur, mod);
  }
  return modules;
}

function parseModuleBody(cur, mod) {
  while (!cur.done) {
    const s = cur.peek();
    if (s === "END") {
      cur.i++;
      return;
    }
    if (s === "IMPORTS") {
      cur.i++;
      let pending = [];
      while (!cur.done && cur.peek() !== ";") {
        const w = cur.next().s;
        if (w === "FROM") {
          const from = cur.next().s;
          for (const sym of pending) mod.imports[sym] = from;
          pending = [];
        } else if (w !== ",") {
          pending.push(w);
        }
      }
      cur.i++;
      continue;
    }
    if (s === "EXPORTS") {
      while (!cur.done && cur.peek() !== ";") cur.i++;
      cur.i++;
      continue;
    }
    const name = cur.next().s;
    const kw = cur.peek();
    if (kw === "MACRO") {
      // OBJECT-TYPE MACRO ::= BEGIN ... END
      while (!cur.done && cur.peek() !== "END") cur.i++;
      cur.i++;
      continue;
    }
    if (kw === "OBJECT" && cur.peek(1) === "IDENTIFIER" && cur.peek(2) === "::=") {
      cur.i += 3;
      mod.nodes.push({ name, kind: "oid", oidParts: parseOidValue(cur.group()) });
      continue;
    }
    if (MACROS.has(kw) && isLower(name)) {
      cur.i++;
      const node = { name, kind: kindFor(kw) };
      parseClauses(cur, node);
      cur.take("::=");
      if (kw === "TRAP-TYPE") {
        node.trapNumber = cur.next().s;
      } else {
        node.oidParts = parseOidValue(cur.group());
      }
      finishNode(node);
      mod.nodes.push(node);
      continue;
    }
    if (kw === "::=" && isUpper(name)) {
      cur.i++;
      if (cur.peek() === "TEXTUAL-CONVENTION") {
        cur.i++;
        const tc = { tc: true };
        parseClauses(cur, tc);
        finishNode(tc);
        mod.types[name] = tc;
      } else {
        // Plain type assignment: [APPLICATION n] IMPLICIT <base> {...} (...)
        const start = cur.i;
        if (cur.peek() === "[") cur.group("[", "]");
        if (cur.peek() === "IMPLICIT" || cur.peek() === "EXPLICIT") cur.i++;
        const w = cur.next()?.s;
        if ((w === "OCTET" || w === "BIT") && cur.peek() === "STRING") cur.i++;
        else if (w === "OBJECT" && cur.peek() === "IDENTIFIER") cur.i++;
        while (cur.peek() === "{" || cur.peek() === "(") {
          if (cur.peek() === "{") cur.group();
          else cur.group("(", ")");
        }
        const syn = parseSyntax(cur.t.slice(start, cur.i));
        mod.types[name] = syn;
      }
      continue;
    }
    // Something we don't understand; move on one token.
  }
}

function kindFor(kw) {
  switch (kw) {
    case "OBJECT-TYPE":
      return "object";
    case "NOTIFICATION-TYPE":
    case "TRAP-TYPE":
      return "notification";
    case "MODULE-IDENTITY":
      return "module";
    case "OBJECT-GROUP":
    case "NOTIFICATION-GROUP":
      return "group";
    case "MODULE-COMPLIANCE":
    case "AGENT-CAPABILITIES":
      return "compliance";
    default:
      return "oid";
  }
}

function finishNode(node) {
  if (node.syntaxTokens) {
    Object.assign(node, parseSyntax(node.syntaxTokens));
    delete node.syntaxTokens;
  }
}

/* -------------------------------------------------------------- MIB tree */

/**
 * A tree of MIB nodes keyed by numeric OID, built from parsed modules.
 * Node: { oid, name, module, kind, syntax, base, enums, hint, tc, access,
 *         status, units, description, index, augments, children: Map }
 */
export class MibTree {
  constructor() {
    this.byOid = new Map();
    this.byName = new Map(); // name -> [node] (names can repeat across modules)
    this.types = new Map(); // "MODULE::Type" and "Type" -> type info
    this.modules = new Map(); // name -> { name, source, count, imports, rank }
    this.root = this._ensure("", null);
    for (const [name, num] of Object.entries(ROOTS)) {
      const n = this._ensure(num, this.root);
      n.name = name;
      n.module = "SMI";
      this._index(n);
    }
  }

  _ensure(oid, parent) {
    let n = this.byOid.get(oid);
    if (!n) {
      n = { oid, name: null, module: null, kind: "oid", children: new Map(), parent };
      this.byOid.set(oid, n);
      if (parent) parent.children.set(Number(oid.slice(oid.lastIndexOf(".") + 1)), n);
    }
    return n;
  }

  _index(n) {
    const list = this.byName.get(n.name) || [];
    if (!list.includes(n)) list.push(n);
    this.byName.set(n.name, list);
  }

  /** Add parsed modules (from parseMib) or compiled JSON modules. */
  addModules(mods, source = "bundled") {
    // Types first, so later lookups can resolve textual conventions.
    for (const m of mods) {
      for (const [tname, t] of Object.entries(m.types || {})) {
        this.types.set(`${m.name}::${tname}`, t);
        const prev = this.types.get(tname);
        if (!prev || (t.tc && !prev.tc)) this.types.set(tname, t);
      }
    }
    // Resolve OIDs, repeating until no more progress (definitions can refer
    // to names defined later or in other modules).
    let pending = [];
    for (const m of mods) {
      const rank = this.modules.has(m.name) ? this.modules.get(m.name).rank : this.modules.size;
      this.modules.set(m.name, { name: m.name, source, count: (m.nodes || []).length, imports: m.imports || {}, rank });
      for (const node of m.nodes || []) pending.push({ m, node });
    }
    const unresolved = [];
    let progress = true;
    while (pending.length && progress) {
      progress = false;
      const rest = [];
      for (const item of pending) {
        if (this._place(item.m, item.node)) progress = true;
        else rest.push(item);
      }
      pending = rest;
    }
    for (const { m, node } of pending) unresolved.push(`${m.name}::${node.name}`);
    return { unresolved };
  }

  _lookup(m, name) {
    const list = this.byName.get(name);
    if (!list) return null;
    const from = m.imports && m.imports[name];
    return list.find((n) => n.module === m.name) || list.find((n) => n.module === from) || list[0];
  }

  _place(m, node) {
    let oid;
    if (node.oid) {
      oid = node.oid; // compiled JSON already has numeric OIDs
    } else if (node.trapNumber !== undefined) {
      // SMIv1 trap: enterprise.0.N
      const ent = this._lookup(m, node.enterprise);
      if (!ent) return false;
      const zero = this._ensure(`${ent.oid}.0`, ent);
      oid = `${zero.oid}.${node.trapNumber}`;
    } else {
      const parts = node.oidParts || [];
      if (!parts.length) return true; // nothing to place
      let cur = null;
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (i === 0 && p.num === undefined) {
          cur = p.name in ROOTS ? this.byOid.get(ROOTS[p.name]) : this._lookup(m, p.name);
          if (!cur) return false;
          continue;
        }
        if (p.num === undefined) return true; // malformed; drop
        const next = cur ? `${cur.oid}.${p.num}` : p.num;
        const parent = cur || this.root;
        cur = this._ensure(next === "" ? p.num : next.replace(/^\./, ""), parent);
        if (p.name && !cur.name) {
          cur.name = p.name;
          cur.module = m.name;
          this._index(cur);
        }
      }
      oid = cur.oid;
    }
    const parentOid = oid.includes(".") ? oid.slice(0, oid.lastIndexOf(".")) : "";
    const parent = parentOid ? this._ensureChain(parentOid) : this.root;
    const n = this._ensure(oid, parent);
    // When two modules define the same OID, the one added first wins (the
    // bundle lists SMIv2 modules before their SMIv1 predecessors, and
    // bundled modules come before imported ones). A definition always beats
    // a bare name(number) mention in someone else's OID value.
    const rank = (name) => (this.modules.has(name) ? this.modules.get(name).rank : Infinity);
    const keep = n.defined && (rank(n.module) < rank(m.name) || (n.module === m.name && node.kind === "oid"));
    if (!keep) {
      const { oidParts, trapNumber, enterprise, ...info } = node; // eslint-disable-line no-unused-vars
      // Replace (not merge) an earlier definition, so e.g. RFC1213-MIB's
      // inline enums don't survive IF-MIB redefining ifType as IANAifType.
      for (const k of Object.keys(n)) if (!["oid", "children", "parent"].includes(k)) delete n[k];
      Object.assign(n, { kind: "oid" }, info, { module: m.name, defined: true });
      if (node.description === undefined) delete n.description;
    } else if (!n.name) {
      n.name = node.name;
    }
    this._index(n);
    return true;
  }

  _ensureChain(oid) {
    let n = this.byOid.get(oid);
    if (n) return n;
    const i = oid.lastIndexOf(".");
    const parent = i < 0 ? this.root : this._ensureChain(oid.slice(0, i));
    return this._ensure(oid, parent);
  }

  /** Look up a node by numeric OID, name, or MODULE::name. */
  find(query) {
    const q = (query || "").trim().replace(/^\./, "");
    if (!q) return null;
    if (/^\d+(\.\d+)*$/.test(q)) return this.byOid.get(q) || null;
    const [mod, name] = q.includes("::") ? q.split("::") : [null, q];
    const list = this.byName.get(name) || [];
    return (mod ? list.find((n) => n.module === mod) : list[0]) || null;
  }

  /**
   * Resolve a numeric OID to its closest named node:
   *   { node, suffix: [..], label: "ifDescr.3" }
   */
  resolve(oid) {
    const parts = (oid || "").replace(/^\./, "").split(".");
    let use = 0; // length of the prefix we label with
    for (let i = parts.length; i > 0; i--) {
      const n = this.byOid.get(parts.slice(0, i).join("."));
      if (!n || !n.name) continue;
      if (!use) use = i; // deepest named node
      // An OBJECT-TYPE plus instance ("sysUpTime.0") beats an OID alias that
      // some MIB gave the instance (DISMAN-EVENT-MIB's sysUpTimeInstance).
      if (n.kind === "object") {
        use = i;
        break;
      }
    }
    if (!use) return { node: null, suffix: parts, label: oid };
    const node = this.byOid.get(parts.slice(0, use).join("."));
    const suffix = parts.slice(use);
    return { node, suffix, label: suffix.length ? `${node.name}.${suffix.join(".")}` : node.name };
  }

  /** Children sorted by sub-identifier. */
  childrenOf(node) {
    return [...node.children.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
  }

  /** Look up type `name` as seen from module `mod` (its own, then imported, then any). */
  _type(mod, name) {
    const m = this.modules.get(mod);
    const from = m && m.imports[name];
    return this.types.get(`${mod}::${name}`) || (from && this.types.get(`${from}::${name}`)) || this.types.get(name);
  }

  /**
   * Follow a node's SYNTAX through textual conventions:
   *   { syntax, tc, base, enums, hint, range }
   * `syntax` is the declared type name, `tc` the first TEXTUAL-CONVENTION
   * on the way, `base` the final ASN.1 / SMI type.
   */
  typeInfo(node) {
    if (!node) return {};
    const out = { syntax: node.base, base: node.base, enums: node.enums, hint: node.hint, range: node.range };
    let name = node.base;
    let mod = node.module;
    const seen = new Set();
    while (name && !seen.has(name)) {
      seen.add(name);
      const t = this._type(mod, name);
      if (!t) break;
      if (t.tc && !out.tc) out.tc = name;
      if (!out.enums && t.enums) out.enums = t.enums;
      if (!out.hint && t.hint) out.hint = t.hint;
      if (!out.range && t.range) out.range = t.range;
      if (!t.base || t.base === name) break;
      // An SMI application type (TimeTicks, Counter64, ...) is as far as we go.
      if (["SNMPv2-SMI", "RFC1155-SMI", "RFC1065-SMI"].includes(this._typeModule(mod, name))) break;
      out.base = t.base;
      mod = this._typeModule(mod, name) || mod;
      name = t.base;
    }
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
  }

  _typeModule(mod, name) {
    if (this.types.has(`${mod}::${name}`)) return mod;
    const m = this.modules.get(mod);
    const from = m && m.imports[name];
    if (from && this.types.has(`${from}::${name}`)) return from;
    for (const key of this.types.keys()) if (key.endsWith(`::${name}`)) return key.split("::")[0];
    return null;
  }

  /** "table" | "row" | "column" | "scalar" | "notification" | ... */
  role(node) {
    if (!node || node.kind !== "object") return node ? node.kind : null;
    if (node.base === "SEQUENCE OF") return "table";
    if (node.index || node.augments) return "row";
    const p = node.parent;
    if (p && p.kind === "object" && (p.index || p.augments)) return "column";
    return "scalar";
  }

  /** The row that carries the INDEX clause for `row` (following AUGMENTS). */
  indexRow(row) {
    let r = row;
    const seen = new Set();
    while (r && r.augments && !seen.has(r)) {
      seen.add(r);
      r = this.find(`${r.module}::${r.augments}`) || this.find(r.augments);
    }
    return r || null;
  }

  /** The INDEX objects of a row (following AUGMENTS); unknown names map to null. */
  indexOf(row) {
    const r = this.indexRow(row);
    return (r && r.index ? r.index : []).map((name) => this.find(`${r.module}::${name}`) || this.find(name));
  }
}

/** Serialize parsed modules with resolved numeric OIDs (for bundling). */
export function compileModules(mods) {
  const tree = new MibTree();
  const { unresolved } = tree.addModules(mods);
  const out = [];
  for (const m of mods) {
    const nodes = [];
    for (const [oid, n] of tree.byOid) {
      if (n.module !== m.name || !n.name || oid === "") continue;
      const { children, parent, ...rest } = n; // eslint-disable-line no-unused-vars
      for (const k of Object.keys(rest)) if (rest[k] === undefined || rest[k] === null) delete rest[k];
      delete rest.module;
      delete rest.defined;
      nodes.push(rest);
    }
    nodes.sort((a, b) => compareOids(a.oid, b.oid));
    out.push({ name: m.name, imports: m.imports, nodes, types: m.types });
  }
  return { modules: out, unresolved };
}

export function compareOids(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}
