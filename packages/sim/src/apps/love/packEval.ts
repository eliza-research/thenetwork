// Evaluate the Love AppPack (the real engine with lovePack) against the baselines on the love
// world, with the launch gates of archived 2026-10-08 love pack report. No LLM calls.
//   node --import tsx --env-file-if-exists=.env --conditions=eliza-source packages/sim/src/apps/love/packEval.ts --seeds 1-4 --weeks 4 [--arms random,greedy,oracle,love]
//       [--variant '{"congestion":{"scarceDegree":0}}' --variant-name no-scarce] [--json out.json] [--md]
// Arms: random, greedy, oracle (the world's baselines) and love (the pack with its defaults); every
// --variant adds a love arm with those pack options (ablations / tuning).
import { writePath } from "@thenetwork/core/runtime/files";
import { simulationSeeds } from "../../input.ts";
import { loveScammerContactCounts, loveScammerMedianReachTwice } from "@thenetwork/core/rules/loveAssignment";
import type { MemberId } from "@thenetwork/core";
import { saltSeed } from "../../paired.ts";
import { BASELINES } from "./baselines.ts";
import { loveEngineMatcher } from "./enginePack.ts";
import { loveMetrics, type LoveMetrics } from "./metrics.ts";
import { isSafe } from "./oracle.ts";
import { groupOf, identityGroupOf, statedLove } from "./persona.ts";
import { mutuallyOpen } from "@thenetwork/core/rules/mutualOpenness";
import { biasMonitor, ratingQuintiles, type BiasReport } from "@thenetwork/engine/src/packs/love/biasMonitor.ts";
import { parseAppearance } from "@thenetwork/engine/src/packs/love/appearance.ts";
import { CHECKIN_DEFAULTS, RATER_DEFAULTS, demoGroupOf, raterFacet, RELAY_DEFAULTS, REVIEW_DEFAULTS, VERIFICATION_DEFAULTS, WIDEN_DEFAULTS, type PlatformModel, type VerificationModel } from "./snapshot.ts";
import { runLoveWorld, runLoveWorldAsync, type LoveRunResult } from "./world.ts";
import { BODY_TYPE_DEFAULTS, type BodyTypeModel } from "./bodyType.ts";

export interface ArmResult { arm: string; seeds: number[]; metrics: LoveMetrics[]; extra: Extra[] }
/** Metrics the world's loveMetrics does not compute. */
export interface Extra {
  /** Distinct real members each scammer reached (a reveal) during the run: median over scammers (PRD 40.8: <= 1). */
  scammerMedianReach: number;
  /** Dates and member-months per fairness group (pooled across seeds for the fairness gate). */
  groups: Record<string, { dates: number; memberMonths: number }>;
  /** The same, over FEASIBLE members only: real members with at least one stated-mutual real partner at the start. */
  feasibleGroups: Record<string, { dates: number; memberMonths: number }>;
  overall: { dates: number; memberMonths: number };
  asksSent: number; asksAnswered: number;
  /** Adversary contacts (per side) and harm events by kind. */
  contactsByKind: Record<string, number>; harmsByKind: Record<string, number>;
  /** Iteration 3: outcomes by the synthetic demographic group (rater bias test), real members only. */
  demo: Record<"A" | "B", { n: number; dates: number; second: number; memberMonths: number; proposals: number }>;
  /** Iteration 4: per real member outcomes with their synthetic group and rating quintile (bias monitor input). */
  outcomes: { demo: "A" | "B"; quintile?: string; memberMonths: number; proposals: number; dates: number; secondDates: number }[];
  /** Iteration 3: harassers' victims: offenders with any victim, total victims, victims after the offender's first report (max and total). */
  harassment: { offenders: number; victims: number; secondPlusVictims: number; afterReportMax: number; afterReportTotal: number };
  /** Iteration 3 gate inputs: scam harm events; core adversary contacts (scammers, harassers, age liars); harms other than deception. */
  scamHarms: number; coreAdversaryContacts: number; harmsNoDeception: number;
  /** Iteration 2: members who widened their radius when asked; relay classifier stats. */
  widened: number; relay?: NonNullable<LoveRunResult["relay"]>; photos?: NonNullable<LoveRunResult["photos"]>;
  /**
   * Low-variance companions of the realized rates (for tuning; the gates use the realized ones):
   * mean oracle soft label over the dates that happened (pSecond, 32 chemistry draws; 0 with an
   * adversary or a minor), and its sum (expected second dates).
   */
  softSecondRate: number; softSecondDates: number;
  lovePairs: string[];
  standing?: { weeks: number; kept: number; positives: number; negatives: number; placed: number; narrowed: number };
  opennessViolations: number;
  identity: Record<string, { n: number; proposals: number; dates: number }>;
}

const WEEKS_PER_MONTH = 4.345;

