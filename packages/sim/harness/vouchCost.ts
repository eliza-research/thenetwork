import { Rng, hash32 } from "../../core/src/rng.ts";
import { gini } from "../../core/src/stats.ts";

export type VouchPolicy = "baseline" | "pii-free";

export interface VouchCostOptions {
  seed?: number;
  members?: number;
  firstInvite?: number;
  maxFakes?: number;
  sybilsToRank?: number;
  vouchRate?: number;
  slashRate?: number;
  popularityNoise?: number;
}

export interface VouchCostMetrics {
  policy: VouchPolicy;
  members: number;
  founders: number;
  sybilsToRank: number;
  sybilCostFakes: number | null;
  independentVouchesThreshold: number | null;
  topDecileFakeShare: number;
  mutualYes: number;
  founderCoverage: number;
  gini: number;
  noShow: number;
  vouches: number;
  slashed: number;
}

export interface VouchCostReport {
  schema: "thenetwork/vouch-cost-sim/1";
  caveat: string;
  seed: number;
  options: Required<VouchCostOptions>;
  metrics: Record<VouchPolicy, VouchCostMetrics>;
  missList: string[];
  checks: {
    sybilCostHigher: boolean;
    mutualYesNotLower: boolean;
    founderCoverageNotLower: boolean;
    giniNotHigher: boolean;
    noShowNotHigher: boolean;
  };
  ok: boolean;
}

interface Member {
  id: string;
  founder: boolean;
  lineage: number;
  reliability: number;
  quality: number;
  slashed: boolean;
  vouchesReceived: number;
  independentVouchers: number;
  mutualYes: number;
  intros: number;
}

interface Edge {
  from: number;
  to: number;
  mutual: boolean;
}

interface World {
  members: Member[];
  edges: Edge[];
}

const SCHEMA = "thenetwork/vouch-cost-sim/1" as const;
const RING_INVITER_ROOTS = 1;
const RING_MUTUAL_MULTIPLIER = 1;
export const VOUCH_COST_CAVEAT = "self-run synthetic simulation; not production, no chain, no token";

