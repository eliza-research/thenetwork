import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_IDS, hash32, Rng, type AppId } from "../../packages/core/src/index.ts";
import { inSearchWindow, searchTouchesPerCheck, unseenValueBound } from "../../packages/core/src/generated/candidateSearch.ts";
import {
  laneLimits, laneOffered, laneOffset, lanePairValue, laneWeights, standingUncertaintyCeiling, type MatchLane,
} from "../../packages/core/src/generated/matchLane.ts";
import { coverageValue, directedUtility, noPairValue, pairValueScale } from "../../packages/core/src/generated/pairValue.ts";
import { resolveConfig, type EngineConfigInput } from "../../packages/engine/src/config.ts";
import { pairReason } from "../../packages/engine/src/filters.ts";
import { laneCategory, pairSideOf, partnerBlock, type MatchProfile, type SearchResult } from "../../packages/engine/src/match/mod.ts";
import { eligiblePair, segmentReaches, vectorsOf, weightedTerms } from "../../packages/engine/src/match/pair.ts";
import { emptySearchTally, PairMemo, searchCandidates, searchWindowMetrics, tallySearch } from "../../packages/engine/src/match/search.ts";
import type { AppPack } from "../../packages/engine/src/pack.ts";
import { networkPack } from "../../packages/engine/src/packs/network/index.ts";
import type { SearchTally } from "../../packages/engine/src/types.ts";
import { World } from "../../packages/engine/src/world.ts";
import { appWiring } from "../../packages/network/service/packs.ts";
import { PLANTED_LANES, PLANTED_WORLDS, plantedEngineInput, type PlantedWorld } from "../../packages/sim/src/planted.ts";
import { Block } from "./gate.ts";

export const LADDER_QUICK = [1_000, 2_000, 5_000, 10_000, 20_000] as const;
export const LADDER_FULL = [...LADDER_QUICK, 50_000, 100_000] as const;
const EVERY_LANE_UP_TO = 20_000;
const SAMPLE = 200;
const ORACLE_UP_TO = 20_000;
const CHECK_SLOPE = 0.3, TOUCH_SLOPE = 0.6;
const HARD_WORLDS: readonly PlantedWorld[] = ["zipf", "dense", "graded"];
const WORST_WORLDS: readonly PlantedWorld[] = ["one-segment", "one-tag", "ties"];
const HARD_PACKS = ["friends", "slop"] as const;

export const shippedConfig = (pack: AppPack, seed: number): EngineConfigInput => ({ ...appWiring(pack.id).engine, seed });
export const PRIMARY_LANE: Readonly<Record<string, MatchLane>> = { ntwrk: "Intro", slop: "Date", peon: "Hire", friends: "Friend" };
export const lanesOf = (pack: AppPack): MatchLane[] => PLANTED_LANES.filter(lane => laneOffered(pack.id, lane));
export const packOf = (app: AppId): AppPack => appWiring(app).pack ?? networkPack;
const flatEmbed = (): number[] => [1];

export interface Faults { count: number; first?: string }
export const noFaults = (): Faults => ({ count: 0 });
export const fault = (f: Faults, what: string): void => { f.count++; f.first ??= what; };
export const mergeFaults = (all: readonly Faults[]): Faults => ({ count: all.reduce((t, f) => t + f.count, 0), first: all.find(f => f.first)?.first });
export const show = (f: Faults): string => (f.count ? `${f.count} faults; first: ${f.first}` : "0 faults");

export function checkSearchCost(f: Faults, p: MatchProfile, result: SearchResult, at: string): void {
  const budget = laneLimits(p.lane).searchBudget;
  const touchLimit = searchTouchesPerCheck * budget;
  const { checks, touches, exact } = result;
  if (!Number.isSafeInteger(checks) || checks < 0 || checks > budget) fault(f, `${at} ${p.id}: ${checks} pair checks outside 0..${budget}`);
  if (!Number.isSafeInteger(touches) || touches < checks || touches > touchLimit) fault(f, `${at} ${p.id}: ${touches} touches outside ${checks}..${touchLimit}`);
  if (!exact && checks < budget && touches < touchLimit) fault(f, `${at} ${p.id}: search closed before either budget was exhausted`);
}

interface Oracle { searches: number; hits: number; wanted: number; regret: number }
const noOracle = (): Oracle => ({ searches: 0, hits: 0, wanted: 0, regret: 0 });
export interface Rung {
  readonly world: PlantedWorld; readonly app: AppId; readonly lane: MatchLane; readonly n: number;
  profiles: number; exact: number; checkClosed: number; touchClosed: number; checks: number; touches: number; segmentShare: number; ms: number;
  readonly core: SearchTally;
  readonly gaps: number[]; notFull: number;
  readonly budgeted: { window: number; ranges: number; shortest: number; partnerSegments: number };
  readonly sample: {
    profiles: number; window: number; feasible: number; touches: number; bounds: number; checks: number;
    capped: number; cappedChecks: number; cappedNeed: number;
    maskRefused: number;
    readonly refusals: Map<string, number>; readonly exact: Oracle; readonly budgeted: Oracle;
  };
  readonly faults: { cost: Faults; oracle: Faults; bound: Faults; segment: Faults; mask: Faults; replica: Faults };
}

type TagGroup = "affinity" | "complement" | "returned";
interface Range { readonly group: TagGroup; readonly positions: readonly number[] }

