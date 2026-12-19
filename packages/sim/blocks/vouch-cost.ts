import { readFileSync } from "node:fs";
import { runVouchCostRingSim, runVouchCostSim, type VouchCostOptions, type VouchCostReport } from "../harness/vouchCost.ts";
import { Block, digest, expect } from "./gate.ts";

const SEEDS = [1, 2, 3, 4, 5] as const;
const SWEEP_SEEDS = Array.from({ length: 500 }, (_, i) => i + 1);
const CHECK_LABELS: Record<keyof VouchCostReport["checks"], string> = {
  sybilCostHigher: "sybilCost",
  mutualYesNotLower: "mutualYes",
  founderCoverageNotLower: "founderCoverage",
  giniNotHigher: "gini",
  noShowNotHigher: "noShow",
};
const FORBIDDEN_OUTPUT = /persona|firstName|lastName|email|phone|lookup|roomWrite|appearance|bodyType|standing/i;
const ALLOWED_IMPORT_MODULES = new Set(["node:crypto", "../../core/src/rng.ts", "../../core/src/stats.ts"]);
const ALLOWED_PROCESS_PROPERTIES = new Set(["argv", "stdout", "exitCode"]);
const BANNED_IDENTIFIER_LABELS = new Map<string, string>([
  ["eval", "eval"],
  ["Function", "Function"],
  ["require", "require"],
  ["Date", "Date"],
  ["performance", "performance"],
  ["crypto", "crypto global"],
  ["fetch", "fetch"],
  ["writeFile", "writeFile"],
  ["writeFileSync", "writeFileSync"],
  ["readFile", "readFile"],
  ["readFileSync", "readFileSync"],
  ["lookup", "lookup"],
  ["roomWrite", "roomWrite"],
  ["globalThis", "globalThis"],
  ["window", "window"],
  ["WebSocket", "WebSocket"],
  ["XMLHttpRequest", "XMLHttpRequest"],
  ["setTimeout", "setTimeout"],
  ["setInterval", "setInterval"],
]);
const BANNED_COMPUTED_PROPERTIES = new Set([
  "eval",
  "Function",
  "require",
  "Date",
  "performance",
  "crypto",
  "fetch",
  "writeFile",
  "readFile",
  "lookup",
  "roomWrite",
  "globalThis",
  "window",
  "env",
  "random",
]);
type SourceToken = { type: "ident" | "string" | "number" | "regex" | "template" | "punct"; value: string };
const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);
const REGEX_FORBIDDEN_PREFIX = new Set([")", "]", "}", "++", "--"]);
function decodeUnicodeEscapeAt(source: string, index: number): [string, number] | null {
  if (source[index] !== "\\" || source[index + 1] !== "u") return null;
  if (source[index + 2] === "{") {
    const end = source.indexOf("}", index + 3);
    if (end === -1) return null;
    const hex = source.slice(index + 3, end);
    if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return null;
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff) return null;
    return [String.fromCodePoint(cp), end + 1];
  }
  const hex = source.slice(index + 2, index + 6);
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
  return [String.fromCharCode(parseInt(hex, 16)), index + 6];
}
function decodeStringEscape(source: string, index: number): [string, number] {
  const ch = source[index];
  if (ch === undefined) return ["", index];
  const simple: Record<string, string> = {
    n: "\n",
    r: "\r",
    t: "\t",
    b: "\b",
    f: "\f",
    v: "\v",
    "0": "\0",
    "\\": "\\",
    "'": "'",
    '"': '"',
    "`": "`",
  };
  if (ch in simple) return [simple[ch]!, index + 1];
  if (ch === "x") {
    const hex = source.slice(index + 1, index + 3);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return [String.fromCharCode(parseInt(hex, 16)), index + 3];
  }
  if (ch === "u") {
    if (source[index + 1] === "{") {
      const end = source.indexOf("}", index + 2);
      if (end !== -1) {
        const hex = source.slice(index + 2, end);
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const cp = parseInt(hex, 16);
          if (cp <= 0x10ffff) return [String.fromCodePoint(cp), end + 1];
        }
      }
    } else {
      const hex = source.slice(index + 1, index + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) return [String.fromCharCode(parseInt(hex, 16)), index + 5];
    }
  }
  if (ch === "\n") return ["", index + 1];
  if (ch === "\r") return ["", source[index + 1] === "\n" ? index + 2 : index + 1];
  return [ch, index + 1];
}
function tokenizeSource(source: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  const n = source.length;
  let i = 0;
  let prev: SourceToken | undefined;
  const push = (type: SourceToken["type"], value: string): void => {
    const token = { type, value };
    tokens.push(token);
    prev = token;
  };
  const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch) || ch.charCodeAt(0) > 127;
  const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) > 127;
  const canStartRegex = (): boolean => {
    if (!prev) return true;
    if (prev.type === "ident") return REGEX_PREFIX_KEYWORDS.has(prev.value);
    if (prev.type === "punct") return !REGEX_FORBIDDEN_PREFIX.has(prev.value);
    return false;
  };
  const readString = (quote: string): string => {
    i++;
    let value = "";
    while (i < n) {
      const ch = source[i]!;
      if (ch === "\\") {
        const [decoded, next] = decodeStringEscape(source, i + 1);
        value += decoded;
        i = next;
        continue;
      }
      if (ch === quote) {
        i++;
        break;
      }
      if (ch === "\n") break;
      value += ch;
      i++;
    }
    return value;
  };
  const scanCode = (stopAtTemplateBrace: boolean): void => {
    let braceDepth = 0;
    while (i < n) {
      const ch = source[i]!;
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < n && source[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && source[i + 1] === "*") {
        i += 2;
        while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
        i = Math.min(n, i + 2);
        continue;
      }
      if (ch === '"' || ch === "'") {
        push("string", readString(ch));
        continue;
      }
      if (ch === "`") {
        i++;
        push("template", "");
        while (i < n) {
          const t = source[i]!;
          if (t === "\\") {
            i += 2;
            continue;
          }
          if (t === "`") {
            i++;
            push("template", "");
            break;
          }
          if (t === "$" && source[i + 1] === "{") {
            i += 2;
            push("punct", "${");
            scanCode(true);
            push("punct", "}");
            continue;
          }
          i++;
        }
        continue;
      }
      if (ch === "/" && canStartRegex()) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          const r = source[j]!;
          if (r === "\\") {
            j += 2;
            continue;
          }
          if (r === "\n") break;
          if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) {
            j++;
            while (j < n && /[A-Za-z]/.test(source[j]!)) j++;
            closed = true;
            break;
          }
          j++;
        }
        if (closed) {
          push("regex", source.slice(i, j));
          i = j;
          continue;
        }
      }
      const startsEscapedIdent = ch === "\\" && source[i + 1] === "u" && decodeUnicodeEscapeAt(source, i) !== null;
      if (isIdentStart(ch) || startsEscapedIdent) {
        let j = i;
        let value = "";
        while (j < n) {
          const c = source[j]!;
          if (c === "\\" && source[j + 1] === "u") {
            const esc = decodeUnicodeEscapeAt(source, j);
            if (esc) {
              value += esc[0];
              j = esc[1];
              continue;
            }
            break;
          }
          if (value === "" ? isIdentStart(c) : isIdentPart(c)) {
            value += c;
            j++;
            continue;
          }
          break;
        }
        if (value !== "") {
          push("ident", value);
          i = j;
          continue;
        }
      }
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[0-9A-Za-z_.]/.test(source[j]!)) j++;
        push("number", source.slice(i, j));
        i = j;
        continue;
      }
      if (ch === "{" && stopAtTemplateBrace) {
        braceDepth++;
        push("punct", "{");
        i++;
        continue;
      }
      if (ch === "}" && stopAtTemplateBrace) {
        if (braceDepth === 0) {
          i++;
          return;
        }
        braceDepth--;
        push("punct", "}");
        i++;
        continue;
      }
      const triple = source.slice(i, i + 3);
      if (["===", "!==", ">>>", "**=", "<<=", ">>="].includes(triple)) {
        push("punct", triple);
        i += 3;
        continue;
      }
      const pair = source.slice(i, i + 2);
      if (["=>", "?.", "++", "--", "==", "!=", "<=", ">=", "&&", "||", "??", "**", "<<", ">>"].includes(pair)) {
        push("punct", pair);
        i += 2;
        continue;
      }
      push("punct", ch);
      i++;
    }
  };
  scanCode(false);
  return tokens;
}
function findForbiddenSource(source: string): string[] {
  const findings = new Set<string>();
  const tokens = tokenizeSource(source);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const next2 = tokens[i + 2];
    if (token.type === "string") {
      const receiver = tokens[i - 2];
      const computedReceiver =
        (receiver?.type === "ident" && !REGEX_PREFIX_KEYWORDS.has(receiver.value)) ||
        (receiver?.type === "punct" && [")", "]", "}"].includes(receiver.value));
      if (prev?.type === "punct" && prev.value === "[" && computedReceiver && BANNED_COMPUTED_PROPERTIES.has(token.value)) {
        findings.add(`computed property:${token.value}`);
      }
      continue;
    }
    if (token.type !== "ident") continue;
    const value = token.value;
    if (value === "from" && next?.type === "string") {
      if (!ALLOWED_IMPORT_MODULES.has(next.value)) findings.add(`import:${next.value}`);
      continue;
    }
    if (value === "import") {
      if (prev?.type === "punct" && (prev.value === "." || prev.value === "?.")) continue;
      if (next?.type === "punct" && next.value === "(") {
        findings.add("dynamic import");
        continue;
      }
      if (next?.type === "string") {
        if (!ALLOWED_IMPORT_MODULES.has(next.value)) findings.add(`import:${next.value}`);
        continue;
      }
      continue;
    }
    if (value === "process") {
      if (next?.type === "punct" && next.value === "." && next2?.type === "ident" && ALLOWED_PROCESS_PROPERTIES.has(next2.value)) {
        continue;
      }
      if (next?.type === "punct" && next.value === "[") findings.add("process computed");
      else if (next?.type === "punct" && next.value === "." && next2?.type === "ident") findings.add(`process.${next2.value}`);
      else findings.add("process");
      continue;
    }
    if (value === "Math") {
      if (next?.type === "punct" && next.value === "." && next2?.type === "ident") {
        if (next2.value === "random") findings.add("Math.random");
        continue;
      }
      if (next?.type === "punct" && next.value === "[") findings.add("Math computed");
      else findings.add("Math");
      continue;
    }
    const label = BANNED_IDENTIFIER_LABELS.get(value);
    if (label) findings.add(label);
  }
  return [...findings];
}

