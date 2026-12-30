#!/usr/bin/env -S node --import=tsx
// Reproducible observatory findings: run the 500-member synthetic world headless for N days and
// print what the observatory shows (funnel, outcomes vs ground truth, unsafe proposals by cause,
// dispatch skips, fairness over time, the graph the Network learned, the review gate, and the
// judge scorer's invariant, canary-leak and minor-contact counts).
//   node --import tsx --env-file-if-exists=.env apps/observatory/src/report.ts --days 14 --seed 1 [--engine engine-v1|random|off]
//       [--network consent|stub] [--judge stand-in|hold-every-item]
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DAY } from "@thenetwork/core";
import { scoreboard } from "./scoring.ts";
import { GameSource } from "./sources/game.ts";

export interface ReportCliOptions {
  days: number;
  seed: number;
  engine: "engine-v1" | "random" | "off";
  personas: number;
  network: "consent" | "stub";
  judge: "stand-in" | "hold-every-item";
}

function parseChoice<T extends string>(name: string, value: string | undefined, allowed: readonly T[]): T {
  const selected = allowed.find(option => option === value);
  if (selected !== undefined) return selected;
  throw new Error(`invalid --${name}: ${JSON.stringify(value)} (expected ${allowed.join("|")})`);
}

function parseIntegerArg(name: string, raw: string | undefined, min: number, max: number): number {
  const trimmed = (raw ?? "").trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`--${name} must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`--${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

export function parseReportArgs(argv: readonly string[]): ReportCliOptions {
  const { values: a } = parseArgs({
    args: [...argv],
    options: {
      days: { type: "string", default: "14" },
      seed: { type: "string", default: "1" },
      engine: { type: "string", default: "engine-v1" },
      personas: { type: "string", default: "0" },
      network: { type: "string", default: "consent" },
      judge: { type: "string", default: "stand-in" },
    },
  });
  const engine = parseChoice("engine", a.engine, ["engine-v1", "random", "off"]);
  const network = parseChoice("network", a.network, ["consent", "stub"]);
  const judge = parseChoice("judge", a.judge, ["stand-in", "hold-every-item"]);
  const seedRaw = (a.seed ?? "").trim();
  const seed = Number(seedRaw);
  if (!seedRaw || !Number.isFinite(seed)) {
    throw new Error("--seed must be a finite number");
  }
  const daysRaw = (a.days ?? "").trim();
  const days = Number(daysRaw);
  if (!daysRaw || !Number.isFinite(days) || days <= 0 || days > 3650) {
    throw new Error("--days must be a positive finite number up to 3650");
  }
  const personas = parseIntegerArg("personas", a.personas, 0, 100_000);
  return { days, seed, engine, personas, network, judge };
}

export function countByKey<T>(xs: readonly T[], f: (x: T) => string | undefined): Record<string, number> {
  const out = Object.create(null) as Record<string, number>;
  for (const x of xs) {
    const k = f(x);
    if (k) out[k] = (out[k] ?? 0) + 1;
  }
  return { ...out };
}

async function runCli(): Promise<void> {
  let opts: ReportCliOptions;
  try {
    opts = parseReportArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
    return;
  }
  const { days, seed, engine, personas, network, judge } = opts;
  const g = new GameSource({
    seed, days, engine, personas, pushMs: 3_600_000, tickMs: 3_600_000,
    network, judge,
  });
  const t0 = performance.now();
  await g.init();
  await g.control({ type: "step", ms: days * DAY });
  const s = g.state();
  await g.dispose();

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
      skippedAtDispatch: { count: s.stats.oppsByState.SKIPPED ?? 0, share: r3((s.stats.oppsByState.SKIPPED ?? 0) / Math.max(1, opps.length)), reasons: countByKey(opps.filter(o => o.state === "SKIPPED"), o => o.reason) },
      precisionVsTruth: r3(s.stats.compatible / Math.max(1, s.stats.oracleJudged)),
      unsafe: { count: unsafe.length, share: r3(unsafe.length / Math.max(1, opps.length)), byFlag: countByKey(unsafe.flatMap(o => o.oracle!.flags), f => f), reachedInvite: unsafe.filter(o => o.state !== "PROPOSED" && o.state !== "SKIPPED").length },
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
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`, (err) => (err ? reject(err) : resolve()));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCli();
}