function windowRanges(block: readonly MatchProfile[], p: MatchProfile, window: readonly number[]): Range[] {
  const groups: [TagGroup, readonly number[], (o: MatchProfile) => readonly number[]][] = [
    ["affinity", p.interests, o => o.interests], ["complement", p.seeks, o => o.offers], ["returned", p.offers, o => o.seeks],
  ];
  return groups.flatMap(([group, mine, theirs]) => {
    const wanted = new Set(mine), holders = new Map<number, number[]>();
    for (const position of window) for (const tag of theirs(block[position]!)) {
      if (!wanted.has(tag)) continue;
      const list = holders.get(tag);
      if (list) list.push(position); else holders.set(tag, [position]);
    }
    return mine.flatMap(tag => { const positions = holders.get(tag); return positions ? [{ group, positions }] : []; });
  });
}

function sampleProfile(w: World, r: Rung, p: MatchProfile, result: SearchResult): void {
  const at = `${r.world} N ${r.n} ${r.lane}`, s = r.sample;
  s.profiles++;
  const block = partnerBlock(w.match.index, p);
  const limits = laneLimits(p.lane), { rules } = limits;
  const others = block?.profiles ?? [];
  const offset = laneOffset(p.lane, p.side);
  const all = others.map(o => w.match.value(p, o));
  const refusedBy = all.map((value, position) => (value >= 0 ? null : eligiblePair(w, p, others[position]!)));
  const window: number[] = [];
  others.forEach((o, position) => {
    if (segmentReaches(p, o) && inSearchWindow(o.standing, p.standing, offset, rules.parityBand, p.uncertainty, standingUncertaintyCeiling)) window.push(position);
  });
  const values = new Map<number, number>();
  for (const position of window) {
    const o = others[position]!;
    const value = all[position]!;
    values.set(position, value);
    if (value >= 0) { s.feasible++; continue; }
    if (o.memberId === p.memberId) continue;
    const reason = refusedBy[position] ?? "pair_value";
    s.refusals.set(reason, (s.refusals.get(reason) ?? 0) + 1);
  }
  s.window += window.length;
  const feasible = [...values.values()].filter(v => v >= 0).sort((x, y) => y - x);
  const threshold = feasible.length >= limits.searchLimit ? feasible[limits.searchLimit - 1]! : 0;

  const vectors = vectorsOf(w), costs = vectors.traits?.costs ?? [];
  const hasTraits = costs.length > 0, hasPackValue = vectors.packValue !== undefined;
  const fullPack = hasPackValue ? pairValueScale : undefined, weights = laneWeights(p.lane);
  const walk = windowRanges(others, p, window).sort((x, y) => x.positions.length - y.positions.length);
  const open: Record<TagGroup, number> = { affinity: 0, complement: 0, returned: 0 };
  for (const range of walk) open[range.group]++;
  let windowWalked = false, walked = 0, touches = 0;
  const untouchedBound = (): number => {
    if (windowWalked) return noPairValue;
    const complement = coverageValue(open.complement, p.seeks.length), returned = open.returned > 0 ? pairValueScale : 0;
    const mine = directedUtility(weightedTerms(weights, hasTraits, hasPackValue, {
      complement, affinity: coverageValue(open.affinity, p.interests.length), closeness: pairValueScale, pack: pairValueScale,
    }));
    const theirs = directedUtility(weightedTerms(weights, hasTraits, hasPackValue, {
      complement: returned, affinity: open.affinity > 0 ? pairValueScale : 0, closeness: pairValueScale, pack: pairValueScale,
    }));
    return unseenValueBound(mine, theirs, complement, returned, rules);
  };
  const bounds = new Map<number, number>();
  const visit = (positions: readonly number[]): void => {
    touches += positions.length;
    for (const position of positions) {
      const o = others[position]!;
      if (bounds.has(position) || o.memberId === p.memberId) continue;
      bounds.set(position, lanePairValue(p.lane, pairSideOf(p, o, costs, fullPack), p.side, pairSideOf(o, p, costs, fullPack), o.side));
    }
  };
  while (untouchedBound() >= threshold) {
    const range = walk[walked];
    if (range && range.positions.length < window.length) { visit(range.positions); open[range.group]--; walked++; }
    else { visit(window); windowWalked = true; }
  }
  let checks = 0;
  for (const bound of bounds.values()) if (bound >= threshold) checks++;
  s.touches += touches; s.bounds += bounds.size; s.checks += checks;
  if (!result.exact) { s.capped++; s.cappedChecks += result.checks; s.cappedNeed += checks; }
  if (result.exact && (checks !== result.checks || touches !== result.touches)) {
    fault(r.faults.replica, `${at} ${p.id}: uncapped count ${checks} checks / ${touches} touches, exact search ${result.checks} / ${result.touches}`);
  }

  const rest = untouchedBound(), kept = new Set(result.kept.map(c => c.profile.id));
  for (const [position, value] of values) {
    if (value > (bounds.get(position) ?? rest)) fault(r.faults.bound, `${at} ${p.id}: ${others[position]!.id} value ${value} above its bound ${bounds.get(position) ?? rest}`);
  }
  if (!result.exact) {
    for (const [position, o] of others.entries()) {
      const value = all[position]!;
      if (!kept.has(o.id) && value > result.unseenBound) fault(r.faults.bound, `${at} ${p.id}: missed ${o.id} (${value}) above the unseen bound ${result.unseenBound}`);
    }
  }

  for (const [position, o] of others.entries()) {
    const reason = refusedBy[position];
    const faults = reason === "segment_unreachable" ? r.faults.segment : reason === "mask_refused" ? r.faults.mask : undefined;
    if (!faults) continue;
    if (faults === r.faults.mask) s.maskRefused++;
    if (pairReason(w, p.memberId, o.memberId, laneCategory(p.lane), p.lane) === null) fault(faults, `${at} ${p.id}: ${reason} for ${o.id}, which the pack rules admit`);
  }

  if (r.n > ORACLE_UP_TO || !block) return;
  const limit = limits.searchLimit;
  const brute: { profile: MatchProfile; value: number }[] = [];
  for (let position = 0; position < others.length; position++) {
    const value = all[position]!;
    if (value < 0) continue;
    const profile = others[position]!;
    if (brute.length < limit || value > brute[brute.length - 1]!.value || (value === brute[brute.length - 1]!.value && profile.ordinal < brute[brute.length - 1]!.profile.ordinal)) {
      let at = brute.length;
      while (at > 0 && (value > brute[at - 1]!.value || (value === brute[at - 1]!.value && profile.ordinal < brute[at - 1]!.profile.ordinal))) at--;
      brute.splice(at, 0, { profile, value });
      if (brute.length > limit) brute.pop();
    }
  }
  const oracle = result.exact ? s.exact : s.budgeted;
  const keptValue = result.kept.reduce((t, c) => t + c.value, 0);
  oracle.searches++;
  oracle.wanted += brute.length;
  oracle.hits += brute.filter(c => kept.has(c.profile.id)).length;
  oracle.regret += brute.reduce((t, c) => t + c.value, 0) - keptValue;
  const same = result.kept.length === brute.length && result.kept.every((c, i) => c.profile.id === brute[i]!.profile.id && c.value === brute[i]!.value);
  if (result.exact && !same) fault(r.faults.oracle, `${at} ${p.id}: exact search differs from brute force`);
}