const FORBIDDEN_SOURCE_SYNTHETIC = [
  'import fs from "fs";',
  'import cp from "node:child_process";',
  "const t = performance.now();",
  "const now = new Date();",
  "const id = crypto.randomUUID();",
  'const now = Date["now"]();',
  'const r = globalThis.Math["random"]();',
  "const secret = process.env.SECRET;",
  'const body = await fetch("https://example.com");',
  'import fs from"fs";',
  'import{readFileSync}from"node:fs";',
  'import{execSync as x}from"node:child_process";',
  'export*from"node:child_process";',
  'import"node:child_process";',
  'const url = "https://example.com"; const body = await fetch(url);',
  'const url = `https://example.com/${1}`; const body = await fetch(url);',
  'const stamp = `now=${Date.now()}`;',
  'const t = `t=${performance.now()}`;',
  'const r = `r=${Math.random()}`;',
  'const fn = (0, eval); fn("1+1");',
  'const fn = (0, Function); fn("return 1");',
  'const secret = process["env"].SECRET;',
  'const f = globalThis["fetch"];',
  'const r = Math["random"]();',
  'const fn = ev\\u0061l;',
  'const fn = \\u0065val;',
  'const secret = proce\\u0073s.env.SECRET;',
  'const body = await f\\u0065tch("https://example.com");',
];
const ALLOWED_SOURCE_SYNTHETIC = [
  'import { createHash } from "node:crypto";',
  'const url = "https://example.com";',
  'const label = `slot=${Math.min(1, 2)}`;',
  "const args = process.argv.slice(2);",
  "const out = process.stdout;",
  'const hash = createHash("sha256").update("https://example.com").digest("hex");',
  'const comment = "/* // fetch */";',
];