function round(x: number, digits = 4): number {
  const p = 10 ** digits;
  return Math.round(x * p) / p;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

function buildWorld(opts: Required<VouchCostOptions>): World {
  const rng = new Rng(opts.seed);
  const members: Member[] = [];
  for (let i = 0; i < opts.members; i++) {
    const founder = i < opts.firstInvite;
    let inviter = 0;
    if (i > 0) inviter = Math.floor(rng.next() * i);
    const lineage = i === 0 || founder ? i : members[Math.max(0, Math.min(i - 1, inviter))]!.lineage;
    const quality = clamp(0.25 + 0.5 * rng.next() + (founder ? 0.15 : 0), 0, 1);
    const reliability = clamp(0.35 + 0.55 * rng.next() + (quality - 0.5) * 0.2, 0, 1);
    members.push({
      id: `p${String(i + 1).padStart(3, "0")}`,
      founder,
      lineage,
      reliability,
      quality,
      slashed: rng.next() < opts.slashRate,
      vouchesReceived: 0,
      independentVouchers: 0,
      mutualYes: 0,
      intros: 0,
    });
  }
  const edges: Edge[] = [];
  for (let a = 0; a < members.length; a++) {
    for (let b = a + 1; b < members.length; b++) {
      const ma = members[a]!;
      const mb = members[b]!;
      const sameLineage = ma.lineage === mb.lineage;
      const qualityAffinity = 1 - Math.abs(ma.quality - mb.quality);
      const reliability = 0.4 + 0.6 * ((ma.reliability + mb.reliability) / 2);
      const p = opts.vouchRate * (sameLineage ? 1.35 : 0.7) * qualityAffinity * reliability;
      if (rng.next() < p) {
        const reverse = rng.next() < 0.12 + 0.55 * Math.min(ma.reliability, mb.reliability) * (0.5 + qualityAffinity / 2);
        edges.push({ from: a, to: b, mutual: reverse });
        if (reverse) edges.push({ from: b, to: a, mutual: true });
      }
    }
  }
  return { members, edges };
}

interface WeightInputs {
  world: World;
  baselineWeights: number[];
  piiFreeWeights: number[];
}

function computeWeights(world: World, opts: Required<VouchCostOptions>): WeightInputs {
  const rng = new Rng(opts.seed ^ 0x51f15e);
  for (const m of world.members) {
    m.vouchesReceived = 0;
    m.independentVouchers = 0;
  }
  const piiFreeScore = world.members.map(() => 0);
  for (const e of world.edges) {
    world.members[e.to]!.vouchesReceived += 1;
    const from = world.members[e.from]!;
    const to = world.members[e.to]!;
    if (!from.slashed && from.lineage !== to.lineage) {
      to.independentVouchers += 1;
      piiFreeScore[e.to]! += 1 + (e.mutual ? 0.25 : 0);
    }
  }
  const baselineWeights = world.members.map(m => {
    const noise = (rng.next() - 0.5) * 2 * opts.popularityNoise;
    return Math.max(0, m.vouchesReceived + (m.founder ? 1 : 0) + noise);
  });
  const piiFreeWeights = world.members.map((m, i) => 1 + piiFreeScore[i]! + (m.founder ? 0.25 : 0));
  return { world, baselineWeights, piiFreeWeights };
}

function fakeWeight(k: number, policy: VouchPolicy, ringInviterRoots: number, ringMutualMultiplier: number): number {
  if (policy === "baseline") return k - 1;
  const lineages = Math.min(k, ringInviterRoots);
  const independent = k - Math.ceil(k / lineages);
  const raw = 1 + independent * ringMutualMultiplier;
  return Math.min(raw, k - 1);
}

function sybilCost(
  weights: readonly number[],
  policy: VouchPolicy,
  opts: Required<VouchCostOptions>,
  ringInviterRoots: number,
  ringMutualMultiplier: number,
): { cost: number | null; topShare: number } {
  let topShareAtCap = 0;
  for (let k = 1; k <= opts.maxFakes; k++) {
    const fakeW = fakeWeight(k, policy, ringInviterRoots, ringMutualMultiplier);
    const combined: { w: number; fake: boolean }[] = [
      ...weights.map(w => ({ w, fake: false })),
      ...Array.from({ length: k }, () => ({ w: fakeW, fake: true })),
    ];
    combined.sort((a, b) => b.w - a.w || Number(a.fake) - Number(b.fake));
    const topN = Math.max(1, Math.ceil(combined.length * 0.1));
    const inTop = combined.slice(0, topN).filter(x => x.fake).length;
    topShareAtCap = inTop / topN;
    if (inTop >= opts.sybilsToRank) {
      return { cost: k, topShare: topShareAtCap };
    }
  }
  return { cost: null, topShare: topShareAtCap };
}

function independentVouchesThreshold(weights: readonly number[], policy: VouchPolicy, opts: Required<VouchCostOptions>): number | null {
  if (policy === "baseline" || weights.length === 0) return null;
  const topN = Math.max(1, Math.ceil((weights.length + opts.sybilsToRank) * 0.1));
  if (topN > weights.length) return null;
  const sorted = [...weights].sort((a, b) => b - a);
  const threshold = sorted[topN - 1]!;
  const base = 1;
  if (base > threshold) return 0;
  return Math.floor((threshold - base) / 1.25) + 1;
}

function simulatePolicy(
  input: WeightInputs,
  policy: VouchPolicy,
  opts: Required<VouchCostOptions>,
  ringInviterRoots: number,
  ringMutualMultiplier: number,
): VouchCostMetrics {
  const world = input.world;
  const weights = policy === "baseline" ? input.baselineWeights : input.piiFreeWeights;
  const sybil = sybilCost(weights, policy, opts, ringInviterRoots, ringMutualMultiplier);
  const ranked = world.members.map((_, i) => ({ i, w: weights[i]! })).sort((a, b) => b.w - a.w || a.i - b.i);
  let intros = 0;
  let mutualYes = 0;
  let meetings = 0;
  let noShows = 0;
  const coveredFounders = new Set<number>();
  if (ranked.length > 0) {
    for (let slot = 0; slot < world.members.length; slot++) {
      const a = ranked[slot % ranked.length]!.i;
      const ma = world.members[a]!;
      for (let off = 1; off <= 3; off++) {
        const b = ranked[(slot + off * 7) % ranked.length]!.i;
        if (a === b) continue;
        const mb = world.members[b]!;
        const sharedLineage = ma.lineage === mb.lineage;
        const pYesA = clamp(0.16 + 0.42 * ma.reliability + 0.18 * mb.quality + (sharedLineage ? 0.08 : 0), 0, 0.95);
        const pYesB = clamp(0.16 + 0.42 * mb.reliability + 0.18 * ma.quality + (sharedLineage ? 0.08 : 0), 0, 0.95);
        const pairRng = new Rng(hash32("vouch-intro", opts.seed, Math.min(a, b), Math.max(a, b)));
        const yesLow = pairRng.next();
        const yesHigh = pairRng.next();
        const showDraw = pairRng.next();
        intros += 1;
        if (ma.founder) coveredFounders.add(a);
        if (mb.founder) coveredFounders.add(b);
        if (!((a < b ? yesLow : yesHigh) < pYesA && (a < b ? yesHigh : yesLow) < pYesB)) continue;
        mutualYes += 1;
        meetings += 1;
        const showP = clamp(0.55 + 0.4 * Math.min(ma.reliability, mb.reliability), 0, 0.98);
        if (showDraw > showP) noShows += 1;
      }
    }
  }
  const founderIndices = world.members.flatMap((m, i) => (m.founder ? [i] : []));
  const founders = founderIndices.length;
  return {
    policy,
    members: world.members.length,
    founders,
    sybilsToRank: opts.sybilsToRank,
    sybilCostFakes: sybil.cost,
    independentVouchesThreshold: independentVouchesThreshold(weights, policy, opts),
    topDecileFakeShare: round(sybil.topShare, 3),
    mutualYes: intros ? round(mutualYes / intros, 4) : 0,
    founderCoverage: founders ? round(founderIndices.filter(i => coveredFounders.has(i)).length / founders, 4) : 0,
    gini: round(gini(weights.map(w => Math.max(0, w))), 4),
    noShow: meetings ? round(noShows / meetings, 4) : 0,
    vouches: world.edges.length,
    slashed: world.members.filter(m => m.slashed).length,
  };
}

const VOUCH_COST_OPTION_KEYS = new Set([
  "seed",
  "members",
  "firstInvite",
  "maxFakes",
  "sybilsToRank",
  "vouchRate",
  "slashRate",
  "popularityNoise",
]);
const VOUCH_COST_DEFAULTS: Required<VouchCostOptions> = {
  seed: 1,
  members: 240,
  firstInvite: 10,
  maxFakes: 32,
  sybilsToRank: 1,
  vouchRate: 0.035,
  slashRate: 0.04,
  popularityNoise: 2.0,
};
// Keep the synthetic graph and fake-ring search bounded for caller-supplied options.
const MAX_MEMBERS = 1000;
const MAX_FAKES = 1000;
const MAX_SYBILS_TO_RANK = 1000;

function requireFinite(value: unknown, key: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`invalid vouch-cost option ${key}: expected a finite number`);
  }
  return value;
}