function measureRung(app: AppId, lane: MatchLane, n: number, world: PlantedWorld, seed = 1, sliceIndex = 0, sliceCount = 1): Rung {
  const pack = packOf(app);
  const { input } = plantedEngineInput({ seed: `matching-${seed}`, n, lanes: [lane], app, world });
  const w = new World(input, resolveConfig(shippedConfig(pack, seed)), flatEmbed, pack);
  const profiles = w.match.profiles;
  const start = sliceCount > 1 ? Math.floor((profiles.length * sliceIndex) / sliceCount) : 0;
  const end = sliceCount > 1 ? Math.floor((profiles.length * (sliceIndex + 1)) / sliceCount) : profiles.length;
  const order = new Rng(hash32("scale-sample", world, app, lane, n)).shuffle(profiles.map((_, i) => i));
  const sampleIndices = order.slice(0, SAMPLE);
  const sampleSet = new Set<number>();
  for (const i of sampleIndices) if (i >= start && i < end) sampleSet.add(i);
  const sliceSet = sliceCount > 1 ? new Set(profiles.slice(start, end)) : undefined;
  const memo = new PairMemo(sliceSet);
  const sampleResults = new Map<number, SearchResult>();
  const r: Rung = {
    world, app, lane, n, profiles: end - start, exact: 0, checkClosed: 0, touchClosed: 0, checks: 0, touches: 0, segmentShare: 0, ms: 0,
    core: { ...emptySearchTally, refusals: {} }, gaps: [], notFull: 0, budgeted: { window: 0, ranges: 0, shortest: 0, partnerSegments: 0 },
    sample: { profiles: 0, window: 0, feasible: 0, touches: 0, bounds: 0, checks: 0, capped: 0, cappedChecks: 0, cappedNeed: 0, maskRefused: 0, refusals: new Map(), exact: noOracle(), budgeted: noOracle() },
    faults: { cost: noFaults(), oracle: noFaults(), bound: noFaults(), segment: noFaults(), mask: noFaults(), replica: noFaults() },
  };
  const at = `${world} N ${n} ${lane}`;
  if (!profiles.length) fault(r.faults.cost, `${at}: no ${lane} profiles`);
  const { searchBudget, searchLimit } = laneLimits(lane);
  let tally = emptySearchTally;
  const t = performance.now();
  for (let i = start; i < end; i++) {
    const p = profiles[i]!;
    const result = searchCandidates(w, w.match.index, p, memo);
    tally = tallySearch(tally, result);
    if (sampleSet.has(i)) sampleResults.set(i, result);
    checkSearchCost(r.faults.cost, p, result, at);
    r.checks += result.checks; r.touches += result.touches;
    const block = partnerBlock(w.match.index, p);
    if (block) r.segmentShare += block.reachableSegments(p.segment?.partners).reduce((acc, span) => acc + span.end - span.start, 0) / block.profiles.length;
    if (result.exact) { r.exact++; continue; }
    if (result.checks >= searchBudget) r.checkClosed++; else r.touchClosed++;
    if (block) {
      const counts = searchWindowMetrics(block, p);
      r.budgeted.window += counts.window; r.budgeted.ranges += counts.ranges; r.budgeted.shortest += counts.shortest;
      r.budgeted.partnerSegments += p.segment?.partners.size ?? 0;
    }
    if (result.kept.length === searchLimit) r.gaps.push(result.unseenBound - result.kept[searchLimit - 1]!.value);
    else r.notFull++;
  }
  r.ms = Math.round(performance.now() - t);
  Object.assign(r.core, tally);
  if (r.core.checks !== r.checks || r.core.touches !== r.touches) {
    fault(r.faults.cost, `${at}: tally ${r.core.checks} checks / ${r.core.touches} touches differs from ${r.checks} / ${r.touches}`);
  }
  for (const i of sampleIndices) {
    const res = sampleResults.get(i);
    if (res) sampleProfile(w, r, profiles[i]!, res);
  }
  return r;
}