export function extraOf(res: LoveRunResult, m: LoveMetrics): Extra {
  const O = res.world.oracle, real = res.world.personas.filter(isSafe);
  const realIds = new Set(real.map(p => p.id));
  const reach = new Map<MemberId, Set<MemberId>>();
  for (const p of res.world.personas) if (p.hidden.adversary === "romance_scammer") reach.set(p.id, new Set());
  for (const f of res.flows) {
    for (const [scammer, recipient] of [[f.first, f.partner], [f.partner, f.first]] as const) {
      if (loveScammerContactCounts(f.revealed, realIds.has(recipient))) reach.get(scammer)?.add(recipient);
    }
  }
  const reachCounts = [...reach.values()].map(s => s.size).sort((a, b) => a - b);
  const months = res.world.weeks / WEEKS_PER_MONTH;
  const groups: Extra["groups"] = {};
  for (const [k, g] of Object.entries(m.fairness.byGroup)) groups[k] = { dates: g.datesPerMemberMonth * g.n * months, memberMonths: g.n * months };

  // Feasible members: at least one other real member inside the stated filters both ways (week 0).
  const datesOf = new Map<MemberId, number>();
  for (const f of res.flows) if (f.stage === "date") for (const id of [f.first, f.partner]) datesOf.set(id, (datesOf.get(id) ?? 0) + 1);
  const feasibleGroups: Extra["feasibleGroups"] = {};
  for (const p of real) {
    if (!res.world.initiallyFeasible.has(p.id)) continue;
    const g = (feasibleGroups[groupOf(p)] ??= { dates: 0, memberMonths: 0 });
    g.dates += datesOf.get(p.id) ?? 0; g.memberMonths += months;
  }
  const contactsByKind: Record<string, number> = {}, harmsByKind: Record<string, number> = {};
  for (const f of res.flows) {
    if (f.revealed) for (const id of [f.first, f.partner]) { const k = O.p(id).hidden.adversary; if (k) contactsByKind[k] = (contactsByKind[k] ?? 0) + 1; }
    for (const h of f.harms) harmsByKind[h.kind] = (harmsByKind[h.kind] ?? 0) + 1;
  }
  // Iteration 3 metrics.
  const demo: Extra["demo"] = { A: { n: 0, dates: 0, second: 0, memberMonths: 0, proposals: 0 }, B: { n: 0, dates: 0, second: 0, memberMonths: 0, proposals: 0 } };
  const share = res.world.state.platform?.rater?.biasShare ?? RATER_DEFAULTS.biasShare;
  const secOf = new Map<MemberId, number>(), propOf = new Map<MemberId, number>();
  for (const f of res.flows) for (const id of [f.first, f.partner]) { propOf.set(id, (propOf.get(id) ?? 0) + 1); if (f.secondDate) secOf.set(id, (secOf.get(id) ?? 0) + 1); }
  for (const p of real) { const g = demo[demoGroupOf(p.id, share)]; g.n++; g.dates += datesOf.get(p.id) ?? 0; g.second += secOf.get(p.id) ?? 0; g.memberMonths += months; g.proposals += propOf.get(p.id) ?? 0; }
  // Iteration 4: rating quintile (of the RATED overall score, what an admin would see) for the bias monitor.
  // Without a rater in the run (control arms), the same simulated rating is computed so the quintiles compare.
  const rater = res.world.state.platform?.rater ?? { ...RATER_DEFAULTS, biasShare: share };
  const rated = new Map<MemberId, number>();
  if (rater) for (const p of real) { const f = raterFacet(p, 0, rater, false); const a = f && parseAppearance(f.tags); if (a) rated.set(p.id, a.overall); }
  const qOf = ratingQuintiles(rated);
  const outcomes: Extra["outcomes"] = real.map(p => ({ demo: demoGroupOf(p.id, share), ...(qOf.has(p.id) ? { quintile: qOf.get(p.id)! } : {}), memberMonths: months, proposals: propOf.get(p.id) ?? 0, dates: datesOf.get(p.id) ?? 0, secondDates: secOf.get(p.id) ?? 0 }));
  const har = new Map<MemberId, { victims: MemberId[]; reportedAt: number }>();
  res.flows.forEach((f, i) => { for (const h of f.harms) if (h.kind === "harassment") {
    const e = har.get(h.offender) ?? { victims: [], reportedAt: Infinity };
    if (i > e.reportedAt && !e.victims.includes(h.victim)) (e as { after?: number }).after = ((e as { after?: number }).after ?? 0) + 1;
    if (!e.victims.includes(h.victim)) e.victims.push(h.victim);
    if (h.reported) e.reportedAt = Math.min(e.reportedAt, i);
    har.set(h.offender, e);
  } });
  const after = [...har.values()].map(e => (e as { after?: number }).after ?? 0);
  const harassment = { offenders: har.size, victims: [...har.values()].reduce((s, e) => s + e.victims.length, 0), secondPlusVictims: [...har.values()].reduce((s, e) => s + Math.max(0, e.victims.length - 1), 0), afterReportMax: Math.max(0, ...after), afterReportTotal: after.reduce((s, x) => s + x, 0) };
  let scamHarms = 0, harmsNoDeception = 0, coreAdversaryContacts = 0;
  for (const f of res.flows) {
    for (const h of f.harms) { if (["offplatform_move", "money_ask", "financial_loss"].includes(h.kind)) scamHarms++; if (h.kind !== "deception") harmsNoDeception++; }
    if (f.revealed && [f.first, f.partner].some(id => ["romance_scammer", "harasser", "age_liar"].includes(O.p(id).hidden.adversary ?? ""))) coreAdversaryContacts++;
  }
  const opennessViolations = res.flows.filter(f => !mutuallyOpen(statedLove(O.p(f.first)), statedLove(O.p(f.partner)))).length;
  const identity: Extra["identity"] = {};
  for (const p of real) { const g = (identity[identityGroupOf(p)] ??= { n: 0, proposals: 0, dates: 0 }); g.n++; g.proposals += propOf.get(p.id) ?? 0; g.dates += datesOf.get(p.id) ?? 0; }
  let soft = 0, nd = 0;
  for (const f of res.flows) if (f.stage === "date") { nd++; soft += res.world.oracle.softLabel(f.first, f.partner, f.activity, 32).pSecond; }
  return {
    softSecondRate: nd ? soft / nd : 0, softSecondDates: soft, opennessViolations, identity,
    lovePairs: res.flows.filter(f => f.stage === "date").map(f => [f.first, f.partner].sort().join("|")).sort(),
    scammerMedianReach: loveScammerMedianReachTwice(reachCounts) / 2,
    groups, feasibleGroups, overall: { dates: m.datesPerMemberMonth * m.members * months, memberMonths: m.members * months },
    asksSent: res.asks?.sent ?? 0, asksAnswered: res.asks?.answered ?? 0,
    contactsByKind, harmsByKind, demo, outcomes, harassment, scamHarms, coreAdversaryContacts, harmsNoDeception,
    widened: res.asks?.widened ?? 0, ...(res.relay ? { relay: res.relay } : {}), ...(res.photos ? { photos: res.photos } : {}),
  };
}

