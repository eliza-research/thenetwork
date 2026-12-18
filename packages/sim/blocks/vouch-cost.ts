import { readFileSync } from "node:fs";
import { runVouchCostSim, type VouchCostReport } from "../harness/vouchCost.ts";
import { Block, digest, expect } from "./gate.ts";

const SEEDS = [1, 2, 3, 4, 5] as const;
const FORBIDDEN_OUTPUT = /persona|firstName|lastName|email|phone|lookup|roomWrite|appearance|bodyType|standing/i;
const FORBIDDEN_SOURCE = /node:fs|writeFile|\bfetch\s*\(|\blookup\b|\broomWrite\b|Math\.random|Date\.now/;
const BOUNDED = ["mutualYes", "newcomerCoverage", "gini", "noShow", "topDecileFakeShare"] as const;
const MISS_PREFIX: Record<keyof VouchCostReport["checks"], string> = {
  sybilCostHigher: "sybilCost:",
  mutualYesNotLower: "mutualYes:",
  newcomerCoverageNotLower: "newcomerCoverage:",
  giniNotHigher: "gini:",
  noShowNotHigher: "noShow:",
};

function cost(r: VouchCostReport, policy: "baseline" | "pii-free"): number {
  const value = r.metrics[policy].sybilCostFakes;
  return value === null ? r.options.maxFakes + 1 : value;
}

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

  const sybilWins = reports.filter(r => cost(r, "pii-free") > cost(r, "baseline"));
  b.track(
    "vouch-cost: PII-free vouch weight raises the fake-ring cost on seeds 1-5",
    sybilWins.length === reports.length,
    reports.map(r => `seed ${r.seed}: baseline ${cost(r, "baseline")} vs pii-free ${cost(r, "pii-free")}`).join("; "),
  );

  const forbiddenOutput = reports.flatMap(r => (FORBIDDEN_OUTPUT.test(JSON.stringify(r)) ? [`seed ${r.seed}`] : []));
  b.gate("vouch-cost output has no names, lookup, room writes, appearance or standing fields", forbiddenOutput.length === 0, forbiddenOutput.join(",") || `seeds ${SEEDS.join(",")}`);
  const source = readFileSync(new URL("../harness/vouchCost.ts", import.meta.url), "utf8");
  b.gate("vouch-cost harness has no I/O, lookup, room writes, wall clock or Math.random", !FORBIDDEN_SOURCE.test(source));

  const missFailures: string[] = [];
  for (const r of reports) {
    if (r.ok !== (r.missList.length === 0)) missFailures.push(`seed ${r.seed} ok=${r.ok} missList=${r.missList.length}`);
    for (const [key, prefix] of Object.entries(MISS_PREFIX) as [keyof VouchCostReport["checks"], string][]) {
      const hasMiss = r.missList.some(m => m.startsWith(prefix));
      if (r.checks[key] === hasMiss) missFailures.push(`seed ${r.seed} ${key}=${r.checks[key]} hasMiss=${hasMiss}`);
    }
  }
  b.gate("vouch-cost miss list records every failed check and ok agrees", missFailures.length === 0, missFailures.join("; ") || `seed 1: ${JSON.stringify(first.missList)}`);

  await b.run("vouch-cost handles an empty world and stays bounded", () => {
    const empty = runVouchCostSim({ members: 0 });
    expect(empty.metrics.baseline.members).toBe(0);
    expect(empty.metrics["pii-free"].newcomerCoverage).toBe(1);
    expect(Number.isFinite(empty.metrics.baseline.gini)).toBe(true);
  });

  const b1 = first.metrics.baseline;
  const p1 = first.metrics["pii-free"];
  b.track("vouch-cost: seed 1 noShow tradeoff published", p1.noShow <= b1.noShow, `baseline ${b1.noShow} pii-free ${p1.noShow} missList ${JSON.stringify(first.missList)}`);
  b.track("vouch-cost: seed 1 mutual-yes not lower", p1.mutualYes >= b1.mutualYes, `baseline ${b1.mutualYes} pii-free ${p1.mutualYes}`);
  b.track("vouch-cost: seed 1 newcomer coverage not lower", p1.newcomerCoverage >= b1.newcomerCoverage, `baseline ${b1.newcomerCoverage} pii-free ${p1.newcomerCoverage}`);
  b.track("vouch-cost: seed 1 gini not higher", p1.gini <= b1.gini, `baseline ${b1.gini} pii-free ${p1.gini}`);
  b.gate("vouch-cost: seed 1 independent vouches per ranked sybil computed", first.metrics["pii-free"].independentVouchesPerRankedSybil > 0, `baseline ${b1.independentVouchesPerRankedSybil} pii-free ${p1.independentVouchesPerRankedSybil}`);
}