const INVALID_OPTIONS: [string, unknown][] = [
  ["options null", null],
  ["options array", []],
  ["options string", "seed=1"],
  ["unknown key", { foo: 1 }],
  ["symbol-keyed unknown option", { [Symbol("unknown")]: 1 }],
  ["symbol-keyed unknown option with valid seed", { seed: 1, [Symbol("extra")]: true }],
  ["seed NaN", { seed: NaN }],
  ["seed Infinity", { seed: Infinity }],
  ["seed non-integer", { seed: 1.5 }],
  ["seed negative", { seed: -1 }],
  ["seed above uint32", { seed: 0x100000000 }],
  ["members zero", { members: 0 }],
  ["members negative", { members: -1 }],
  ["members NaN", { members: NaN }],
  ["members Infinity", { members: Infinity }],
  ["members non-integer", { members: 1.5 }],
  ["members above cap", { members: 1001 }],
  ["members 1e9", { members: 1_000_000_000 }],
  ["members MAX_SAFE_INTEGER", { members: Number.MAX_SAFE_INTEGER }],
  ["firstInvite negative", { firstInvite: -1 }],
  ["firstInvite non-integer", { firstInvite: 0.5 }],
  ["firstInvite NaN", { firstInvite: NaN }],
  ["firstInvite Infinity", { firstInvite: Infinity }],
  ["firstInvite above members", { firstInvite: 241 }],
  ["firstInvite above explicit members", { members: 2, firstInvite: 3 }],
  ["maxFakes zero", { maxFakes: 0 }],
  ["maxFakes negative", { maxFakes: -1 }],
  ["maxFakes non-integer", { maxFakes: 1.5 }],
  ["maxFakes NaN", { maxFakes: NaN }],
  ["maxFakes Infinity", { maxFakes: Infinity }],
  ["maxFakes above cap", { maxFakes: 1001 }],
  ["maxFakes MAX_SAFE_INTEGER", { maxFakes: Number.MAX_SAFE_INTEGER }],
  ["sybilsToRank zero", { sybilsToRank: 0 }],
  ["sybilsToRank negative", { sybilsToRank: -1 }],
  ["sybilsToRank non-integer", { sybilsToRank: 1.5 }],
  ["sybilsToRank NaN", { sybilsToRank: NaN }],
  ["sybilsToRank Infinity", { sybilsToRank: Infinity }],
  ["sybilsToRank above cap", { sybilsToRank: 1001 }],
  ["sybilsToRank MAX_SAFE_INTEGER", { sybilsToRank: Number.MAX_SAFE_INTEGER }],
  ["maxFakes and sybilsToRank MAX_SAFE_INTEGER", { maxFakes: Number.MAX_SAFE_INTEGER, sybilsToRank: Number.MAX_SAFE_INTEGER }],
  ["vouchRate negative", { vouchRate: -0.1 }],
  ["vouchRate > 1", { vouchRate: 1.1 }],
  ["vouchRate NaN", { vouchRate: NaN }],
  ["vouchRate Infinity", { vouchRate: Infinity }],
  ["slashRate negative", { slashRate: -0.1 }],
  ["slashRate > 1", { slashRate: 1.1 }],
  ["slashRate NaN", { slashRate: NaN }],
  ["slashRate Infinity", { slashRate: Infinity }],
  ["popularityNoise negative", { popularityNoise: -1 }],
  ["popularityNoise NaN", { popularityNoise: NaN }],
  ["popularityNoise Infinity", { popularityNoise: Infinity }],
];
function rejectsOptions(input: unknown): boolean {
  try {
    runVouchCostSim(input as VouchCostOptions);
    return false;
  } catch {
    return true;
  }
}
const VALID_OPTIONS: [string, VouchCostOptions][] = [
  ["seed 0", { seed: 0 }],
  ["seed uint32 max", { seed: 0xffffffff }],
  ["members 1", { members: 1 }],
  ["members 5 with omitted firstInvite", { members: 5 }],
  ["members 5 firstInvite 5", { members: 5, firstInvite: 5 }],
  ["members cap 1000", { members: 1000 }],
  ["maxFakes 1", { maxFakes: 1 }],
  ["maxFakes cap 1000", { maxFakes: 1000 }],
  ["sybilsToRank 1", { sybilsToRank: 1 }],
  ["sybilsToRank cap 1000", { sybilsToRank: 1000 }],
  ["all caps 1000", { members: 1000, maxFakes: 1000, sybilsToRank: 1000 }],
  ["vouchRate 0", { vouchRate: 0 }],
  ["vouchRate 1", { vouchRate: 1 }],
  ["slashRate 0", { slashRate: 0 }],
  ["slashRate 1", { slashRate: 1 }],
  ["popularityNoise 0", { popularityNoise: 0 }],
];
const BOUNDED = ["mutualYes", "founderCoverage", "gini", "noShow", "topDecileFakeShare"] as const;
const MISS_PREFIX: Record<keyof VouchCostReport["checks"], string> = {
  sybilCostHigher: "sybilCost:",
  mutualYesNotLower: "mutualYes:",
  founderCoverageNotLower: "founderCoverage:",
  giniNotHigher: "gini:",
  noShowNotHigher: "noShow:",
};

