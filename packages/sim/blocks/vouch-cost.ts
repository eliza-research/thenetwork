import { readFileSync } from "node:fs";
import { runVouchCostSim, type VouchCostOptions, type VouchCostReport } from "../harness/vouchCost.ts";
import { Block, digest, expect } from "./gate.ts";

const SEEDS = [1, 2, 3, 4, 5] as const;
const SWEEP_SEEDS = Array.from({ length: 500 }, (_, i) => i + 1);
const CHECK_LABELS: Record<keyof VouchCostReport["checks"], string> = {
  sybilCostHigher: "sybilCost",
  mutualYesNotLower: "mutualYes",
  newcomerCoverageNotLower: "newcomerCoverage",
  giniNotHigher: "gini",
  noShowNotHigher: "noShow",
};
const FORBIDDEN_OUTPUT = /persona|firstName|lastName|email|phone|lookup|roomWrite|appearance|bodyType|standing/i;
const ALLOWED_IMPORT_MODULES = new Set(["node:crypto"]);
const FORBIDDEN_IDENTIFIERS: [string, RegExp][] = [
  ["eval", /\beval\s*\(/],
  ["Function", /\bFunction\s*\(/],
  ["dynamic import", /\bimport\s*\(/],
  ["require", /\brequire\s*\(/],
  ["process.env", /\bprocess\s*\.\s*env\b/],
  ["process computed", /\bprocess\s*\[/],
  ["Date", /\bDate\b/],
  ["performance", /\bperformance\b/],
  ["crypto global", /\bcrypto\b/],
  ["fetch", /\bfetch\b/],
  ["writeFile", /\bwriteFile(?:Sync)?\b/],
  ["readFile", /\breadFile(?:Sync)?\b/],
  ["lookup", /\blookup\b/],
  ["roomWrite", /\broomWrite\b/],
  ["Math.random", /\bMath\b\s*\.\s*random\b/],
  ["Math computed", /\bMath\s*\[/],
  ["globalThis", /\bglobalThis\b/],
  ["window", /\bwindow\b/],
  ["WebSocket", /\bWebSocket\b/],
  ["XMLHttpRequest", /\bXMLHttpRequest\b/],
  ["setTimeout", /\bsetTimeout\b/],
  ["setInterval", /\bsetInterval\b/],
];
function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/`(?:\\[\s\S]|[^`\\])*`/g, "''")
    .replace(/"(?:\\[\s\S]|[^"\\])*"/g, "''")
    .replace(/'(?:\\[\s\S]|[^'\\])*'/g, "''");
}
function findForbiddenSource(source: string): string[] {
  const findings: string[] = [];
  for (const match of source.matchAll(/\bimport\s+(?:type\s+)?(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']/g)) {
    const spec = match[1]!;
    if (!ALLOWED_IMPORT_MODULES.has(spec)) findings.push(`import:${spec}`);
  }
  for (const match of source.matchAll(/\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/g)) {
    const spec = match[1]!;
    if (!ALLOWED_IMPORT_MODULES.has(spec)) findings.push(`export:${spec}`);
  }
  const code = stripCommentsAndStrings(source);
  for (const [label, pattern] of FORBIDDEN_IDENTIFIERS) {
    if (pattern.test(code)) findings.push(label);
  }
  for (const match of code.matchAll(/\bprocess\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    const prop = match[1]!;
    if (!new Set(["argv", "stdout", "exitCode"]).has(prop)) findings.push(`process.${prop}`);
  }
  return findings;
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
const BOUNDED = ["mutualYes", "newcomerCoverage", "gini", "noShow", "topDecileFakeShare"] as const;
const MISS_PREFIX: Record<keyof VouchCostReport["checks"], string> = {
  sybilCostHigher: "sybilCost:",
  mutualYesNotLower: "mutualYes:",
  newcomerCoverageNotLower: "newcomerCoverage:",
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
  const finiteFailures = reports.flatMap(r =>
    (["baseline", "pii-free"] as const).flatMap(policy => (r.metrics[policy].sybilCostFakes === null ? [`seed ${r.seed} ${policy}`] : [])),
  );
  b.gate("vouch-cost: both policies report a finite sybil cost on seeds 1-5", finiteFailures.length === 0, finiteFailures.join("; ") || `seeds ${SEEDS.join(",")}`);

  const forbiddenOutput = reports.flatMap(r => (FORBIDDEN_OUTPUT.test(JSON.stringify(r)) ? [`seed ${r.seed}`] : []));
  b.gate("vouch-cost output has no names, lookup, room writes, appearance or standing fields", forbiddenOutput.length === 0, forbiddenOutput.join(",") || `seeds ${SEEDS.join(",")}`);
  const source = readFileSync(new URL("../harness/vouchCost.ts", import.meta.url), "utf8");
  const sourceFindings = findForbiddenSource(source);
  const syntheticSourceFindings = FORBIDDEN_SOURCE_SYNTHETIC.filter(snippet => findForbiddenSource(snippet).length === 0);
  b.gate(
    "vouch-cost harness rejects I/O, network, lookup, room writes, wall clock, Math.random and process.env source patterns",
    sourceFindings.length === 0 && syntheticSourceFindings.length === 0,
    [...sourceFindings, ...syntheticSourceFindings].join(",") || `source clean; ${FORBIDDEN_SOURCE_SYNTHETIC.length}/${FORBIDDEN_SOURCE_SYNTHETIC.length} synthetic bypasses rejected`,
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
    expect(tiny.metrics["pii-free"].newcomerCoverage).toBeGreaterThanOrEqual(0);
    expect(tiny.metrics["pii-free"].newcomerCoverage).toBeLessThanOrEqual(1);
    expect(Number.isFinite(tiny.metrics.baseline.gini)).toBe(true);
  });

  const sweep = SWEEP_SEEDS.map(seed => runVouchCostSim({ seed }));
  for (const [key, label] of Object.entries(CHECK_LABELS) as [keyof VouchCostReport["checks"], string][]) {
    const offTarget = sweep.filter(r => !r.checks[key]).map(r => r.seed);
    b.track(
      `vouch-cost: ${label} across seeds 1-${SWEEP_SEEDS.length}`,
      offTarget.length === 0,
      `${offTarget.length}/${SWEEP_SEEDS.length} seeds off target${offTarget.length ? `: ${offTarget.join(",")}` : ""}`,
    );
  }

  const b1 = first.metrics.baseline;
  const p1 = first.metrics["pii-free"];
  b.gate("vouch-cost: seed 1 top-decile fake share uses top-decile denominator", b1.topDecileFakeShare === 0.24 && p1.topDecileFakeShare === 0.12, `baseline ${b1.topDecileFakeShare} pii-free ${p1.topDecileFakeShare}`);
  b.gate("vouch-cost: firstInvite=0 yields zero newcomers", runVouchCostSim({ firstInvite: 0 }).metrics.baseline.newcomers === 0);
  const inviteEdge = [0, 1].map(firstInvite => runVouchCostSim({ firstInvite }));
  const inviteEdgeFailures = inviteEdge.flatMap(r => {
    const failures: string[] = [];
    const fi = r.options.firstInvite;
    const baseCost = r.metrics.baseline.sybilCostFakes;
    const expectedNewcomers = fi === 0 ? 0 : 1;
    if (r.metrics.baseline.newcomers !== expectedNewcomers) failures.push(`fi=${fi} newcomers=${r.metrics.baseline.newcomers}`);
    if (r.metrics["pii-free"].sybilCostFakes !== null) failures.push(`fi=${fi} pii-free=${r.metrics["pii-free"].sybilCostFakes}`);
    if (baseCost === null || !Number.isInteger(baseCost)) failures.push(`fi=${fi} baseline=${baseCost}`);
    if (!r.checks.sybilCostHigher) failures.push(`fi=${fi} sybilCostHigher=false`);
    if (r.missList.some(m => m.startsWith("sybilCost:"))) failures.push(`fi=${fi} sybilCost miss present`);
    return failures;
  });
  b.gate(
    "vouch-cost: firstInvite<=1 null-caps PII-free sybil cost without a sybilCost miss",
    inviteEdgeFailures.length === 0,
    inviteEdgeFailures.join("; ") || `firstInvite 0/1: baseline finite, PII-free null, sybilCostHigher tracked`,
  );
  b.gate("vouch-cost: seed 1 independent vouches per ranked sybil computed", first.metrics["pii-free"].independentVouchesPerRankedSybil > 0, `baseline ${b1.independentVouchesPerRankedSybil} pii-free ${p1.independentVouchesPerRankedSybil}`);
}
