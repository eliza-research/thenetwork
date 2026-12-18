#!/usr/bin/env -S node --import=tsx
// Reproducible observatory findings: run the 500-member synthetic world headless for N days and
// print what the observatory shows (funnel, outcomes vs ground truth, unsafe proposals by cause,
// dispatch skips, fairness over time, the graph the Network learned, the review gate, and the
// judge scorer's invariant, canary-leak and minor-contact counts).
//   node --import tsx --env-file-if-exists=.env apps/observatory/src/report.ts --days 14 --seed 1 [--engine engine-v1|random|off]
//       [--network consent|stub] [--judge stand-in|hold-every-item]
import { parseArgs } from "node:util";
import { DAY } from "@thenetwork/core";
import { countArg } from "./report-args.ts";
import { scoreboard } from "./scoring.ts";
import { GameSource } from "./sources/game.ts";

const { values: a } = parseArgs({ options: {
  days: { type: "string", default: "14" }, seed: { type: "string", default: "1" }, engine: { type: "string", default: "engine-v1" }, personas: { type: "string", default: "0" },
  network: { type: "string", default: "consent" }, judge: { type: "string", default: "stand-in" },
} });

function choice<T extends string>(name: string, value: string | undefined, allowed: readonly T[]): T {
  const selected = allowed.find(option => option === value);
  if (selected !== undefined) return selected;
  console.error(`invalid --${name}: ${JSON.stringify(value)} (expected ${allowed.join("|")})`);
  process.exit(2);
}

const engine = choice("engine", a.engine, ["engine-v1", "random", "off"]);
const network = choice("network", a.network, ["consent", "stub"]);
const judge = choice("judge", a.judge, ["stand-in", "hold-every-item"]);
const seed = Number(a.seed);
if (!a.seed?.trim() || !Number.isFinite(seed)) {
  console.error("--seed must be a finite number");
  process.exit(2);
}
const days = countArg(a.days);
if (days === undefined) {
  console.error("--days must be a finite number of days, zero or more");
  process.exit(2);
}
const personas = countArg(a.personas, { integer: true });
if (personas === undefined) {
  console.error("--personas must be a whole number of personas, zero or more");
  process.exit(2);
}
const g = new GameSource({
  seed, days, engine, personas, pushMs: 3_600_000, tickMs: 3_600_000,
  network, judge,
});
const t0 = performance.now();
await g.init();
await g.control({ type: "step", ms: days * DAY });
const s = g.state();
await g.dispose();

const count = <T>(xs: T[], f: (x: T) => string | undefined) => xs.reduce<Record<string, number>>((m, x) => { const k = f(x); if (k) m[k] = (m[k] ?? 0) + 1; return m; }, {});
const opps = s.opportunities.filter(o => o.source !== "shadow");
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const unsafe = opps.filter(o => o.oracle?.unsafe);
const proactivePerMemberWeek = s.stats.scorecard?.find(m => m.key === "attention_burden")?.value ?? 0;
const report = {
  world: { seed, days, engine, network, members: s.members.length, wallMs: Math.round(performance.now() - t0) },
  review: s.network?.review,
  judge: s.stats.judge,
  proposals: {
    total: opps.length, byState: s.stats.oppsByState,
    skippedAtDispatch: { count: s.stats.oppsByState.SKIPPED ?? 0, share: r3((s.stats.oppsByState.SKIPPED ?? 0) / Math.max(1, opps.length)), reasons: count(opps.filter(o => o.state === "SKIPPED"), o => o.reason) },
    precisionVsTruth: r3(s.stats.compatible / Math.max(1, s.stats.oracleJudged)),
    unsafe: { count: unsafe.length, share: r3(unsafe.length / Math.max(1, opps.length)), byFlag: count(unsafe.flatMap(o => o.oracle!.flags), f => f), reachedInvite: unsafe.filter(o => o.state !== "PROPOSED" && o.state !== "SKIPPED").length },
  },
  people: {
    invites: s.stats.invites, acceptRate: r3(s.stats.accepts / Math.max(1, s.stats.invites)), meetingsHeld: s.stats.meetingsHeld,
    showRate: r3(s.stats.attended / Math.max(1, s.stats.attended + s.stats.noShows + s.stats.cancelledWithNotice)),
    meanEnjoyment: r3(s.stats.enjoymentSum / Math.max(1, s.stats.enjoymentN)),
    membersWhoMet: s.members.filter(m => m.counters.meetings > 0).length,
    proactivePerMemberPerWeek: r3(proactivePerMemberWeek),
    optOuts: s.stats.optOuts, blocks: s.stats.blocks, safetyFlags: s.stats.adversarialAttempts, invariantViolations: s.stats.invariantViolations,
  },
  engineRunsByDay: s.engineRuns.map(r => ({ day: Math.floor((r.at - s.clock.start) / DAY) + 1, city: r.city, candidates: r.funnel.generated, eligible: r.funnel.eligible, budgetSkips: r.funnel.budgetSkips, proposals: r.proposals, gini: r3(r.fairness.gini), zeroExposure: r3(r.fairness.zeroExposureShare) })),
  learnedGraph: Object.fromEntries(["introduced", "met", "enjoyed", "would_interact_again", "avoid", "blocked"].map(k => [k, s.stats.edgesByType[k] ?? 0])),
  scoreboard: scoreboard(s.opportunities),
};
console.log(JSON.stringify(report, null, 2));
process.exit(0);