export async function vouchCostBlock(b: Block): Promise<void> {
  const first = runVouchCostSim({ seed: 1 });
  const replay = runVouchCostSim({ seed: 1 });
  b.gate("vouch-cost sim is deterministic for a fixed seed", digest(first) === digest(replay), `digest=${digest(first)}`);
  b.gate(
    "vouch-cost sim reports schema and self-run caveat",
    first.schema === "thenetwork/vouch-cost-sim/1" &&
      /self-run/.test(first.caveat) &&
      /no chain/.test(first.caveat) &&
      /no token/.test(first.caveat),
    `${first.schema}; ${first.caveat}`,
  );

  const reports = SEEDS.map(seed => runVouchCostSim({ seed }));
  const boundFailures: string[] = [];
  for (const r of reports) {
    for (const policy of ["baseline", "pii-free"] as const) {
      const m = r.metrics[policy];
      for (const key of BOUNDED) {
        const value = m[key];
        if (!(Number.isFinite(value) && value >= 0 && value <= 1)) boundFailures.push(`seed ${r.seed} ${policy} ${key}=${value}`);
      }
      const c = m.sybilCostFakes;
      if (!(c === null || (Number.isInteger(c) && c >= 1 && c <= r.options.maxFakes))) boundFailures.push(`seed ${r.seed} ${policy} sybilCostFakes=${c}`);
    }
  }
  b.gate("vouch-cost metrics stay in [0,1] and sybil cost stays within maxFakes", boundFailures.length === 0, boundFailures.join("; ") || `seeds ${SEEDS.join(",")}`);
  const sybilCost = (r: VouchCostReport, policy: "baseline" | "pii-free"): number => {
    const value = r.metrics[policy].sybilCostFakes;
    return value === null ? r.options.maxFakes + 1 : value;
  };
  const sybilWinFailures = reports.flatMap(r => {
    const baseline = r.metrics.baseline.sybilCostFakes;
    return baseline !== null && sybilCost(r, "pii-free") > baseline ? [] : [`seed ${r.seed} baseline=${baseline} pii-free=${r.metrics["pii-free"].sybilCostFakes}`];
  });
  b.gate("vouch-cost: under RING_INVITER_ROOTS=1, PII-free sybil cost exceeds finite baseline cost on seeds 1-5", sybilWinFailures.length === 0, sybilWinFailures.join("; ") || `seeds ${SEEDS.join(",")}`);

  const ringSeed1R2 = runVouchCostRingSim({ seed: 1 }, 2);
  const ringSeed1R2Mutual = runVouchCostRingSim({ seed: 1 }, 2, 1.25);
  const ringSeed3R4 = runVouchCostRingSim({ seed: 3 }, 4);
  const ringNoVouchR2 = runVouchCostRingSim({ seed: 1, members: 240, vouchRate: 0, popularityNoise: 10 }, 2);
  const ringSeed1R1Mutual = runVouchCostRingSim({ seed: 1 }, 1, 1.25);
  const ringCost = (r: VouchCostReport, policy: "baseline" | "pii-free") => r.metrics[policy].sybilCostFakes;
  const ringFailures: string[] = [];
  if (!(ringCost(ringSeed1R2, "baseline") === 7 && ringCost(ringSeed1R2, "pii-free") === 10)) {
    ringFailures.push(`R=2 seed1 baseline=${ringCost(ringSeed1R2, "baseline")} pii-free=${ringCost(ringSeed1R2, "pii-free")}`);
  }
  if (!(ringCost(ringSeed1R2Mutual, "baseline") === 7 && ringCost(ringSeed1R2Mutual, "pii-free") === 8)) {
    ringFailures.push(`R=2 mutual seed1 baseline=${ringCost(ringSeed1R2Mutual, "baseline")} pii-free=${ringCost(ringSeed1R2Mutual, "pii-free")}`);
  }
  if (!(ringCost(ringSeed3R4, "baseline") === 8 && ringCost(ringSeed3R4, "pii-free") === 7)) {
    ringFailures.push(`R=4 seed3 baseline=${ringCost(ringSeed3R4, "baseline")} pii-free=${ringCost(ringSeed3R4, "pii-free")}`);
  }
  if (!(ringCost(ringNoVouchR2, "baseline") === 10 && ringCost(ringNoVouchR2, "pii-free") === 3)) {
    ringFailures.push(`R=2 vouchRate=0 baseline=${ringCost(ringNoVouchR2, "baseline")} pii-free=${ringCost(ringNoVouchR2, "pii-free")}`);
  }
  if (!(ringCost(ringSeed1R1Mutual, "pii-free") === null)) {
    ringFailures.push(`R=1 mutual seed1 pii-free=${ringCost(ringSeed1R1Mutual, "pii-free")}`);
  }
  b.gate(
    "vouch-cost: multi-root rings make PII-free sybil cost finite and can undercut baseline",
    ringFailures.length === 0,
    ringFailures.join("; ") ||
      `R=2 seed1 7->10; R=2 mutual 7->8; R=4 seed3 8->7 (lower); R=2 vouchRate=0 10->3 (lower); R=1 mutual still null`,
  );

  const tinyFinite = runVouchCostSim({ members: 1, firstInvite: 1, maxFakes: 32 });
  const fourMembers = runVouchCostSim({ members: 4, maxFakes: 32 });
  const boundaryFailures: string[] = [];
  if (!(tinyFinite.metrics.baseline.sybilCostFakes === 2 && tinyFinite.metrics["pii-free"].sybilCostFakes === 10)) {
    boundaryFailures.push(`members=1 baseline=${tinyFinite.metrics.baseline.sybilCostFakes} pii-free=${tinyFinite.metrics["pii-free"].sybilCostFakes}`);
  }
  if (!(fourMembers.metrics.baseline.sybilCostFakes === 3 && fourMembers.metrics["pii-free"].sybilCostFakes === null)) {
    boundaryFailures.push(`members=4 baseline=${fourMembers.metrics.baseline.sybilCostFakes} pii-free=${fourMembers.metrics["pii-free"].sybilCostFakes}`);
  }
  b.gate(
    "vouch-cost: R=1 null boundary holds when top decile <= members; tiny members give a finite PII-free win",
    boundaryFailures.length === 0,
    boundaryFailures.join("; ") ||
      `members=1 baseline=2 pii-free=10 (finite win); members=4 baseline=3 pii-free=null (maxFakes=32)`,
  );

  const forbiddenOutput = reports.flatMap(r => (FORBIDDEN_OUTPUT.test(JSON.stringify(r)) ? [`seed ${r.seed}`] : []));
  b.gate("vouch-cost output has no names, lookup, room writes, appearance or standing fields", forbiddenOutput.length === 0, forbiddenOutput.join(",") || `seeds ${SEEDS.join(",")}`);
  const source = readFileSync(new URL("../harness/vouchCost.ts", import.meta.url), "utf8");
  const sourceFindings = findForbiddenSource(source);
  const syntheticSourceFindings = FORBIDDEN_SOURCE_SYNTHETIC.filter(snippet => findForbiddenSource(snippet).length === 0);
  const allowedSourceFindings = ALLOWED_SOURCE_SYNTHETIC.filter(snippet => findForbiddenSource(snippet).length > 0);
  b.gate(
    "vouch-cost harness tokenizer-based import/banned-global scan rejects I/O, network, lookup, room writes, wall clock, Math.random, process.env and dynamic imports",
    sourceFindings.length === 0 && syntheticSourceFindings.length === 0 && allowedSourceFindings.length === 0,
    [...sourceFindings, ...syntheticSourceFindings, ...allowedSourceFindings.map(snippet => `benign:${snippet}`)].join(",") || `source clean; ${FORBIDDEN_SOURCE_SYNTHETIC.length}/${FORBIDDEN_SOURCE_SYNTHETIC.length} synthetic bypasses rejected; ${ALLOWED_SOURCE_SYNTHETIC.length}/${ALLOWED_SOURCE_SYNTHETIC.length} benign snippets accepted`,
  );
  const optionFailures = INVALID_OPTIONS.filter(([, input]) => !rejectsOptions(input)).map(([label]) => label);
  b.gate(
    "vouch-cost rejects invalid options up front",
    optionFailures.length === 0,
    optionFailures.join(",") || `${INVALID_OPTIONS.length}/${INVALID_OPTIONS.length} invalid option cases rejected`,
  );
  const validOptionFailures: string[] = [];
  for (const [label, input] of VALID_OPTIONS) {
    try {
      const report = runVouchCostSim(input);
      if (report.options.members < 1 || report.options.firstInvite > report.options.members) validOptionFailures.push(`${label}: bad resolved options`);
    } catch (e) {
      validOptionFailures.push(`${label}: ${(e as Error).message}`);
    }
  }
  b.gate(
    "vouch-cost accepts valid option boundaries and caps omitted firstInvite at members",
    validOptionFailures.length === 0,
    validOptionFailures.join("; ") || `${VALID_OPTIONS.length}/${VALID_OPTIONS.length} valid option cases accepted`,
  );

  const missFailures: string[] = [];
  for (const r of reports) {
    if (r.ok !== (r.missList.length === 0)) missFailures.push(`seed ${r.seed} ok=${r.ok} missList=${r.missList.length}`);
    for (const [key, prefix] of Object.entries(MISS_PREFIX) as [keyof VouchCostReport["checks"], string][]) {
      const hasMiss = r.missList.some(m => m.startsWith(prefix));
      if (r.checks[key] === hasMiss) missFailures.push(`seed ${r.seed} ${key}=${r.checks[key]} hasMiss=${hasMiss}`);
    }
  }
  b.gate("vouch-cost miss list records every failed check and ok agrees", missFailures.length === 0, missFailures.join("; ") || `seed 1: ${JSON.stringify(first.missList)}`);

  await b.run("vouch-cost handles a minimum one-member world and stays bounded", () => {
    const tiny = runVouchCostSim({ members: 1, firstInvite: 1 });
    expect(tiny.metrics.baseline.members).toBe(1);
    expect(tiny.metrics["pii-free"].founderCoverage).toBeGreaterThanOrEqual(0);
    expect(tiny.metrics["pii-free"].founderCoverage).toBeLessThanOrEqual(1);
    expect(Number.isFinite(tiny.metrics.baseline.gini)).toBe(true);
  });

  const sweep = SWEEP_SEEDS.map(seed => runVouchCostSim({ seed }));
  for (const [key, label] of Object.entries(CHECK_LABELS) as [keyof VouchCostReport["checks"], string][]) {
    const offTarget = sweep.filter(r => !r.checks[key]).map(r => r.seed);
    const sample = offTarget.slice(0, 10);
    const detail = `${offTarget.length}/${SWEEP_SEEDS.length} seeds off target${sample.length ? `: ${sample.join(",")}${offTarget.length > sample.length ? `,... (+${offTarget.length - sample.length} more)` : ""}` : ""}`;
    b.track(`vouch-cost: ${label} across seeds 1-${SWEEP_SEEDS.length}`, offTarget.length === 0, detail);
  }

  const b1 = first.metrics.baseline;
  const p1 = first.metrics["pii-free"];
  b.gate("vouch-cost: seed 1 top-decile fake share uses top-decile denominator", b1.topDecileFakeShare === 0.24 && p1.topDecileFakeShare === 0, `baseline ${b1.topDecileFakeShare} pii-free ${p1.topDecileFakeShare}`);
  const zeroFounder = runVouchCostSim({ firstInvite: 0 });
  b.gate(
    "vouch-cost: firstInvite=0 yields zero founders and zero founderCoverage",
    zeroFounder.metrics.baseline.founders === 0 &&
      zeroFounder.metrics.baseline.founderCoverage === 0 &&
      zeroFounder.metrics["pii-free"].founderCoverage === 0,
    `baseline founders=${zeroFounder.metrics.baseline.founders} coverage=${zeroFounder.metrics.baseline.founderCoverage}; pii-free coverage=${zeroFounder.metrics["pii-free"].founderCoverage}`,
  );
  b.gate(
    "vouch-cost: seed 1 independentVouchesThreshold computed for pii-free and null for baseline",
    p1.independentVouchesThreshold !== null && p1.independentVouchesThreshold > 0 && b1.independentVouchesThreshold === null,
    `baseline ${b1.independentVouchesThreshold} pii-free ${p1.independentVouchesThreshold}`,
  );
}
