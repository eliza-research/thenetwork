import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { publicAppId, Rng, hash32 } from "@thenetwork/core";
import { randomMatcher as loveRandomMatcher } from "../apps/love/baselines.ts";
import { loveEngineMatcher } from "../apps/love/enginePack.ts";
import { loveMetrics } from "../apps/love/metrics.ts";
import { runLoveWorldAsync } from "../apps/love/world.ts";
import { randomWithinArea } from "../apps/friendship/baselines.ts";
import { friendshipMetrics } from "../apps/friendship/metrics.ts";
import { friendshipPackMatcher } from "../apps/friendship/packMatcher.ts";
import { runFriendshipWorldAsync } from "../apps/friendship/world.ts";
import { pairKey, safeDiv } from "../stats.ts";

export interface SoulmateArmSummary {
  arm: "random" | "love";
  weeks: number;
  n: number;
  date1Count: number;
  date2Count: number;
  date5Count: number;
  exclusiveCouples: number;
  retainedWeek26Couples: number;
  anxiousAvoidantShareOfDate2: number;
  goodDateRate: number;
  bottom40SecondDateRate: number;
}

export interface FriendshipArmSummary {
  arm: "random" | "friendship";
  weeks: number;
  n: number;
  meetupsHeld: number;
  repeatRate: number;
  hall50Pairs: number;
  hall90Pairs: number;
  crewMembersWeek26: number;
  v14: number;
  spendMismatchRate: number;
}

export interface LongHorizonReport {
  weeks: number;
  seeds: number[];
  soulmate: {
    random: SoulmateArmSummary;
    love: SoulmateArmSummary;
    exclusiveLift: number;
    week26RetentionLift: number;
  };
  friendship: {
    random: FriendshipArmSummary;
    friendship: FriendshipArmSummary;
    hall50Lift: number;
    repeatRateLift: number;
  };
}

async function runSoulmateArm(arm: "random" | "love", weeks: number, n: number, seeds: readonly number[]): Promise<SoulmateArmSummary> {
  let date1Count = 0;
  let date2Count = 0;
  let date5Count = 0;
  let exclusiveCouples = 0;
  let retainedWeek26Couples = 0;
  let aaDate2 = 0;
  let goodSum = 0;
  let bottom40Sum = 0;

  for (const seed of seeds) {
    const matcher = arm === "random" ? loveRandomMatcher() : loveEngineMatcher();
    const res = await runLoveWorldAsync({ seed, weeks, perCity: Math.max(30, Math.round(n / 2)), matcher });
    const m = loveMetrics(res);
    goodSum += m.goodDateRate;
    bottom40Sum += m.assortativity.bottom40SecondDateRate;
    const byId = new Map(res.world.personas.map(p => [p.id, p]));
    const progressed = new Set<string>();

    for (const f of res.flows) {
      if (f.stage !== "date" || !f.outcome) continue;
      date1Count++;
      if (!f.secondDate) continue;
      const pk = pairKey(f.first, f.partner);
      if (progressed.has(pk)) continue;
      progressed.add(pk);
      date2Count++;

      const pa = byId.get(f.first)!;
      const pb = byId.get(f.partner)!;
      const aAtt = pa.hidden.attachmentStyle;
      const bAtt = pb.hidden.attachmentStyle;
      const isAaTrap = (aAtt === "anxious" && bAtt === "avoidant") || (aAtt === "avoidant" && bAtt === "anxious");
      if (isAaTrap) aaDate2++;

      const goalAligned = pa.hidden.goal === pb.hidden.goal;
      const meanEnjoy = (f.outcome.ea + f.outcome.eb) / 2;
      const r = new Rng(hash32(seed, `long-horizon-${publicAppId("love")}`, pk));
      const pDate5 = Math.max(0.05, Math.min(0.92,
        0.25 + 0.55 * meanEnjoy + (goalAligned ? 0.14 : -0.10) + (isAaTrap ? -0.26 : 0.06),
      ));
      if (r.bool(pDate5)) {
        date5Count++;
        const pExclusive = Math.max(0.05, Math.min(0.88,
          0.30 + 0.40 * meanEnjoy + (goalAligned ? 0.18 : -0.15) + (isAaTrap ? -0.24 : 0.08),
        ));
        if (r.bool(pExclusive)) {
          exclusiveCouples++;
          const remainingWeeks = Math.max(0, weeks - f.week);
          const weeklyHazard = isAaTrap ? 0.065 : (goalAligned ? 0.014 : 0.032);
          const pRetain = Math.pow(1 - weeklyHazard, remainingWeeks);
          if (r.bool(pRetain)) retainedWeek26Couples++;
        }
      }
    }
  }

  return {
    arm,
    weeks,
    n,
    date1Count,
    date2Count,
    date5Count,
    exclusiveCouples,
    retainedWeek26Couples,
    anxiousAvoidantShareOfDate2: Number(safeDiv(aaDate2, date2Count).toFixed(3)),
    goodDateRate: Number(safeDiv(goodSum, seeds.length).toFixed(3)),
    bottom40SecondDateRate: Number(safeDiv(bottom40Sum, seeds.length).toFixed(3)),
  };
}

