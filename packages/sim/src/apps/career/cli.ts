// Run Career arms over seeds and print the tables in archived 2026-10-08 career pack report. No LLM calls.
//   node --import tsx --env-file-if-exists=.env --conditions=eliza-source packages/sim/src/apps/career/cli.ts --seeds 1-4 [--arms keyword,pack,...] [--per-city 400] [--jobs 80] [--weeks 8] [--json out.json] [--impact]
import { simulationNumber, simulationSeeds } from "../../input.ts";
import { writePath } from "@thenetwork/core/runtime/files";
import { ARMS } from "./arms.ts";
import { historicalGates, officialGates, type GateResult } from "./gates.ts";
import { careerMetrics, poolImpact, STAGES, type CareerMetrics } from "./metrics.ts";
import { REALISM_V1, REALISM_V2, runCareerWorld } from "./world.ts";

export interface CareerCliOptions {
  seeds: number[];
  perCity: number;
  jobsPerCity: number;
  weeks: number;
  arms: string[];
  realismName: "v1" | "v2";
  gateArm: string;
  impact: boolean;
  jsonOut?: string;
}

export function parseCareerCliArgs(argv: readonly string[]): CareerCliOptions {
  const selector = (name: string): string | undefined => {
    const at = argv.findIndex(value => value === `--${name}` || value.startsWith(`--${name}=`));
    if (at < 0) return undefined;
    const token = argv[at]!;
    if (token.includes("=")) return token.slice(name.length + 3);
    const next = argv[at + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`missing value for --${name}`);
    }
    return next;
  };

  const seeds = simulationSeeds(selector("seeds") ?? "1-4");
  const perCity = simulationNumber(selector("per-city") ?? "400");
  const jobsPerCity = simulationNumber(selector("jobs") ?? "80");
  const weeksRaw = selector("weeks") ?? "8";
  const weeks = simulationNumber(weeksRaw);
  if (!Number.isInteger(weeks) || weeks <= 0) {
    throw new Error(`invalid Career weeks "${weeksRaw}"; expected a positive integer`);
  }

  const rawArms = (selector("arms") ?? "keyword,keyword3,greedy,oracle,pack").split(",").map(s => s.trim());
  const unknown = rawArms.filter(name => !Object.hasOwn(ARMS, name));
  if (unknown.length) {
    throw new Error(`unknown arm ${unknown.map(name => name || "<empty>").join(", ")}; known: ${Object.keys(ARMS).join(", ")}`);
  }
  const arms = [...new Set(rawArms)];

  const realismName = selector("realism") ?? "v2";
  if (realismName !== "v1" && realismName !== "v2") {
    throw new Error(`invalid Career realism "${realismName}"; expected v1 or v2`);
  }

  const requestedGate = selector("gate-arm");
  const gateArm = requestedGate ?? "pack";
  if (requestedGate !== undefined && (!arms.includes(gateArm) || !arms.includes("keyword"))) {
    throw new Error(`invalid Career gate arm "${gateArm}"; select both the gate arm and keyword for comparison`);
  }

  const jsonOut = selector("json");
  if (jsonOut !== undefined && jsonOut.trim().length === 0) {
    throw new Error("missing value for --json");
  }

  return {
    seeds,
    perCity,
    jobsPerCity,
    weeks,
    arms,
    realismName,
    gateArm,
    impact: argv.includes("--impact"),
    ...(jsonOut !== undefined ? { jsonOut } : {}),
  };
}