function mergeRungSlices(slices: readonly Rung[]): Rung {
  const first = slices[0]!;
  const refusals = new Map<string, number>();
  const coreRefusals: Record<string, number> = {};
  const gaps: number[] = [];
  for (const s of slices) {
    gaps.push(...s.gaps);
    for (const [k, v] of s.sample.refusals) refusals.set(k, (refusals.get(k) ?? 0) + v);
    for (const [k, v] of Object.entries(s.core.refusals ?? {})) coreRefusals[k] = (coreRefusals[k] ?? 0) + v;
  }
  const sum = (pick: (s: Rung) => number): number => slices.reduce((t, s) => t + pick(s), 0);
  const mergeOracle = (pick: (s: Rung) => Oracle): Oracle => ({
    searches: sum(s => pick(s).searches),
    hits: sum(s => pick(s).hits),
    wanted: sum(s => pick(s).wanted),
    regret: sum(s => pick(s).regret),
  });
  return {
    world: first.world, app: first.app, lane: first.lane, n: first.n,
    profiles: sum(s => s.profiles),
    exact: sum(s => s.exact),
    checkClosed: sum(s => s.checkClosed),
    touchClosed: sum(s => s.touchClosed),
    checks: sum(s => s.checks),
    touches: sum(s => s.touches),
    segmentShare: sum(s => s.segmentShare),
    ms: Math.max(...slices.map(s => s.ms)),
    core: {
      members: sum(s => s.core.members),
      checks: sum(s => s.core.checks),
      touches: sum(s => s.core.touches),
      exact: sum(s => s.core.exact),
      budgeted: sum(s => s.core.budgeted),
      empty: sum(s => s.core.empty),
      largestUnseenBound: Math.max(...slices.map(s => s.core.largestUnseenBound)),
      bounds: sum(s => s.core.bounds),
      checksAfterSettled: sum(s => s.core.checksAfterSettled),
      boundViolations: sum(s => s.core.boundViolations),
      packBoundViolations: sum(s => s.core.packBoundViolations),
      classCapViolations: sum(s => s.core.classCapViolations),
      touchClosed: sum(s => s.core.touchClosed),
      checkClosed: sum(s => s.core.checkClosed),
      memoHits: sum(s => s.core.memoHits),
      refusals: coreRefusals,
    },
    gaps,
    notFull: sum(s => s.notFull),
    budgeted: {
      window: sum(s => s.budgeted.window),
      ranges: sum(s => s.budgeted.ranges),
      shortest: sum(s => s.budgeted.shortest),
      partnerSegments: sum(s => s.budgeted.partnerSegments),
    },
    sample: {
      profiles: sum(s => s.sample.profiles),
      window: sum(s => s.sample.window),
      feasible: sum(s => s.sample.feasible),
      touches: sum(s => s.sample.touches),
      bounds: sum(s => s.sample.bounds),
      checks: sum(s => s.sample.checks),
      capped: sum(s => s.sample.capped),
      cappedChecks: sum(s => s.sample.cappedChecks),
      cappedNeed: sum(s => s.sample.cappedNeed),
      maskRefused: sum(s => s.sample.maskRefused),
      refusals,
      exact: mergeOracle(s => s.sample.exact),
      budgeted: mergeOracle(s => s.sample.budgeted),
    },
    faults: {
      cost: mergeFaults(slices.map(s => s.faults.cost)),
      oracle: mergeFaults(slices.map(s => s.faults.oracle)),
      bound: mergeFaults(slices.map(s => s.faults.bound)),
      segment: mergeFaults(slices.map(s => s.faults.segment)),
      mask: mergeFaults(slices.map(s => s.faults.mask)),
      replica: mergeFaults(slices.map(s => s.faults.replica)),
    },
  };
}

export function runLadder(app: AppId, world: PlantedWorld, sizes: readonly number[], lanes = lanesOf(packOf(app))): Rung[] {
  const rungs: Rung[] = [];
  for (const n of sizes) for (const lane of lanes) {
    if (n > EVERY_LANE_UP_TO && lane !== PRIMARY_LANE[app] && lanes.length > 1) continue;
    console.log(`  ${app}: ${world} ${lane} ladder N ${n}`);
    rungs.push(measureRung(app, lane, n, world));
  }
  return rungs;
}

interface RungSpec { readonly app: AppId; readonly world: PlantedWorld; readonly lane: MatchLane; readonly n: number }

function serializeRung(r: Rung): Record<string, unknown> {
  return { ...r, sample: { ...r.sample, refusals: [...r.sample.refusals.entries()] } };
}