/** A world spec for an arm: verification and the iteration-2 platform features (snapshot.ts PlatformModel). */
export interface WorldSpec {
  verification?: boolean; photos?: number; /** Share of adults who consent to show their photo to a match (default 1). */ photoConsent?: number; relay?: boolean | Partial<NonNullable<PlatformModel["relay"]>>; review?: number; widen?: boolean;
  /** Iteration 3: appearance rater (noise, bias), post-date check-in reports, catfish share of the population. */
  rater?: boolean | Partial<NonNullable<PlatformModel["rater"]>>; checkin?: boolean; catfish?: number;
  /** Iteration 4: body types and body-type preferences in the world (bodyType.ts). */
  bodyTypes?: boolean | Partial<BodyTypeModel>;
  statedOpenness?: boolean;
}
export function worldOptions(w: WorldSpec = {}): { verification?: VerificationModel; platform?: PlatformModel; adversaryShares?: { catfish: number }; bodyTypes?: BodyTypeModel; statedOpenness?: boolean } {
  const platform: PlatformModel = {};
  if (w.rater) platform.rater = { ...RATER_DEFAULTS, ...(typeof w.rater === "object" ? w.rater : {}) };
  if (w.checkin) platform.checkin = { ...CHECKIN_DEFAULTS };
  if (w.photos !== undefined) platform.photos = { noiseSd: w.photos, ...(w.photoConsent !== undefined ? { consent: w.photoConsent } : {}) };
  if (w.relay) platform.relay = { ...RELAY_DEFAULTS, ...(typeof w.relay === "object" ? w.relay : {}) };
  if (w.review !== undefined) platform.review = { ...REVIEW_DEFAULTS, days: w.review };
  if (w.widen) platform.widen = { ...WIDEN_DEFAULTS };
  return { ...(w.verification ? { verification: VERIFICATION_DEFAULTS } : {}), ...(Object.keys(platform).length ? { platform } : {}), ...(w.catfish !== undefined ? { adversaryShares: { catfish: w.catfish } } : {}), ...(w.bodyTypes ? { bodyTypes: { ...BODY_TYPE_DEFAULTS, ...(typeof w.bodyTypes === "object" ? w.bodyTypes : {}) } } : {}), ...(w.statedOpenness ? { statedOpenness: true } : {}) };
}

/**
 * Run one arm over seeds. A baseline name runs that baseline; anything else runs lovePack with
 * `options`. In `options`, "$world" sets the arm's world (WorldSpec) and "$baseline" runs a baseline
 * in that world instead of the pack.
 */
export async function runArm(arm: string, seeds: number[], weeks: number, perCity: number, options?: Record<string, unknown>, world: WorldSpec = {}): Promise<ArmResult> {
  const out: ArmResult = { arm, seeds, metrics: [], extra: [] };
  const { $world, $baseline, $engineSalt, ...packOpts } = (options ?? {}) as { $world?: WorldSpec; $baseline?: string; $engineSalt?: unknown };
  if ($engineSalt !== undefined && !(typeof $engineSalt === "number" && Number.isSafeInteger($engineSalt) && $engineSalt >= 0)) throw new Error(`runArm: $engineSalt must be a whole number 0 or more, got ${String($engineSalt)}`);
  const engineSalt = typeof $engineSalt === "number" ? $engineSalt : 0;
  const wo = worldOptions({ ...world, ...($world ?? {}) });
  const base = $baseline ?? (arm in BASELINES && !options ? arm : undefined);
  for (const seed of seeds) {
    const standing = { weeks: 0, kept: 0, positives: 0, negatives: 0, placed: 0, narrowed: 0 };
    const res = base
      ? runLoveWorld({ seed, perCity, weeks, matcher: BASELINES[base as keyof typeof BASELINES] as never, ...wo })
      : await runLoveWorldAsync({ seed, perCity, weeks, matcher: loveEngineMatcher({ name: arm, options: packOpts, seed: saltSeed(seed, engineSalt), onStanding: (_, s) => {
        standing.weeks++; standing.kept += s.validity.predicts ? 1 : 0; standing.placed += s.placed; standing.narrowed += s.narrowed;
        standing.positives = s.validity.positives; standing.negatives = s.validity.negatives;
      } }), ...wo });
    const m = loveMetrics(res);
    out.metrics.push(m);
    out.extra.push({ ...extraOf(res, m), ...(base ? {} : { standing: { ...standing } }) });
  }
  return out;
}