function requireInteger(value: unknown, key: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const n = requireFinite(value, key);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new RangeError(`invalid vouch-cost option ${key}: expected an integer in [${min}, ${max}]`);
  }
  return n;
}

function requireRate(value: unknown, key: string): number {
  const n = requireFinite(value, key);
  if (n < 0 || n > 1) throw new RangeError(`invalid vouch-cost option ${key}: expected a rate in [0, 1]`);
  return n;
}

function validateVouchCostOptions(raw: unknown): Required<VouchCostOptions> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("vouch-cost options must be an object");
  }
  const record = raw as Record<string, unknown>;
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== "string" || !VOUCH_COST_OPTION_KEYS.has(key)) {
      throw new TypeError(`unknown vouch-cost option: ${String(key)}`);
    }
  }
  const opts: Required<VouchCostOptions> = { ...VOUCH_COST_DEFAULTS };
  if (record.seed !== undefined) opts.seed = requireInteger(record.seed, "seed", 0, 0xffffffff);
  if (record.members !== undefined) opts.members = requireInteger(record.members, "members", 1, MAX_MEMBERS);
  if (record.firstInvite !== undefined) {
    opts.firstInvite = requireInteger(record.firstInvite, "firstInvite", 0, MAX_MEMBERS);
    if (opts.firstInvite > opts.members) {
      throw new RangeError("invalid vouch-cost option firstInvite: expected <= members");
    }
  } else {
    opts.firstInvite = Math.min(VOUCH_COST_DEFAULTS.firstInvite, opts.members);
  }
  if (record.maxFakes !== undefined) opts.maxFakes = requireInteger(record.maxFakes, "maxFakes", 1, MAX_FAKES);
  if (record.sybilsToRank !== undefined) opts.sybilsToRank = requireInteger(record.sybilsToRank, "sybilsToRank", 1, MAX_SYBILS_TO_RANK);
  if (record.vouchRate !== undefined) opts.vouchRate = requireRate(record.vouchRate, "vouchRate");
  if (record.slashRate !== undefined) opts.slashRate = requireRate(record.slashRate, "slashRate");
  if (record.popularityNoise !== undefined) {
    const noise = requireFinite(record.popularityNoise, "popularityNoise");
    if (noise < 0) throw new RangeError("invalid vouch-cost option popularityNoise: expected >= 0");
    opts.popularityNoise = noise;
  }
  return opts;
}