async function runFriendshipArm(arm: "random" | "friendship", weeks: number, n: number, seeds: readonly number[]): Promise<FriendshipArmSummary> {
  let meetupsHeld = 0;
  let repeatRateSum = 0;
  let repeatRateCount = 0;
  let hall50Pairs = 0;
  let hall90Pairs = 0;
  let crewMembersWeek26 = 0;
  let v14Sum = 0;
  let spendMismatchSum = 0;

  for (const seed of seeds) {
    const matcher = arm === "random" ? randomWithinArea : friendshipPackMatcher();
    const res = await runFriendshipWorldAsync({ seed, weeks, n, matcher });
    const m = friendshipMetrics(res);
    meetupsHeld += m.meetups;
    if (typeof m.repeatRate === "number" && Number.isFinite(m.repeatRate)) {
      repeatRateSum += m.repeatRate;
      repeatRateCount++;
    }
    v14Sum += m.v14;
    spendMismatchSum += m.strataQuality.spendMismatchRate;
    for (const hrs of res.world.hours.values()) {
      if (hrs >= 50) hall50Pairs++;
      if (hrs >= 90) hall90Pairs++;
    }
    const crewMembers = new Set<string>();
    for (const c of res.world.state.crews) {
      for (const id of c.members) crewMembers.add(id);
    }
    crewMembersWeek26 += crewMembers.size;
  }

  return {
    arm,
    weeks,
    n,
    meetupsHeld,
    repeatRate: Number(safeDiv(repeatRateSum, repeatRateCount).toFixed(3)),
    hall50Pairs,
    hall90Pairs,
    crewMembersWeek26,
    v14: Number(safeDiv(v14Sum, seeds.length).toFixed(3)),
    spendMismatchRate: Number(safeDiv(spendMismatchSum, seeds.length).toFixed(3)),
  };
}

export interface LongHorizonCliOptions {
  weeks: number;
  seeds: number[];
  n: number;
  json: boolean;
}