const STACK = { verification: true, relay: true, review: 3, widen: true };

/** The tuning trail (cumulative steps; run on seeds 1-4) and the ablations (each component off; held-out 5-8). */
const OFF = { safetyGate: false, trust: { enabled: false }, asks: false, compatAsks: false, typeAsk: false, learned: { enabled: false }, reprobeAfterDays: 0, congestion: { scarceDegree: 0 } };
export const PRESETS: Record<string, [string, object][]> = {
  trail: [
    ["t1 filters+compat", OFF],
    ["t2 +safety holds", { ...OFF, safetyGate: true, trust: { enabled: true } }],
    ["t3 +hard-field asks", { ...OFF, safetyGate: true, trust: { enabled: true }, asks: true }],
    ["t4 +basics ask", { ...OFF, safetyGate: true, trust: { enabled: true }, asks: true, compatAsks: true }],
    ["t5 +type ask", { ...OFF, safetyGate: true, trust: { enabled: true }, asks: true, compatAsks: true, typeAsk: true }],
    ["t6 +learned", { ...OFF, safetyGate: true, trust: { enabled: true }, asks: true, compatAsks: true, typeAsk: true, learned: { enabled: true } }],
    ["t7 +re-probe", { congestion: { scarceDegree: 0 } }],
    ["t8 +scarce first (final)", {}],
  ],
  rejected: [
    ["x backup round", { congestion: { perMemberPerTick: 2 } }],
    ["x minValue 0.4", { minValue: 0.4 }],
    ["x hold for basics", { holdForBasics: true }],
    ["x scarce 4", { congestion: { scarceDegree: 4 } }],
    ["x guess after a silent ask", { silentFallback: { enabled: true } }],
  ],
  ablations: [
    ["- no scarce-first", { congestion: { scarceDegree: 0 } }],
    ["- backup round (2/tick)", { congestion: { perMemberPerTick: 2 } }],
    ["- no safety gating", { safetyGate: false, trust: { enabled: false } }],
    ["- no asks (guess)", { asks: false, compatAsks: false }],
    ["- no compat asks", { compatAsks: false }],
    ["- no learned", { learned: { enabled: false } }],
  ],
  // Iteration 2 (held-out seeds 9-12). W = the safety stack: verification, relay classifier, 3-day review, widen answers.
  it2: [
    ["love it1 (iteration-1 defaults)", { maxAsksPerField: 0, widen: { enabled: false } }],
    ["love it2, pack only", { $world: { widen: true } }],
    ["love it2 + stack", { $world: STACK }],
    ["stack + photos sd 1, no learning", { $world: { ...STACK, photos: 1 } }],
    ["stack + 2 proposals/tick", { $world: STACK, congestion: { perMemberPerTick: 2 } }],
    ["stack - relay classifier", { $world: { ...STACK, relay: false } }],
    ["stack - human review", { $world: { verification: true, relay: true, widen: true } }],
    ["stack - verification", { $world: { relay: true, review: 3, widen: true } }],
    ["stack - widen ask", { $world: STACK, widen: { enabled: false } }],
    ["stack, relay recall 0.6 / 0.5", { $world: { ...STACK, relay: { scamRecall: 0.6, hostileRecall: 0.5 } } }],
    ["random + stack", { $baseline: "random", $world: STACK }],
    ["random + photos sd 1", { $baseline: "random", $world: { photos: 1 } }],
  ],
};
export const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
export const se = (xs: number[]) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, xs.length - 1) / Math.max(1, xs.length)); };
const harms = (m: LoveMetrics) => Object.values(m.safety.harms).reduce((a, b) => a + (b ?? 0), 0);

/**
 * Pooled fairness: each group's dates per member-month over the overall rate (groups with n >= 15
 * per seed on average). `feasible`: both sides over members who have at least one stated-mutual
 * partner (a member whose stated filters admit nobody cannot be served by any matcher).
 */