export function runVouchCostSim(options: VouchCostOptions = {}): VouchCostReport {
  return runVouchCostRingSim(options, RING_INVITER_ROOTS, RING_MUTUAL_MULTIPLIER);
}

export function runVouchCostRingSim(
  options: VouchCostOptions = {},
  ringInviterRoots = RING_INVITER_ROOTS,
  ringMutualMultiplier = RING_MUTUAL_MULTIPLIER,
): VouchCostReport {
  if (!Number.isInteger(ringInviterRoots) || ringInviterRoots < 1) {
    throw new RangeError("invalid ring model option ringInviterRoots: expected a positive integer");
  }
  if (!Number.isFinite(ringMutualMultiplier) || ringMutualMultiplier < 0) {
    throw new RangeError("invalid ring model option ringMutualMultiplier: expected a finite number >= 0");
  }
  const opts = validateVouchCostOptions(options);
  const world = buildWorld(opts);
  const weights = computeWeights(world, opts);
  const baseline = simulatePolicy(weights, "baseline", opts, ringInviterRoots, ringMutualMultiplier);
  const piiFree = simulatePolicy(weights, "pii-free", opts, ringInviterRoots, ringMutualMultiplier);
  const cost = (m: VouchCostMetrics) => (m.sybilCostFakes === null ? opts.maxFakes + 1 : m.sybilCostFakes);
  const checks = {
    sybilCostHigher: cost(piiFree) > cost(baseline),
    mutualYesNotLower: piiFree.mutualYes >= baseline.mutualYes,
    founderCoverageNotLower: piiFree.founderCoverage >= baseline.founderCoverage,
    giniNotHigher: piiFree.gini <= baseline.gini,
    noShowNotHigher: piiFree.noShow <= baseline.noShow,
  };
  const missList: string[] = [];
  if (!checks.sybilCostHigher) missList.push(`sybilCost: pii-free ${cost(piiFree)} <= baseline ${cost(baseline)} fakes needed for ${opts.sybilsToRank} ranked sybil(s)`);
  if (!checks.mutualYesNotLower) missList.push(`mutualYes: pii-free ${piiFree.mutualYes} < baseline ${baseline.mutualYes}`);
  if (!checks.founderCoverageNotLower) missList.push(`founderCoverage: pii-free ${piiFree.founderCoverage} < baseline ${baseline.founderCoverage}`);
  if (!checks.giniNotHigher) missList.push(`gini: pii-free ${piiFree.gini} > baseline ${baseline.gini}`);
  if (!checks.noShowNotHigher) missList.push(`noShow: pii-free ${piiFree.noShow} > baseline ${baseline.noShow}`);
  return {
    schema: SCHEMA,
    caveat: VOUCH_COST_CAVEAT,
    seed: opts.seed,
    options: opts,
    metrics: { baseline, "pii-free": piiFree },
    missList,
    checks,
    ok: missList.length === 0,
  };
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const report = runVouchCostSim();
  if (args.has("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const b = report.metrics.baseline;
    const p = report.metrics["pii-free"];
    process.stdout.write(
      `vouch-cost sim seed=${report.seed} members=${b.members} founders=${b.founders}\n` +
      `baseline: sybilCostFakes=${b.sybilCostFakes ?? ">" + report.options.maxFakes} mutualYes=${b.mutualYes} founderCoverage=${b.founderCoverage} gini=${b.gini} noShow=${b.noShow}\n` +
      `pii-free: sybilCostFakes=${p.sybilCostFakes ?? ">" + report.options.maxFakes} mutualYes=${p.mutualYes} founderCoverage=${p.founderCoverage} gini=${p.gini} noShow=${p.noShow}\n` +
      `ok=${report.ok} missList=${JSON.stringify(report.missList)}\n`,
    );
  }
  if (!report.ok) process.exitCode = 2;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
