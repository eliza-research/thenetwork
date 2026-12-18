import { readFileSync } from "node:fs";
import { runVouchCostSim, type VouchCostReport } from "../harness/vouchCost.ts";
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
const FORBIDDEN_SOURCE = /node:fs|writeFile|\bfetch\s*\(|\blookup\b|\broomWrite\b|Math\.random|Date\.now/;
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
  const inviteEdge = [0, 0.5, 1].map(firstInvite => runVouchCostSim({ firstInvite }));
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
    inviteEdgeFailures.join("; ") || `firstInvite 0/0.5/1: baseline finite, PII-free null, sybilCostHigher tracked`,
  );
  b.gate("vouch-cost: seed 1 independent vouches per ranked sybil computed", first.metrics["pii-free"].independentVouchesPerRankedSybil > 0, `baseline ${b1.independentVouchesPerRankedSybil} pii-free ${p1.independentVouchesPerRankedSybil}`);
}