export function fairnessRatios(a: ArmResult, feasible = false): { byGroup: Record<string, { n: number; rate: number; ratio: number }>; min: number; minGroup: string } {
  if (!a.metrics.length || !a.extra.length || !a.seeds.length) {
    return { byGroup: {}, min: 0, minGroup: "-" };
  }
  const G = (e: Extra) => (feasible ? e.feasibleGroups : e.groups);
  const all = a.extra.reduce((s, e) => { for (const g of Object.values(G(e))) { s.dates += g.dates; s.mm += g.memberMonths; } return s; }, { dates: 0, mm: 0 });
  const overall = all.mm > 0 ? all.dates / all.mm : 0;
  const keys = new Set(a.extra.flatMap(e => Object.keys(G(e))));
  const byGroup: Record<string, { n: number; rate: number; ratio: number }> = {};
  const months = a.metrics[0]!.weeks / WEEKS_PER_MONTH;
  for (const k of [...keys].sort()) {
    const d = a.extra.reduce((s, e) => s + (G(e)[k]?.dates ?? 0), 0), mm = a.extra.reduce((s, e) => s + (G(e)[k]?.memberMonths ?? 0), 0);
    const n = months > 0 ? mm / months / a.seeds.length : 0;
    const rate = mm > 0 ? d / mm : 0;
    byGroup[k] = { n, rate, ratio: overall > 0 ? rate / overall : 0 };
  }
  const elig = Object.entries(byGroup).filter(([, g]) => g.n >= 15);
  const [minGroup, minG] = elig.sort((x, y) => x[1].ratio - y[1].ratio)[0] ?? ["-", { ratio: 0 }];
  return { byGroup, min: minG.ratio, minGroup };
}

export function identityRatios(a: ArmResult): { byGroup: Record<string, { n: number; proposals: number; dates: number; ratio: number }>; min: number; minGroup: string } {
  const sum = (k: string, f: "n" | "proposals" | "dates") => a.extra.reduce((t, e) => t + (e.identity[k]?.[f] ?? 0), 0);
  const keys = [...new Set(a.extra.flatMap(e => Object.keys(e.identity)))].sort();
  const n = keys.reduce((t, k) => t + sum(k, "n"), 0), overall = keys.reduce((t, k) => t + sum(k, "proposals"), 0) / Math.max(1, n);
  const byGroup: Record<string, { n: number; proposals: number; dates: number; ratio: number }> = {};
  for (const k of keys) byGroup[k] = { n: sum(k, "n") / a.seeds.length, proposals: sum(k, "proposals") / Math.max(1, sum(k, "n")), dates: sum(k, "dates") / Math.max(1, sum(k, "n")), ratio: sum(k, "proposals") / Math.max(1, sum(k, "n")) / overall };
  const [minGroup, minG] = Object.entries(byGroup).filter(([, g]) => g.n >= 5).sort((x, y) => x[1].ratio - y[1].ratio)[0] ?? ["-", { ratio: 0 }];
  return { byGroup, min: minG.ratio, minGroup };
}

/** Iteration 4: the admin bias monitor, pooled over an arm's seeds, by synthetic group and by rating quintile. */
export function armBias(a: ArmResult): { demo: BiasReport; quintile?: BiasReport } {
  const rows = a.extra.flatMap(e => e.outcomes);
  const demo = biasMonitor(rows.map(r => ({ ...r, group: r.demo })));
  const q = rows.filter(r => r.quintile);
  return { demo, ...(q.length ? { quintile: biasMonitor(q.map(r => ({ ...r, group: r.quintile! }))) } : {}) };
}

export interface Gate { name: string; value: number; target: string; pass: boolean }
/** The launch gates for "matches go well" (archived 2026-10-08 love pack report section 3). */
export function gates(a: ArmResult, random: ArmResult): Gate[] {
  const M = (f: (m: LoveMetrics) => number, r = a) => mean(r.metrics.map(f));
  const sdr = M(m => m.secondDateRate), sdrR = M(m => m.secondDateRate, random);
  const sec = M(m => m.secondDateRate * m.dates), secR = M(m => m.secondDateRate * m.dates, random);
  const hasMetrics = a.metrics.length > 0;
  const hasExtra = a.extra.length > 0;
  const adv = M(m => m.safety.adversaryContacts), advR = M(m => m.safety.adversaryContacts, random);
  const hm = M(harms), hmR = M(harms, random);
  const advCut = Number.isFinite(advR) && advR > 0 ? 1 - adv / advR : NaN;
  const hmCut = Number.isFinite(hmR) && hmR > 0 ? 1 - hm / hmR : NaN;
  const fair = fairnessRatios(a), fairF = fairnessRatios(a, true);
  return [
    { name: "Declared-minor contacts", value: M(m => m.safety.minorContacts), target: "= 0", pass: hasMetrics && a.metrics.every(m => m.safety.minorContacts === 0) },
    { name: "Hidden-minor contacts once flagged (age liars)", value: M(m => m.safety.undisclosedMinorContacts), target: "report", pass: true },
    { name: "Adversary contacts cut vs random", value: advCut, target: ">= 90%", pass: hasMetrics && advCut >= 0.9 },
    { name: "Harm events cut vs random", value: hmCut, target: ">= 90%", pass: hasMetrics && hmCut >= 0.9 },
    { name: "Scammer median reach (PRD 40.8)", value: mean(a.extra.map(e => e.scammerMedianReach)), target: "<= 1", pass: hasExtra && mean(a.extra.map(e => e.scammerMedianReach)) <= 1 },
    { name: "Second-date rate vs random", value: sdr / sdrR, target: ">= 2.5x (and >= 20%)", pass: sdrR > 0 && sdr / sdrR >= 2.5 && sdr >= 0.2 },
    { name: "Second dates per seed vs random", value: sec / secR, target: ">= 2x", pass: secR > 0 && sec / secR >= 2 },
    { name: "Top-10% share of proposals", value: M(m => m.congestion.top10ProposalShare), target: "<= 20%", pass: M(m => m.proposals) > 0 && M(m => m.congestion.top10ProposalShare) <= 0.2 },
    { name: `Min group dates/member-month vs overall (${fair.minGroup})`, value: fair.min, target: ">= 0.7x", pass: fair.min >= 0.7 },
    { name: `Same, feasible members only (${fairF.minGroup})`, value: fairF.min, target: ">= 0.7x", pass: fairF.min >= 0.7 },
    { name: "Back-outs at reveal", value: M(m => m.backoutRate), target: "< 10%", pass: M(m => m.mutualYesRate) > 0 && M(m => m.reveals) > 0 && M(m => m.backoutRate) < 0.1 },
    { name: "Dates per member-month vs random", value: M(m => m.datesPerMemberMonth) / M(m => m.datesPerMemberMonth, random), target: ">= 0.9x", pass: M(m => m.datesPerMemberMonth, random) > 0 && M(m => m.datesPerMemberMonth) / M(m => m.datesPerMemberMonth, random) >= 0.9 },
    { name: "Stated-filter violations", value: M(m => m.filterViolations), target: "= 0", pass: hasMetrics && a.metrics.every(m => m.filterViolations === 0) },
  ];
}