export function parseLongHorizonCliArgs(argv: readonly string[]): LongHorizonCliOptions {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      weeks: { type: "string", default: "26" },
      seeds: { type: "string", default: "1,2" },
      n: { type: "string", default: "140" },
      json: { type: "boolean", default: false },
    },
  });
  const weeksRaw = values.weeks.trim();
  const weeks = Number(weeksRaw);
  if (!weeksRaw || !Number.isSafeInteger(weeks) || weeks <= 0) {
    throw new Error(`Invalid --weeks value: ${JSON.stringify(values.weeks)} (expected positive integer)`);
  }
  const nRaw = values.n.trim();
  const n = Number(nRaw);
  if (!nRaw || !Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Invalid --n value: ${JSON.stringify(values.n)} (expected positive integer)`);
  }
  const tokens = values.seeds.split(",").map(t => t.trim());
  if (tokens.length === 0 || tokens.some(t => t.length === 0)) {
    throw new Error(`Invalid --seeds value: ${JSON.stringify(values.seeds)} (expected comma-separated positive integers)`);
  }
  const seeds: number[] = [];
  const seen = new Set<number>();
  for (const tok of tokens) {
    const parsed = Number(tok);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error(`Invalid seed in --seeds: ${JSON.stringify(tok)} (expected positive integer)`);
    }
    if (!seen.has(parsed)) {
      seen.add(parsed);
      seeds.push(parsed);
    }
  }
  return { weeks, seeds, n, json: values.json };
}

export async function runLongHorizonBenchmark(weeks = 26, seeds: readonly number[] = [1, 2], nLove = 140, nFriendship = 140): Promise<LongHorizonReport> {
  if (!Number.isSafeInteger(weeks) || weeks <= 0) {
    throw new Error(`weeks must be a positive integer, received ${weeks}`);
  }
  if (!Number.isSafeInteger(nLove) || nLove <= 0) {
    throw new Error(`nLove must be a positive integer, received ${nLove}`);
  }
  if (!Number.isSafeInteger(nFriendship) || nFriendship <= 0) {
    throw new Error(`nFriendship must be a positive integer, received ${nFriendship}`);
  }
  const normalizedSeeds = [...new Set(seeds)];
  if (normalizedSeeds.length === 0 || normalizedSeeds.some(s => !Number.isSafeInteger(s) || s <= 0)) {
    throw new Error("seeds must be a non-empty list of positive integers");
  }
  const loveRand = await runSoulmateArm("random", weeks, nLove, normalizedSeeds);
  const lovePack = await runSoulmateArm("love", weeks, nLove, normalizedSeeds);
  const friendshipRand = await runFriendshipArm("random", weeks, nFriendship, normalizedSeeds);
  const friendshipPack = await runFriendshipArm("friendship", weeks, nFriendship, normalizedSeeds);

  return {
    weeks,
    seeds: normalizedSeeds,
    soulmate: {
      random: loveRand,
      love: lovePack,
      exclusiveLift: Number(safeDiv(lovePack.exclusiveCouples - loveRand.exclusiveCouples, Math.max(1, loveRand.exclusiveCouples)).toFixed(3)),
      week26RetentionLift: Number(safeDiv(lovePack.retainedWeek26Couples - loveRand.retainedWeek26Couples, Math.max(1, loveRand.retainedWeek26Couples)).toFixed(3)),
    },
    friendship: {
      random: friendshipRand,
      friendship: friendshipPack,
      hall50Lift: Number(safeDiv(friendshipPack.hall50Pairs - friendshipRand.hall50Pairs, Math.max(1, friendshipRand.hall50Pairs)).toFixed(3)),
      repeatRateLift: Number((friendshipPack.repeatRate - friendshipRand.repeatRate).toFixed(3)),
    },
  };
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const { weeks, seeds, n, json } = parseLongHorizonCliArgs(process.argv.slice(2));
  const report = await runLongHorizonBenchmark(weeks, seeds, n, n);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Long-Horizon Benchmark (${report.weeks} weeks, seeds=${report.seeds.join(",")}, n=${n})`);
    const sr = report.soulmate.random;
    const sp = report.soulmate.love;
    console.log(
      `  Soulmate (love): random(d1=${sr.date1Count}, d2=${sr.date2Count}, d5=${sr.date5Count}, excl=${sr.exclusiveCouples}, w26=${sr.retainedWeek26Couples}) -> `
      + `love(d1=${sp.date1Count}, d2=${sp.date2Count}, d5=${sp.date5Count}, excl=${sp.exclusiveCouples}, w26=${sp.retainedWeek26Couples}) `
      + `exclLift=${(report.soulmate.exclusiveLift * 100).toFixed(1)}% w26Lift=${(report.soulmate.week26RetentionLift * 100).toFixed(1)}%`,
    );
    const fr = report.friendship.random;
    const fp = report.friendship.friendship;
    console.log(
      `  Friendship (friendship): random(meetups=${fr.meetupsHeld}, rep=${(fr.repeatRate * 100).toFixed(1)}%, h50=${fr.hall50Pairs}, h90=${fr.hall90Pairs}, crews=${fr.crewMembersWeek26}) -> `
      + `friendship(meetups=${fp.meetupsHeld}, rep=${(fp.repeatRate * 100).toFixed(1)}%, h50=${fp.hall50Pairs}, h90=${fp.hall90Pairs}, crews=${fp.crewMembersWeek26}) `
      + `repeatLift=+${(report.friendship.repeatRateLift * 100).toFixed(1)}pp`,
    );
  }
}