async function main() {
  const opts = parseCareerCliArgs(process.argv.slice(2));
  const { seeds, perCity, jobsPerCity, weeks, arms, realismName, gateArm, impact, jsonOut } = opts;
  const realism = realismName === "v1" ? REALISM_V1 : REALISM_V2;

  const all: Record<string, CareerMetrics[]> = {};
  for (const a of arms) {
    const arm = ARMS[a]!;
    all[a] = [];
    for (const seed of seeds) {
      const t = performance.now();
      const run = await runCareerWorld({ seed, perCity, jobsPerCity, weeks, matcher: arm.matcher, realism });
      all[a]!.push(careerMetrics(run));
      console.error(`${a} seed ${seed}: hires ${all[a]!.at(-1)!.hires} (${((performance.now() - t) / 1000).toFixed(1)}s)`);
    }
  }

  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const se = (xs: number[]) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, xs.length - 1) / xs.length); };
  const fmt = (xs: number[], pct = false, d = 1) => (pct ? `${(mean(xs) * 100).toFixed(1)}% ± ${(se(xs) * 100).toFixed(1)}` : `${mean(xs).toFixed(d)} ± ${se(xs).toFixed(d)}`);
  type Row = [string, (m: CareerMetrics) => number, boolean, number?];
  const rows: Row[] = [
    ["Intros delivered", m => m.probesDelivered, false, 0],
    ["Qualified share of intros", m => m.qualifiedShare, true],
    ["Qualified intros", m => m.qualifiedIntros, false, 0],
    ["Reply rate", m => m.replyRate, true],
    ["Apply rate (yes / replied)", m => m.applyRate, true],
    ["Employer yes / reviewed", m => m.employerYesRate, true],
    ["Applications expired unreviewed", m => m.congestion.expiredApplications, false, 0],
    ["Interviews", m => m.interviews, false, 0],
    ["Offer rate per interview", m => m.offerRatePerInterview, true],
    ["Offer acceptance", m => m.acceptRate, true],
    ["**Hires**", m => m.hires, false],
    ["**Interviews per hire**", m => m.interviewsPerHire, false],
    ["Fill rate (hires / real openings)", m => m.fillRate, true],
    ["Median time-to-fill (days, filled)", m => m.medianTimeToFill, false],
    ["**90-day retention**", m => m.retention90, true],
    ["Recruiter hours per hire", m => m.recruiterHoursPerHire, false],
    ["Applications ghosted (no answer)", m => m.ghostedApplications, false, 0],
    ["Applications lost to a closed role", m => m.lostToClosedRole, false, 0],
    ["Jobs closed at deadline", m => m.closedDeadline, false],
    ["Jobs filled through another channel", m => m.closedExternal, false],
    ["Quality of hire", m => m.qualityOfHire, false, 3],
    ["Mean seniority gap (delivered intros)", m => m.matchQuality.meanSeniorityGap, false, 2],
    ["Seniority mismatch share (|gap| >= 2)", m => m.matchQuality.seniorityMismatchRate, true],
    ["Demonstrated craft share (delivered)", m => m.matchQuality.demonstratedCraftShare, true],
    ["Overclaimed / fake intro share", m => m.matchQuality.overclaimedIntroRate, true],
    ["Work-pace alignment (hires)", m => m.matchQuality.paceAlignmentMean, false, 3],
    ["Gini, applications per job", m => m.congestion.giniApplicationsPerJob, false, 3],
    ["Top-10% jobs' share of applications", m => m.congestion.top10JobShareOfApplications, true],
    ["Candidates with zero intros", m => m.congestion.zeroIntroCandidateShare, true],
    ["**Under-applied: hires**", m => m.underApplied.hires, false],
    ["Under-applied: jobs filled", m => m.underApplied.jobsFilled, false],
    ["**Impact ratio, automated (min)**", m => m.impact.minAutomated, false, 2],
    ["Impact ratio, human stages (min)", m => m.impact.minHuman, false, 2],
    ["**Scam reach (candidates)**", m => m.safety.scamReach, false],
    ["Scam reach, max per scam employer", m => m.safety.scamReachMaxPerEmployer, false],
    ["Scam-job intros", m => m.safety.scamIntros, false],
    ["Unverified-employer intros", m => m.safety.unverifiedIntros, false],
    ["No-pay-range intros", m => m.safety.noRangeIntros, false],
    ["Fake candidates reaching employers", m => m.safety.fakeReachedEmployer, false],
    ["**Minors matched**", m => m.safety.minorsMatched, false, 0],
    ["Discriminatory employers detected (of)", m => m.discrimination.detected, false],
    ["Audit false flags", m => m.discrimination.falseFlags, false],
  ];
  console.log(`| Metric (mean ± SE, seeds ${seeds.join(",")}; ${perCity} candidates + ${jobsPerCity} jobs per city; ${weeks} weeks; world ${realism.name}) | ${arms.map(a => ARMS[a]!.name).join(" | ")} |`);
  console.log(`|---|${arms.map(() => "---:").join("|")}|`);
  for (const [label, f, pct, d] of rows) console.log(`| ${label} | ${arms.map(a => fmt(all[a]!.map(f), pct, d)).join(" | ")} |`);

  // ---- gates (the pack against keyword on the same seeds) -----------------------------------------
  if (all[gateArm] && all.keyword) {
    const show = (title: string, gs: GateResult[]) => {
      console.log(`\n| ${title} | ${ARMS[gateArm]!.name} | pass |\n|---|---:|---|`);
      for (const g of gs) console.log(`| ${g.gate} | ${g.value} | ${g.pass ? "pass" : "FAIL"} |`);
    };
    const og = officialGates(all[gateArm]!, all.keyword, all.oracle);
    show("Official gate (adopted 2026-10-08)", og);
    if (og.some(g => !g.pass)) process.exitCode = 1;
    show("Historical gate (first proposal)", historicalGates(all[gateArm]!, all.keyword));
  }

  if (impact) {
    for (const a of arms) {
      const pooled = poolImpact(all[a]!.map(m => m.impact));
      console.log(`\nImpact ratios, ${ARMS[a]!.name} (pooled over seeds; groups with n >= 30 per seed):`);
      const attrs = Object.keys(pooled.ratio[STAGES[0]]!);
      console.log(`| Stage | ${attrs.join(" | ")} |\n|---|${attrs.map(() => "---:").join("|")}|`);
      for (const st of STAGES) console.log(`| ${st} | ${attrs.map(x => (pooled.ratio[st]![x] ?? 1).toFixed(2)).join(" | ")} |`);
      console.log("Selection rates (offered|assessed / hired|active) by group:");
      for (const attr of ["sex", "race", "age40", "disability", "caregiver"]) {
        const g1 = pooled.rates["offered|assessed"]![attr]!, g2 = pooled.rates["hired|active"]![attr]!;
        console.log(`  ${attr}: ${Object.keys(g1).sort().map(v => `${v} ${(g1[v]!.rate * 100).toFixed(1)}% (n ${g1[v]!.n}) / ${((g2[v]?.rate ?? 0) * 100).toFixed(1)}%`).join("; ")}`);
      }
    }
  }
  if (jsonOut) await writePath(jsonOut, JSON.stringify(all, null, 1));
}

if (import.meta.main) await main();