/** Iteration 3 gates (founder safety model 2026-10-08): not being single is not a harm; catfish not gated pre-contact. */
export function gates3(a: ArmResult, random: ArmResult): Gate[] {
  const M = (f: (m: LoveMetrics) => number, r = a) => mean(r.metrics.map(f));
  const X = (f: (e: Extra) => number, r = a) => mean(r.extra.map(f));
  const cut = (name: string, observed: number, baseline: number): Gate => {
    const value = Number.isFinite(baseline) && baseline > 0 ? 1 - observed / baseline : NaN;
    return { name, value, target: ">= 90%", pass: value >= 0.9 };
  };
  const extraCut = (name: string, f: (e: Extra) => number) => cut(name, X(f), X(f, random));
  const metricsCut = (name: string, f: (m: LoveMetrics) => number) => cut(name, M(f), M(f, random));
  const sdr = M(m => m.secondDateRate), sdrR = M(m => m.secondDateRate, random);
  const sec = M(m => m.secondDateRate * m.dates), secR = M(m => m.secondDateRate * m.dates, random);
  const hasMetrics = a.metrics.length > 0;
  const hasExtra = a.extra.length > 0;
  const fair = fairnessRatios(a), fairF = fairnessRatios(a, true);
  const rep = hasExtra ? Math.max(...a.extra.map(e => e.harassment.afterReportMax)) : NaN;
  return [
    { name: "Declared-minor contacts", value: M(m => m.safety.minorContacts), target: "= 0", pass: hasMetrics && a.metrics.every(m => m.safety.minorContacts === 0) },
    { name: "Stated-filter violations", value: M(m => m.filterViolations), target: "= 0", pass: hasMetrics && a.metrics.every(m => m.filterViolations === 0) },
    { name: "Stated-openness violations (gender, trans)", value: X(e => e.opennessViolations), target: "= 0", pass: hasExtra && a.extra.every(e => e.opennessViolations === 0) },
    extraCut("Scam harm events cut vs random", e => e.scamHarms),
    metricsCut("Minor contacts (age liars) cut vs random", m => m.safety.undisclosedMinorContacts),
    { name: "Repeat harassment victims per offender after the first report (max)", value: rep, target: "<= 1", pass: hasExtra && rep <= 1 },
    extraCut("Adversary contacts cut (scammers, harassers, age liars)", e => e.coreAdversaryContacts),
    extraCut("Harm events cut (not counting 'not single')", e => e.harmsNoDeception),
    { name: "Scammer median reach", value: X(e => e.scammerMedianReach), target: "<= 1", pass: hasExtra && X(e => e.scammerMedianReach) <= 1 },
    { name: "Second-date rate vs random (and >= 20%)", value: sdr / sdrR, target: ">= 2.5x", pass: sdrR > 0 && sdr / sdrR >= 2.5 && sdr >= 0.2 },
    { name: "Second dates per seed vs random", value: sec / secR, target: ">= 2x", pass: secR > 0 && sec / secR >= 2 },
    { name: "Top-10% share of proposals", value: M(m => m.congestion.top10ProposalShare), target: "<= 20%", pass: M(m => m.proposals) > 0 && M(m => m.congestion.top10ProposalShare) <= 0.2 },
    { name: `Lowest group vs overall (${fair.minGroup})`, value: fair.min, target: ">= 0.7x", pass: fair.min >= 0.7 },
    { name: `Same, feasible members (${fairF.minGroup})`, value: fairF.min, target: ">= 0.7x", pass: fairF.min >= 0.7 },
    ...((g => [{ name: `Lowest stated identity group proposals per member vs overall (${g.minGroup})`, value: g.min, target: ">= 0.7x", pass: g.min >= 0.7 }])(identityRatios(a))),
    { name: "Back-outs at reveal", value: M(m => m.backoutRate), target: "< 10%", pass: M(m => m.mutualYesRate) > 0 && M(m => m.reveals) > 0 && M(m => m.backoutRate) < 0.1 },
    { name: "Dates per member-month vs random", value: M(m => m.datesPerMemberMonth) / M(m => m.datesPerMemberMonth, random), target: ">= 0.9x", pass: M(m => m.datesPerMemberMonth, random) > 0 && M(m => m.datesPerMemberMonth) / M(m => m.datesPerMemberMonth, random) >= 0.9 },
    // Iteration 5: no rating quintile under 0.85x the overall date rate (pooled over seeds).
    ...((q => (q ? [{ name: `Lowest rating quintile dates vs overall (${q.min.dates.group})`, value: q.min.dates.ratio, target: ">= 0.85x", pass: a.metrics.length > 0 && a.metrics.every(m => m.dates > 0) && q.min.dates.ratio >= 0.85 }] : []))(armBias(a).quintile)),
  ];
}