function deserializeRung(raw: Record<string, unknown>): Rung {
  const sample = raw.sample as Record<string, unknown>;
  return {
    ...(raw as unknown as Rung),
    sample: {
      ...(sample as unknown as Rung["sample"]),
      refusals: new Map(sample.refusals as [string, number][]),
    },
  };
}

function runRungWorker(scriptPath: string, spec: RungSpec, outFile: string, sliceIndex = 0, sliceCount = 1): Promise<Rung> {
  return new Promise((resolve, reject) => {
    const args = [
      ...process.execArgv,
      scriptPath,
      "--rung-json", outFile,
      "--app", spec.app,
      "--world", spec.world,
      "--lane", spec.lane,
      "--n", String(spec.n),
      ...(sliceCount > 1 ? ["--slice-index", String(sliceIndex), "--slice-count", String(sliceCount)] : []),
    ];
    const child = spawn(process.execPath, args, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    const errChunks: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code !== 0 || !existsSync(outFile)) {
        const stderr = Buffer.concat(errChunks).toString("utf8").trim();
        reject(new Error(`scale rung worker failed (${spec.app}/${spec.world}/${spec.lane}/N=${spec.n}${sliceCount > 1 ? ` slice ${sliceIndex + 1}/${sliceCount}` : ""}, exit=${code}, signal=${signal}): ${stderr}`));
        return;
      }
      try {
        resolve(deserializeRung(JSON.parse(readFileSync(outFile, "utf8")) as Record<string, unknown>));
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function runRungsParallel(specs: readonly RungSpec[], concurrency: number): Promise<Rung[]> {
  if (concurrency <= 1 || (specs.length <= 1 && !specs.some(s => s.n >= 50_000))) {
    return specs.map(spec => {
      console.log(`  ${spec.app}: ${spec.world} ${spec.lane} ladder N ${spec.n}`);
      return measureRung(spec.app, spec.lane, spec.n, spec.world);
    });
  }
  const scriptPath = fileURLToPath(import.meta.url);
  const tmpDir = mkdtempSync(join(tmpdir(), "thenetwork-scale-"));
  const results = new Array<Rung>(specs.length);
  const largeSpecs = specs.map((spec, idx) => ({ spec, idx })).filter(x => x.spec.n >= 50_000).sort((a, b) => b.spec.n - a.spec.n || a.idx - b.idx);
  const smallSpecs = specs.map((spec, idx) => ({ spec, idx })).filter(x => x.spec.n < 50_000).sort((a, b) => b.spec.n - a.spec.n || a.idx - b.idx);
  try {
    const largeSlices = Math.min(4, concurrency);
    for (const item of largeSpecs) {
      console.log(`  ${item.spec.app}: ${item.spec.world} ${item.spec.lane} ladder N ${item.spec.n}${largeSlices > 1 ? ` (${largeSlices} slices)` : ""}`);
      if (largeSlices <= 1) {
        const outFile = join(tmpDir, `rung-${item.idx}-0.json`);
        results[item.idx] = await runRungWorker(scriptPath, item.spec, outFile, 0, 1);
      } else {
        const slices = await Promise.all(
          Array.from({ length: largeSlices }, (_, s) =>
            runRungWorker(scriptPath, item.spec, join(tmpDir, `rung-${item.idx}-${s}.json`), s, largeSlices)),
        );
        results[item.idx] = mergeRungSlices(slices);
      }
    }
    if (smallSpecs.length > 0) {
      let cursor = 0;
      const workers = Math.min(concurrency, smallSpecs.length);
      await Promise.all(Array.from({ length: workers }, async () => {
        while (cursor < smallSpecs.length) {
          const item = smallSpecs[cursor++]!;
          console.log(`  ${item.spec.app}: ${item.spec.world} ${item.spec.lane} ladder N ${item.spec.n}`);
          const outFile = join(tmpDir, `rung-${item.idx}.json`);
          results[item.idx] = await runRungWorker(scriptPath, item.spec, outFile);
        }
      }));
    }
    return results;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runLadderAsync(app: AppId, world: PlantedWorld, sizes: readonly number[], lanes = lanesOf(packOf(app)), concurrency = 1): Promise<Rung[]> {
  const specs: RungSpec[] = [];
  for (const n of sizes) for (const lane of lanes) {
    if (n > EVERY_LANE_UP_TO && lane !== PRIMARY_LANE[app] && lanes.length > 1) continue;
    specs.push({ app, world, lane, n });
  }
  return runRungsParallel(specs, concurrency);
}

interface Slope { slope: number; residual: number }
function logSlope(points: readonly (readonly [number, number])[]): Slope {
  const xs = points.map(([x]) => Math.log(x)), ys = points.map(([, y]) => Math.log1p(y));
  const n = xs.length;
  if (n < 2) return { slope: NaN, residual: NaN };
  const mx = xs.reduce((t, x) => t + x, 0) / n, my = ys.reduce((t, y) => t + y, 0) / n;
  let sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sxy += (xs[i]! - mx) * (ys[i]! - my); sxx += (xs[i]! - mx) ** 2; }
  const slope = sxx > 0 ? sxy / sxx : NaN;
  const residual = Math.sqrt(xs.reduce((t, x, i) => t + (ys[i]! - (my + slope * (x - mx))) ** 2, 0) / n);
  return { slope, residual };
}

type Work = "touches" | "bounds" | "checks";
const perSample = (r: Rung, work: Work): number => (r.sample.profiles ? r.sample[work] / r.sample.profiles : NaN);
const laneSlopes = (rungs: readonly Rung[]): Record<Work, Slope> => {
  const points = (work: Work) => rungs.filter(r => r.sample.profiles).map((r): [number, number] => [r.n, perSample(r, work)]);
  return { touches: logSlope(points("touches")), bounds: logSlope(points("bounds")), checks: logSlope(points("checks")) };
};

export const fixed = (x: number | undefined, digits = 1): string => (x !== undefined && Number.isFinite(x) ? x.toFixed(digits) : "-");
export const pct = (x: number, n: number): string => (n ? `${((100 * x) / n).toFixed(1)}%` : "-");
const per = (x: number | undefined, n: number): string => (x === undefined ? "-" : fixed(x / Math.max(1, n)));
const quantile = (xs: readonly number[], q: number): number => {
  if (!xs.length) return NaN;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
};
const reasons = (m: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined): string => {
  if (!m) return "-";
  const entries = (m instanceof Map ? [...m] : Object.entries(m)).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
  return entries.length ? entries.slice(0, 3).map(([k, v]) => `${k} ${v}`).join(", ") : "none";
};
const recall = (o: Oracle): string => (o.searches ? `${((100 * o.hits) / Math.max(1, o.wanted)).toFixed(1)}%` : "-");
const regret = (o: Oracle): string => (o.searches ? fixed(o.regret / o.searches) : "-");

function markdown(header: readonly string[], rows: readonly (readonly string[])[]): void {
  console.log(`| ${header.join(" | ")} |`);
  console.log(`|${header.map(() => "---").join("|")}|`);
  for (const row of rows) console.log(`| ${row.join(" | ")} |`);
}

export function printLadder(rungs: readonly Rung[]): void {
  if (!rungs.length) return;
  console.log(`\n  ${rungs[0]!.app}, world ${rungs[0]!.world}: per profile unless named; sample = ${SAMPLE} profiles; uncapped = work to exactness with no budget`);
  markdown(
    ["lane", "N", "profiles", "exact", "budgeted by checks / by walk", "checks", "touches", "bounds", "after settled", "bound viol.", "memo hits",
      "core refusals", "gap p50 / p90 / max", "window", "feasible", "window refusals", "uncapped touches / bounds / checks",
      "recall exact / budgeted", "regret exact / budgeted", "budgeted checks / uncapped need", "budgeted: window / tag-range entries / shortest / partner segments", "segment window share", "search ms"],
    rungs.map(r => {
      const s = r.sample, budgeted = r.profiles - r.exact;
      return [
        r.lane, String(r.n), String(r.profiles), pct(r.exact, r.profiles), `${pct(r.checkClosed, r.profiles)} / ${pct(r.touchClosed, r.profiles)}`,
        per(r.checks, r.profiles), per(r.touches, r.profiles), per(r.core.bounds, r.profiles), String(r.core.checksAfterSettled),
        String(r.core.boundViolations), per(r.core.memoHits, r.profiles), reasons(r.core.refusals),
        budgeted ? `${fixed(quantile(r.gaps, 0.5), 0)} / ${fixed(quantile(r.gaps, 0.9), 0)} / ${fixed(quantile(r.gaps, 1), 0)}${r.notFull ? ` (${r.notFull} not full)` : ""}` : "-",
        per(s.window, s.profiles), pct(s.feasible, s.window), reasons(s.refusals),
        `${fixed(perSample(r, "touches"))} / ${fixed(perSample(r, "bounds"))} / ${fixed(perSample(r, "checks"))}`,
        `${recall(s.exact)} / ${recall(s.budgeted)}`, `${regret(s.exact)} / ${regret(s.budgeted)}`,
        s.capped ? `${per(s.cappedChecks, s.capped)} / ${per(s.cappedNeed, s.capped)}` : "-",
        budgeted ? [r.budgeted.window, r.budgeted.ranges, r.budgeted.shortest, r.budgeted.partnerSegments].map(x => per(x, budgeted)).join(" / ") : "-",
        pct(r.segmentShare, r.profiles), String(r.ms),
      ];
    }));
  const lanes = [...new Set(rungs.map(r => r.lane))];
  console.log("");
  markdown(["lane", "sizes", "slope touches (resid.)", "slope bounds (resid.)", "slope checks (resid.)", `checks < ${CHECK_SLOPE} and touches < ${TOUCH_SLOPE}`],
    lanes.map(lane => {
      const own = rungs.filter(r => r.lane === lane), sl = laneSlopes(own);
      const cell = (x: Slope) => `${fixed(x.slope, 2)} (${fixed(x.residual, 2)})`;
      return [lane, own.map(r => r.n).join(", "), cell(sl.touches), cell(sl.bounds), cell(sl.checks), own.length < 2 ? "-" : slopePass(sl) ? "pass" : "fail"];
    }));
}

const slopePass = (sl: Record<Work, Slope>): boolean => sl.checks.slope < CHECK_SLOPE && sl.touches.slope < TOUCH_SLOPE;
const merged = (rungs: readonly Rung[], pick: (r: Rung) => Faults): Faults => mergeFaults(rungs.map(pick));

export function ladderGates(b: Block, id: string, rungs: readonly Rung[]): void {
  if (!rungs.length) return;
  const sizes = [...new Set(rungs.map(r => r.n))].join("/");
  const oracle = merged(rungs, r => r.faults.oracle);
  const sampled = rungs.filter(r => r.n <= ORACLE_UP_TO).reduce((t, r) => t + r.sample.exact.searches, 0);
  b.gate(`${id}: exact searches equal brute force (${SAMPLE} sampled profiles per lane, N ${sizes} up to ${ORACLE_UP_TO})`, oracle.count === 0,
    `${sampled} exact searches compared; ${show(oracle)}`);
  const bound = merged(rungs, r => r.faults.bound);
  const coreCount = (k: "boundViolations" | "packBoundViolations" | "classCapViolations"): string => {
    const total = rungs.reduce((t, r) => t + r.core[k], 0);
    if (total) fault(bound, `core ${k} ${total}`);
    return String(total);
  };
  const counts = `core boundViolations ${coreCount("boundViolations")}, packBoundViolations ${coreCount("packBoundViolations")}, classCapViolations ${coreCount("classCapViolations")}`;
  b.gate(`${id}: no pair value above its bound, and no budgeted search omits a partner above its reported bound (sampled profiles; core counts)`,
    bound.count === 0, `${counts}; ${show(bound)}`);
  const segment = merged(rungs, r => r.faults.segment);
  b.gate(`${id}: segments never refuse a pair the pack rules admit (sampled profiles)`, segment.count === 0, show(segment));
  const mask = merged(rungs, r => r.faults.mask);
  b.gate(`${id}: acceptance masks never refuse a pair the pack rules admit (sampled profiles)`, mask.count === 0,
    `${rungs.reduce((t, r) => t + r.sample.maskRefused, 0)} mask refusals checked; ${show(mask)}`);
  const settled = rungs.reduce((t, r) => t + r.core.checksAfterSettled, 0);
  b.gate(`${id}: no pair check after no touched candidate can still enter the kept list (core checksAfterSettled)`, settled === 0, `${settled} checks`);
  const replica = merged(rungs, r => r.faults.replica);
  b.track(`${id}: the uncapped count equals the search's checks and touches on every sampled exact search`, replica.count === 0, show(replica));
  for (const lane of [...new Set(rungs.map(r => r.lane))]) {
    const own = rungs.filter(r => r.lane === lane);
    if (own.length < 2) continue;
    const sl = laneSlopes(own);
    b.track(`${id} ${lane}: uncapped work per profile grows slower than N^${CHECK_SLOPE} checks and N^${TOUCH_SLOPE} touches (N ${own.map(r => r.n).join("/")})`,
      slopePass(sl), `slopes: checks ${fixed(sl.checks.slope, 2)} ± ${fixed(sl.checks.residual, 2)}, touches ${fixed(sl.touches.slope, 2)} ± ${fixed(sl.touches.residual, 2)}, bounds ${fixed(sl.bounds.slope, 2)} ± ${fixed(sl.bounds.residual, 2)}`);
  }
}

export function hardWorlds(b: Block, apps: readonly AppId[]): void {
  const ladder = LADDER_QUICK.filter(n => n <= 5_000);
  for (const app of HARD_PACKS.filter(x => apps.includes(x))) {
    for (const world of [...HARD_WORLDS, ...WORST_WORLDS]) {
      const rungs = runLadder(app, world, HARD_WORLDS.includes(world) ? ladder : [1_000, 2_000]);
      printLadder(rungs);
      ladderGates(b, `matching ${app} ${world}`, rungs);
      const cost = merged(rungs, r => r.faults.cost);
      b.track(`matching ${app} ${world}: each search stays within searchBudget checks and ${searchTouchesPerCheck} × searchBudget touches`, cost.count === 0, show(cost));
    }
  }
}

export async function hardWorldsAsync(b: Block, apps: readonly AppId[], concurrency: number): Promise<void> {
  if (concurrency <= 1) {
    hardWorlds(b, apps);
    return;
  }
  const ladder = LADDER_QUICK.filter(n => n <= 5_000);
  const selectedApps = HARD_PACKS.filter(x => apps.includes(x));
  const worlds: readonly PlantedWorld[] = [...HARD_WORLDS, ...WORST_WORLDS];
  const groups: { app: AppId; world: PlantedWorld; start: number; end: number }[] = [];
  const specs: RungSpec[] = [];
  for (const app of selectedApps) {
    const lanes = lanesOf(packOf(app));
    for (const world of worlds) {
      const sizes = HARD_WORLDS.includes(world) ? ladder : [1_000, 2_000];
      const start = specs.length;
      for (const n of sizes) for (const lane of lanes) {
        if (n > EVERY_LANE_UP_TO && lane !== PRIMARY_LANE[app] && lanes.length > 1) continue;
        specs.push({ app, world, lane, n });
      }
      groups.push({ app, world, start, end: specs.length });
    }
  }
  const allRungs = await runRungsParallel(specs, concurrency);
  for (const group of groups) {
    const rungs = allRungs.slice(group.start, group.end);
    printLadder(rungs);
    ladderGates(b, `matching ${group.app} ${group.world}`, rungs);
    const cost = merged(rungs, r => r.faults.cost);
    b.track(`matching ${group.app} ${group.world}: each search stays within searchBudget checks and ${searchTouchesPerCheck} × searchBudget touches`, cost.count === 0, show(cost));
  }
}

export type ScaleArgs =
  | { kind: "ladder"; packs: AppId[]; worlds: PlantedWorld[]; sizes: number[]; lanes: MatchLane[] }
  | { kind: "rung"; rungJson: string; app: AppId; world: PlantedWorld; lane: MatchLane; n: number; sliceIndex: number; sliceCount: number };

export function parseScaleArgs(argv: readonly string[]): ScaleArgs {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq > 2 ? arg.slice(2, eq) : arg.startsWith("--") ? arg.slice(2) : "";
    if (!/^[a-z-]+$/.test(name)) throw new Error(`scale: unknown argument ${arg}`);
    if (values.has(name)) throw new Error(`scale: duplicate option --${name}`);
    const value = eq > 2 ? arg.slice(eq + 1) : args[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`scale: --${name} requires a value`);
    if (eq <= 2) i++;
    values.set(name, value);
  }
  const rung = values.has("rung-json");
  const allowed = rung
    ? ["rung-json", "app", "world", "lane", "n", "slice-index", "slice-count"]
    : ["packs", "worlds", "sizes", "lanes"];
  for (const name of values.keys()) {
    if (!allowed.includes(name)) throw new Error(`scale: unknown argument --${name}`);
  }
  const list = (name: string): string[] => {
    const raw = values.get(name);
    if (raw === undefined) return [];
    const entries = raw.split(",");
    if (entries.some((entry) => !entry)) throw new Error(`scale: --${name} has an empty entry`);
    if (new Set(entries).size !== entries.length) throw new Error(`scale: --${name} has a duplicate entry`);
    return entries;
  };
  const integer = (name: string, raw: string, min: number): number => {
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value) || value < min) {
      throw new Error(`scale: --${name} must be an integer of at least ${min}`);
    }
    return value;
  };
  if (rung) {
    for (const name of ["app", "world", "lane", "n"]) {
      if (!values.has(name)) throw new Error(`scale: --${name} is required with --rung-json`);
    }
    const app = values.get("app")!;
    const world = values.get("world")!;
    const lane = values.get("lane")!;
    if (!(APP_IDS as readonly string[]).includes(app)) throw new Error(`scale: unknown --app ${app}`);
    if (!(PLANTED_WORLDS as readonly string[]).includes(world)) throw new Error(`scale: unknown --world ${world}`);
    if (!(PLANTED_LANES as readonly string[]).includes(lane)) throw new Error(`scale: unknown --lane ${lane}`);
    const sliceIndex = integer("slice-index", values.get("slice-index") ?? "0", 0);
    const sliceCount = integer("slice-count", values.get("slice-count") ?? "1", 1);
    if (sliceIndex >= sliceCount) throw new Error("scale: --slice-index must be smaller than --slice-count");
    return {
      kind: "rung", rungJson: values.get("rung-json")!, app: app as AppId,
      world: world as PlantedWorld, lane: lane as MatchLane,
      n: integer("n", values.get("n")!, 2), sliceIndex, sliceCount,
    };
  }
  const packs = list("packs");
  const worlds = list("worlds");
  const lanes = list("lanes");
  for (const pack of packs) {
    if (!(APP_IDS as readonly string[]).includes(pack)) throw new Error(`scale: unknown --packs entry ${pack}`);
  }
  for (const world of worlds) {
    if (!(PLANTED_WORLDS as readonly string[]).includes(world)) throw new Error(`scale: unknown --worlds entry ${world}`);
  }
  for (const lane of lanes) {
    if (!(PLANTED_LANES as readonly string[]).includes(lane)) throw new Error(`scale: unknown --lanes entry ${lane}`);
  }
  return {
    kind: "ladder", packs: packs as AppId[], worlds: worlds as PlantedWorld[],
    sizes: list("sizes").map((size) => integer("sizes", size, 2)), lanes: lanes as MatchLane[],
  };
}

if (import.meta.main) {
  let parsed: ScaleArgs;
  try {
    parsed = parseScaleArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(`usage: scale.ts --packs ntwrk,slop,peon,friends --worlds ${PLANTED_WORLDS.join(",")} --sizes 1000,2000 [--lanes Friend]`);
    process.exit(2);
  }
  if (parsed.kind === "rung") {
    const rung = measureRung(parsed.app, parsed.lane, parsed.n, parsed.world, 1, parsed.sliceIndex, parsed.sliceCount);
    writeFileSync(parsed.rungJson, JSON.stringify(serializeRung(rung)));
    process.exit(0);
  }
  const { packs, worlds, sizes, lanes } = parsed;
  const apps = APP_IDS.filter(app => packs.includes(app));
  const b = new Block("scale");
  for (const app of apps.length ? apps : APP_IDS) {
    const offered = lanesOf(packOf(app)).filter(lane => !lanes.length || lanes.includes(lane));
    for (const world of worlds.length ? worlds : ["planted" as const]) {
      const rungs = runLadder(app, world, sizes.length ? sizes : LADDER_QUICK, offered);
      printLadder(rungs);
      ladderGates(b, `scale ${app} ${world}`, rungs);
    }
  }
  const failed = b.gates.filter(g => g.blocking && !g.pass).length;
  console.log(`\n${failed ? "FAIL" : "PASS"}: ${b.gates.filter(g => g.blocking).length - failed}/${b.gates.filter(g => g.blocking).length} blocking gates`);
  process.exit(failed ? 1 : 0);
}