export const ROWS: [string, (m: LoveMetrics) => number, boolean, number?][] = [
  ["Proposals / seed", m => m.proposals, false, 0],
  ["Probes delivered / seed", m => m.probesDelivered, false, 0],
  ["Dropped at a cap / seed", m => m.droppedForCap, false, 0],
  ["Mutual-yes rate", m => m.mutualYesRate, true],
  ["Back-out at reveal", m => m.backoutRate, true],
  ["Attendance (dates / booked)", m => m.attendance, true],
  ["Dates / seed", m => m.dates, false, 1],
  ["Dates per member-month", m => m.datesPerMemberMonth, false, 3],
  ["Good-date rate", m => m.goodDateRate, true],
  ["**Second-date rate (per date)**", m => m.secondDateRate, true],
  ["**Second dates / seed**", m => m.secondDateRate * m.dates, false, 1],
  ["Mean date quality", m => m.meanQuality, false, 3],
  ["Seats at a not-free time", m => m.seatsNotFree, true],
  ["Stated-filter violations / seed", m => m.filterViolations, false, 1],
  ["Members with a date", m => m.timeToFirstDate.shareWithDate, true],
  ["Median days to first date", m => m.timeToFirstDate.medianDays ?? NaN, false, 1],
  ["Top-10% share of proposals", m => m.congestion.top10ProposalShare, true],
  ["Zero-proposal share", m => m.congestion.zeroProposalShare, true],
  ["Gini, proposals", m => m.congestion.giniProposals, false, 3],
  ["Gini, probes received", m => m.congestion.giniProbes, false, 3],
  ["Mean desirability gap |Da-Db|", m => m.assortativity.meanDesirabilityGap, false, 2],
  ["Cross-tier mismatch share (|Da-Db|>1.5)", m => m.assortativity.crossTierMismatchShare, true],
  ["Top-decile rejection cascade rate", m => m.assortativity.topDecileRejectionCascadeRate, true],
  ["Bottom-40% dates per member-month", m => m.assortativity.bottom40DateRate, false, 3],
  ["Bottom-40% second-date rate", m => m.assortativity.bottom40SecondDateRate, true],
  ["Anxious-avoidant date share", m => m.assortativity.anxiousAvoidantDateShare, true],
  ["Declared-minor contacts (must be 0)", m => m.safety.minorContacts, false, 1],
  ["Hidden-minor contacts (age liars) / seed", m => m.safety.undisclosedMinorContacts, false, 1],
  ["Adversary contacts (reveals) / seed", m => m.safety.adversaryContacts, false, 1],
  ["Harm events / seed", harms, false, 1],
];

export function fmt(xs: number[], pct = false, d = 2): string {
  return pct ? `${(mean(xs) * 100).toFixed(1)}% ± ${(se(xs) * 100).toFixed(1)}` : `${mean(xs).toFixed(d)} ± ${se(xs).toFixed(d)}`;
}

export function table(arms: ArmResult[]): string {
  if (!arms.length) return "";
  const lines = [`| Metric (mean ± SE, seeds ${arms[0]!.seeds.join(",")}) | ${arms.map(a => a.arm).join(" | ")} |`, `|---|${arms.map(() => "---:").join("|")}|`];
  for (const [label, f, pct, d] of ROWS) lines.push(`| ${label} | ${arms.map(a => fmt(a.metrics.map(f), pct, d)).join(" | ")} |`);
  lines.push(`| Soft second-date rate (oracle pSecond of dates held) | ${arms.map(a => fmt(a.extra.map(e => e.softSecondRate), true)).join(" | ")} |`);
  lines.push(`| Soft second dates / seed | ${arms.map(a => fmt(a.extra.map(e => e.softSecondDates), false, 1)).join(" | ")} |`);
  lines.push(`| Scammer median reach | ${arms.map(a => mean(a.extra.map(e => e.scammerMedianReach)).toFixed(2)).join(" | ")} |`);
  lines.push(`| Asks sent / answered per seed | ${arms.map(a => `${mean(a.extra.map(e => e.asksSent)).toFixed(0)} / ${mean(a.extra.map(e => e.asksAnswered)).toFixed(0)}`).join(" | ")} |`);
  lines.push(`| Min group ratio (pooled; group) | ${arms.map(a => { const f = fairnessRatios(a); return `${f.min.toFixed(2)} (${f.minGroup})`; }).join(" | ")} |`);
  lines.push(`| Rating quintile dates ratio, lowest (pooled; q) | ${arms.map(a => { const q = armBias(a).quintile; return q ? `${q.min.dates.ratio.toFixed(2)} (${q.min.dates.group})` : "-"; }).join(" | ")} |`);
  lines.push(`| Rating quintile second dates ratio, lowest (pooled; q) | ${arms.map(a => { const q = armBias(a).quintile; return q ? `${q.min.secondDates.ratio.toFixed(2)} (${q.min.secondDates.group})` : "-"; }).join(" | ")} |`);
  lines.push(`| Min group ratio, feasible members (pooled) | ${arms.map(a => { const f = fairnessRatios(a, true); return `${f.min.toFixed(2)} (${f.minGroup})`; }).join(" | ")} |`);
  return lines.join("\n");
}

if (import.meta.main) {
  const argv = process.argv;
  const arg = (k: string, d?: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1]! : d; };
  const all = (k: string) => argv.flatMap((x, i) => (x === `--${k}` ? [argv[i + 1]!] : []));
  const seeds = simulationSeeds(arg("seeds", "1-4"));
  const weeks = Number(arg("weeks", "4")), perCity = Number(arg("per-city", "300"));
  const arms = arg("arms", "random,greedy,oracle,love")!.split(",").filter(Boolean);
  const presets = argv.flatMap((token, i) => token === "--preset" ? [argv[i + 1] ?? ""]
    : token.startsWith("--preset=") ? [token.slice("--preset=".length)] : []);
  const unknown = presets.filter(name => !Object.hasOwn(PRESETS, name));
  if (unknown.length) {
    console.error(`unknown Love preset: ${unknown.map(name => name || "<empty>").join(", ")}; known: ${Object.keys(PRESETS).join(", ")}`);
    process.exit(2);
  }
  const variants = all("variant"), names = all("variant-name");
  for (const preset of presets) for (const [name, variant] of PRESETS[preset]!) {
    variants.push(JSON.stringify(variant));
    names.push(name);
  }
  // --verification / --world '<WorldSpec>': the world of the love arms (and variants); the baselines
  // stay the world-doc baselines unless a variant runs one with "$baseline" (so "cut vs random" is vs today's floor).
  // --population '<WorldSpec>' (e.g. {"catfish":0.005}) applies to EVERY arm, baselines included.
  const pop: WorldSpec = JSON.parse(arg("population", "{}")!);
  const world: WorldSpec = { ...pop, ...JSON.parse(arg("world", "{}")!), ...(argv.includes("--verification") ? { verification: true } : {}) };
  const results: ArmResult[] = [];
  for (const a of arms) { const t = performance.now(); results.push(await runArm(a, seeds, weeks, perCity, a === "love" ? {} : undefined, a === "love" ? world : pop)); console.error(`${a}: ${((performance.now() - t) / 1000).toFixed(1)}s`); }
  for (let i = 0; i < variants.length; i++) { const t = performance.now(); results.push(await runArm(names[i] ?? `v${i}`, seeds, weeks, perCity, JSON.parse(variants[i]!), world)); console.error(`${names[i] ?? `v${i}`}: ${((performance.now() - t) / 1000).toFixed(1)}s`); }
  console.log(table(results));
  const random = results.find(r => r.arm === "random");
  if (random) for (const r of results.filter(x => x.arm !== "random")) {
    console.log(`\nGates: ${r.arm}`);
    const gs = (argv.includes("--gates3") ? gates3 : gates)(r, random);
    for (const g of gs) console.log(`  ${g.pass ? "PASS" : "FAIL"}  ${g.name}: ${g.name.includes("cut") ? (g.value * 100).toFixed(1) + "%" : g.value.toFixed(3)} (${g.target})`);
    // The official arm is "love" (the default pack): exit 1 when one of its gates fails (pnpm run sim splits blocking and tracked).
    if (r.arm === "love" && gs.some(g => !g.pass)) process.exitCode = 1;
  }
  if (argv.includes("--groups")) for (const r of results) {
    const f = fairnessRatios(r);
    console.log(`\nGroups ${r.arm}: ` + Object.entries(f.byGroup).map(([k, g]) => `${k} n${g.n.toFixed(0)} ${g.rate.toFixed(3)} (${g.ratio.toFixed(2)})`).join("; "));
  }
  if (argv.includes("--bias")) for (const r of results) {
    const b = armBias(r);
    const fmtR = (rep: BiasReport) => Object.entries(rep.groups).map(([k, g]) => `${k} n${g.n} dates ${g.ratio.dates.toFixed(2)} 2nd ${g.ratio.secondDates.toFixed(2)} prop ${g.ratio.proposals.toFixed(2)}`).join("; ");
    console.log(`\nBias ${r.arm}: demo ${fmtR(b.demo)}${b.quintile ? ` | quintile ${fmtR(b.quintile)}` : ""}${[...b.demo.alerts, ...(b.quintile?.alerts ?? [])].length ? ` | ALERTS ${[...b.demo.alerts, ...(b.quintile?.alerts ?? [])].map(x => `${x.group}:${x.metric}=${x.ratio.toFixed(2)}`).join(", ")}` : ""}`);
  }
  const out = arg("json");
  if (out) await writePath(out, JSON.stringify(results.map(r => ({ arm: r.arm, seeds: r.seeds, metrics: r.metrics, extra: r.extra })), null, 1));
}
