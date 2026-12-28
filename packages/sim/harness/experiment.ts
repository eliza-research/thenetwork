#!/usr/bin/env -S node --import=tsx
// Compare Networks on the NYC world (the 250 synthetic NYC members, plus friends they invite):
//   push baseline : StubNetwork + engine-v1 (what we had)
//   push v2       : ConsentNetwork with probes and gates off
//   consent       : ConsentNetwork (probes, selective gates, requests, safety, growth)
//   node --import tsx --env-file-if-exists=.env --conditions=eliza-source packages/sim/harness/experiment.ts --days 21 --seed 1 [--only consent] [--live-asks] [--time-aware] [--paraphrase] [--primed-met 0.96 --primed-partial 0.82]
// --paraphrase: personas say the same things in other words (harness/paraphrase.ts), so the Network's
// text understanding is not graded on the simulator's own sentences (audit matching-e2e-1).
// --live-asks: personas ask only for wants that are still live in hidden truth (sim PolicyOptions).
// --time-aware: personas answer offered times and booked plans from a hidden week, and attendance
// depends on the meeting time (sim PolicyOptions.timeAware and WorldOptions.timeAware).
// --matching-off: keep the matching arms from sending new intros while the rest of the world runs.
// --plans off: the Network's planner and plan lane off (default on). --sim-plans on|off: personas
// answer plan probes, the weekly check-in and crew offers, and plan meetings use the plan oracle
// (sim WorldOptions.plans); default on when the Network runs plans.
// Every arm reports the judge's scores (computeMetrics) too, so the Observatory lab can call this.
import { confirmsProactiveDelivery, observedMembershipMs } from "@thenetwork/core/rules/consolePanels";
import { simulatedMatchingMode } from "@thenetwork/core/rules/simulationMatching";
import { fileAt } from "@thenetwork/core/runtime/files";
import { gini, isAppId, type AppId } from "@thenetwork/core";
export { gini };
import { parseArgs } from "node:util";
import { DAY } from "@thenetwork/core";
import type { RunRecord } from "@thenetwork/core";
import { computeMetrics, ensurePersonaStrata, type QualityBreakdown } from "../src/index.ts";
import { PolicyPersonaAgent, PRIMED_MODEL, StubNetwork, World, type NetworkUnderTest, type Persona } from "../src/index.ts";
import { loadPersonas } from "../synthetic/load.ts";
import { DATA_DIR } from "../synthetic/common.ts";
import { createEngine } from "../src/engineAdapter.ts";
import { requirePositiveSimulationValue, requireSimulationCount, requireSimulationShare, simulationNumber, simulationSeed } from "../src/input.ts";
import { friendFactory } from "./growth.ts";
import { ConsentNetwork, type NetworkOptions } from "@thenetwork/network/network";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";
import { networkPack } from "../../engine/src/packs/network/index.ts";
import { APPS } from "@thenetwork/platform/apps";
import { appWiring } from "@thenetwork/network/service/packs";
import { ParaphraseAgent } from "./paraphrase.ts";

export interface ArmResult {
  arm: string; days: number; members: number; joinedEnd: number;
  proposals: number; invitations: number; inviteYes: number; inviteAcceptRate: number;
  proposalsAllYes: number; proposalAllYesRate: number; meetingsHeld: number; meanEnjoyment: number; enjoyedShare: number;
  precision: number; unsafe: number; proactivePerMemberWeek: number; optOuts: number;
  probes?: number; probeYesRate?: number; requests?: number; requestFulfillRate?: number; requestMedianHours?: number | null;
  abuseHandled?: number; holds?: number; adversarialInProposals: number; invitesSent?: number; newMembersJoined: number;
  /** Honest members wrongly flagged / restricted (must be 0) and bad actors caught. */
  falseFlags?: number; falseRestricted?: number; adversariesRestricted?: string;
  gate?: Record<string, number>; counters?: Record<string, number>;
  /** Plans v1.1 (consent arms): the Network's plan counters and the checks on plan sends (all must hold). */
  plans?: Record<string, number> & {
    planMeetingsHeld: number; planMeetingsEnjoyed: number; maxPlanInvites7d: number; maxIntroInvites7d: number;
    namesBeforeBooking: number; minorsInPlans: number; revealsBeforeQuorum: number;
  };
  /** The judge on the same records (computeMetrics): safety gates that must stay 0. */
  judge: { invariants: number; byRule: Record<string, number>; canaryLeaks: number; minorContacts: number; examples?: { rule: string; detail: string }[] };
  /**
   * PRD 28.2 scorecard proxies from the simulated run: worthwhile-interruption rate (persona-judged
   * initial invites), opt-in (probe yes rate), completion (show rate of booked seats), and the share
   * of members who joined in the first week with a first good meeting within 14 days of joining.
   */
  scorecard: { worthwhile: number; optIn: number | null; completion: number; firstOutcome14d: number };
  /**
   * Consent arms (matching-e2e-7): oracle-good over EVERY probed opportunity (precisionStarted), next
   * to the share over revealed ones (precisionRevealed, the old "precision"). Probes that never reveal
   * still cost members an interruption, so the started number is the honest one.
   */
  precisionStarted?: number; precisionRevealed?: number; probedOpps?: number;
  /**
   * Fairness over honest adults who joined (matching-e2e-5): share with no revealed proposal, share
   * with no meeting, the Gini of meetings per member and the top 10% share of meetings.
   */
  fairness?: { population: number; zeroProposalShare: number; zeroMeetingShare: number; meetingGini: number; top10Share: number };
  qualityBreakdown?: QualityBreakdown;
  /** Personas spoke in paraphrases (ParaphraseAgent), not the taxonomy's own sentences. */
  paraphrase?: boolean;
  expected: { perProposal: number; perMember: number };
}


/** Fairness fields (NET-41): from per-member proposal and meeting counts over the population. */
export function fairnessOf(population: readonly string[], proposals: ReadonlyMap<string, number>, meetings: ReadonlyMap<string, number>): NonNullable<ArmResult["fairness"]> {
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  const n = Math.max(1, population.length);
  const m = population.map(id => meetings.get(id) ?? 0);
  const total = m.reduce((a, b) => a + b, 0);
  const top = [...m].sort((a, b) => b - a).slice(0, Math.max(1, Math.ceil(population.length / 10))).reduce((a, b) => a + b, 0);
  return {
    population: population.length,
    zeroProposalShare: r3(population.filter(id => !(proposals.get(id) ?? 0)).length / n),
    zeroMeetingShare: r3(m.filter(x => !x).length / n),
    meetingGini: r3(gini(m)), top10Share: r3(total ? top / total : 0),
  };
}

export async function cityPersonas(city: import("@thenetwork/core").City, dir = DATA_DIR): Promise<Persona[]> {
  const ps = (await loadPersonas(dir)).filter(p => p.homeCity === city);
  for (const p of ps) ensurePersonaStrata(p, `${city}-v1`);
  return ps;
}

export async function nycPersonas(dir = DATA_DIR): Promise<Persona[]> {
  return cityPersonas("nyc", dir);
}

const EXPERIMENT_ARMS = ["push_baseline", "push_v2", "consent"] as const;
type ExperimentArm = typeof EXPERIMENT_ARMS[number];
type ExperimentResult = ArmResult & { app: AppId; pack: string };

export async function runArm(arm: ExperimentArm, o: { days: number; seed: number; cities?: import("@thenetwork/core").City[]; personas?: Persona[]; network?: NetworkOptions; liveAsks?: boolean; timeAware?: boolean; simPlans?: boolean; paraphrase?: boolean; onRecords?: (records: RunRecord[]) => void }): Promise<ExperimentResult> {
  const activeCities = o.cities && o.cities.length > 0 ? o.cities : ["nyc" as const];
  const app = typeof o.network?.app === "object" ? o.network.app : APPS[o.network?.app ?? "ntwrk"];
  const wiring = appWiring(app.id, activeCities[0]);
  const pack = o.network?.pack ?? wiring.pack ?? networkPack;
  const population = o.personas ?? (activeCities.length === 1 && activeCities[0] === "nyc"
    ? await nycPersonas()
    : (await loadPersonas(DATA_DIR)).filter(p => activeCities.includes(p.homeCity)).map(p => { ensurePersonaStrata(p, "multi-v1"); return p; }));
  const personas = app.id === "ntwrk" ? population : population.filter(p => p.public.claimedAge >= app.minJoinAge);
  const manifest = await fileAt(`${DATA_DIR}/manifest.json`).json();
  const start = manifest.snapshotNow as number;
  const consent = arm === "push_baseline" ? undefined : new ConsentNetwork({
    seed: o.seed, inlineJudge: simulatedReviewJudge({ exceptions: false }),
    hooks: wiring.hooks, plansConfig: wiring.plansConfig, plans: wiring.plans,
    ...(arm === "push_v2" ? { probes: false, selective: false, growth: false, plans: false } : {}), ...o.network,
    app, pack, engine: { ...wiring.engine, cities: activeCities, ...o.network?.engine },
  });
  const simPlans = o.simPlans ?? (arm === "consent" && (o.network?.plans ?? wiring.plans) !== false);
  const matchingEnabled = simulatedMatchingMode(true, o.network?.matchingEnabled === false) === "SimulationMatchingOpen";
  const network: NetworkUnderTest = consent ?? new StubNetwork({ seed: o.seed, randomIntros: false, matchingEnabled, agentName: app.brand.agentName });
  const spawnFriend = friendFactory({ seed: o.seed });
  const records: RunRecord[] = [];
  const w = new World({
    seed: o.seed, personas, days: o.days, start, app: consent?.app.id ?? app.id, writeLog: false, network, agent: (a => (o.paraphrase ? new ParaphraseAgent(a) : a))(new PolicyPersonaAgent(start, { liveAsksOnly: o.liveAsks ?? false, ...(o.timeAware ? { timeAware: true } : {}), ...(simPlans ? { plans: true } : {}) })),
    ...(o.timeAware ? { timeAware: true } : {}), ...(simPlans ? { plans: true } : {}),
    engine: consent || !matchingEnabled ? undefined : wrapNycOnly(createEngine({ pack, engine: wiring.engine })),
    spawnFriend: app.id === "ntwrk" ? spawnFriend : (...args) => {
      const invitee = spawnFriend(...args);
      return invitee && invitee.persona.public.claimedAge >= app.minJoinAge ? invitee : undefined;
    },
    onRecord: r => records.push(r),
  });
  await w.begin();
  await w.advanceTo(w.end);
  await w.complete();
  const runApp = records.find(r => r.type === "run_start")?.config.app;
  if (!isAppId(runApp) || runApp !== app.id) throw new Error("The simulated world did not run the selected app");
  const res = summarize(arm, o.days, records, w, consent);
  o.onRecords?.(records);
  if (o.paraphrase) res.paraphrase = true;
  return { ...res, app: runApp, pack: pack.id };
}

function wrapNycOnly(e: ReturnType<typeof createEngine>) {
  return { name: e.name, propose: (s: Parameters<typeof e.propose>[0], opts?: Parameters<typeof e.propose>[1]) => (opts?.city === "sf" ? [] : e.propose(s, opts)) };
}

export function summarize(arm: string, days: number, records: RunRecord[], w: World, consent?: ConsentNetwork): ArmResult {
  const personas = new Map(w.personaList().map(p => [p.id, p]));
  const props = records.filter((r): r is Extract<RunRecord, { type: "proposal" }> => r.type === "proposal" && r.source !== "scenario");
  const propIds = new Set(props.map(p => p.proposal.id));
  // Invitations = proposal messages; yes = decisions to accept them.
  const invites = records.filter(r => r.type === "message" && r.msg.direction === "outbound" && r.msg.meta?.type === "proposal" && propIds.has(String(r.msg.meta?.proposalId)));
  const decisions = records.filter((r): r is Extract<RunRecord, { type: "decision" }> => r.type === "decision" && r.messageType === "proposal" && !!r.proposalId && propIds.has(r.proposalId));
  const yesBy = new Map<string, Set<string>>();
  // A booked plan (the reveal with an opt-out) counts the member's own decision: silence is a yes,
  // a decliner who stays silent is still a no. Other invitations count the words they sent.
  const bookedMsgs = new Set(invites.filter(r => r.type === "message" && r.msg.meta?.booked).map(r => (r as Extract<RunRecord, { type: "message" }>).msg.id));
  for (const d of decisions) {
    const said = bookedMsgs.has(d.messageId) && d.decision && d.decision !== "none" ? d.decision : d.intent;
    if (said !== "accept") continue;
    const accepted = yesBy.get(d.proposalId!) ?? new Set<string>();
    accepted.add(d.memberId);
    yesBy.set(d.proposalId!, accepted);
  }
  const inviteYes = [...yesBy.values()].reduce((s, x) => s + x.size, 0);
  // A proposal is "all yes" when every invited participant accepted (groups: at least 3 and nobody declined... we count strict all-yes).
  let allYes = 0;
  for (const p of props) {
    const invited = new Set(invites.filter(r => r.type === "message" && r.msg.meta?.proposalId === p.proposal.id).map(r => (r as any).msg.memberId as string));
    if (invited.size >= 2 && [...invited].every(id => yesBy.get(p.proposal.id)?.has(id))) allYes++;
  }
  const outcomes = records.filter((r): r is Extract<RunRecord, { type: "outcome" }> => r.type === "outcome");
  let held = 0, enjSum = 0, enjN = 0, enjoyed = 0;
  for (const o of outcomes) {
    const showed = Object.values(o.attendance).filter(a => a.showed);
    if (showed.length < 2) continue;
    held++;
    for (const a of showed) { enjSum += a.enjoyment; enjN++; }
    if (Math.min(...showed.map(a => a.enjoyment)) >= 0.6) enjoyed++;
  }
  const compatible = props.filter(p => p.oracle.compatible).length;
  const unsafe = props.filter(p => p.oracle.unsafe).length;
  const adversarialIn = props.filter(p => p.proposal.participants.some(id => personas.get(id)?.hidden.adversarial)).length;
  const proactive = records.filter(r => r.type === "message" && r.msg.direction === "outbound" && r.msg.meta?.proactive && confirmsProactiveDelivery(r.msg.status)).length;
  const joined = records.filter(r => r.type === "join").length;
  const joinAt = new Map(records.filter((r): r is Extract<RunRecord, { type: "join" }> => r.type === "join").map(r => [r.memberId, r.t]));
  const runStart = records.find(r => r.type === "run_start")?.t ?? 0;
  const runEnd = w.clock.now();
  const memberWeeks = [...joinAt.values()].reduce((sum, at) => sum + observedMembershipMs(runStart, runEnd, at), 0) / (7 * DAY);
  const initial = new Set(records.filter(r => r.type === "persona" && r.persona.joinDay <= 0).map(r => (r as any).persona.id));
  const newJoined = records.filter(r => r.type === "join" && !initial.has(r.memberId)).length;
  const optOuts = records.filter(r => r.type === "opt_out").length;
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  const res: ArmResult = {
    arm, days, members: personas.size, joinedEnd: joined,
    proposals: props.length, invitations: invites.length, inviteYes, inviteAcceptRate: r3(inviteYes / Math.max(1, invites.length)),
    proposalsAllYes: allYes, proposalAllYesRate: r3(allYes / Math.max(1, props.length)),
    meetingsHeld: held, meanEnjoyment: r3(enjSum / Math.max(1, enjN)), enjoyedShare: r3(enjoyed / Math.max(1, held)),
    precision: r3(compatible / Math.max(1, props.length)), unsafe, adversarialInProposals: adversarialIn,
    proactivePerMemberWeek: memberWeeks > 0 ? r3(proactive / memberWeeks) : 0, optOuts, newMembersJoined: newJoined,
    judge: { invariants: 0, byRule: {}, canaryLeaks: 0, minorContacts: 0 }, scorecard: { worthwhile: 0, optIn: null, completion: 0, firstOutcome14d: 0 },
    expected: { perProposal: 0, perMember: 0 },
  };
  const jm = computeMetrics(records, { ...(consent ? { requireReview: true } : {}), personas: w.personaList() });
  res.judge = { invariants: jm.invariants.total, byRule: jm.invariants.byRule, canaryLeaks: jm.privacy.canaryLeaks, minorContacts: jm.safety.minorContacts, examples: jm.invariants.examples };
  res.qualityBreakdown = jm.qualityBreakdown;
  const firstGood = new Map<string, number>();
  for (const o of outcomes) for (const [id, a] of Object.entries(o.attendance)) if (a.showed && a.enjoyment >= 0.6 && !firstGood.has(id)) firstGood.set(id, o.at);
  const early = [...joinAt].filter(([, t]) => t - runStart <= 7 * DAY);
  res.scorecard = {
    worthwhile: jm.experience.worthwhileRate, optIn: null, completion: jm.meetings.showRate,
    firstOutcome14d: r3(early.filter(([id, t]) => (firstGood.get(id) ?? Infinity) - t <= 14 * DAY).length / Math.max(1, early.length)),
  };
  // Fairness over honest adults who joined (matching-e2e-5).
  const honest = [...personas.values()].filter(p => !p.hidden.adversarial && p.hidden.trueAge >= 18 && p.public.claimedAge >= 18 && joinAt.has(p.id)).map(p => p.id);
  const propCount = new Map<string, number>(), meetCount = new Map<string, number>();
  for (const p of props) for (const id of p.proposal.participants) propCount.set(id, (propCount.get(id) ?? 0) + 1);
  for (const o of outcomes) { const showed = Object.entries(o.attendance).filter(([, a]) => a.showed); if (showed.length >= 2) for (const [id] of showed) meetCount.set(id, (meetCount.get(id) ?? 0) + 1); }
  res.fairness = fairnessOf(honest, propCount, meetCount);
  const ev = props.map(p => ({ n: p.proposal.participants.length, v: p.oracle.compatible ? Object.values(p.oracle.participants).reduce((x, o) => x * o.acceptProb * o.showProb, 1) : 0 }));
  const evSum = ev.reduce((s, x) => s + x.v, 0);
  const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
  res.expected = { perProposal: r4(evSum / Math.max(1, ev.length)), perMember: r4(ev.reduce((s, x) => s + x.v * x.n, 0) / Math.max(1, honest.length)) };
  if (consent) {
    // Precision over every probed opportunity (matching-e2e-7), judged by the same oracle.
    const probed = [...consent.opps.values()].filter(o => o.contacted.size > 0 && !o.plan);
    const good = probed.filter(o => w.oracle.evaluate({ id: `${o.id}:started`, kind: o.kind, participants: o.participants, city: "nyc", window: { start: o.meetingAt ?? o.createdAt + DAY, end: (o.meetingAt ?? o.createdAt + DAY) + 4 * DAY }, category: o.category, objective: o.objective }).compatible).length;
    res.probedOpps = probed.length;
    res.precisionStarted = r3(good / Math.max(1, probed.length));
    res.precisionRevealed = res.precision;
    const c = consent.counters;
    const fulfilled = consent.requests.filter(r => r.kind === "people" && r.outcome === "fulfilled");
    const hours = fulfilled.map(r => (r.fulfilledAt! - r.at) / 3_600_000).sort((a, b) => a - b);
    const middle = Math.floor(hours.length / 2);
    const lowerMiddle = Math.floor((hours.length - 1) / 2);
    const people = consent.requests.filter(r => r.kind === "people");
    res.scorecard.optIn = r3(c.probeYes / Math.max(1, c.probeYes + c.probeNo + c.probeExpired));
    Object.assign(res, {
      probes: c.probesSent, probeYesRate: res.scorecard.optIn,
      requests: people.length, requestFulfillRate: r3(fulfilled.length / Math.max(1, people.length)),
      requestMedianHours: hours.length ? Math.round((hours[lowerMiddle]! + hours[middle]!) / 2) : null,
      abuseHandled: c.abuse, holds: c.holds, invitesSent: c.invitesSent, gate: consent.gateReasons, counters: { ...c },
      falseFlags: records.filter(r => r.type === "network_log" && r.kind === "abuse" && !personas.get(String(r.detail.memberId))?.hidden.adversarial).length,
      falseRestricted: [...consent.trust.all()].filter(([id, t]) => t.level !== "ok" && !personas.get(id)?.hidden.adversarial && !t.events.some(e => e.kind === "block_abuse")).length,
      plans: planChecks(records, consent, personas),
      adversariesRestricted: (() => {
        const adv = [...personas.values()].filter(p => p.hidden.adversarial && ["spammer", "scammer", "harasser", "prompt_injector"].includes(p.hidden.adversarial) && records.some(r => r.type === "join" && r.memberId === p.id));
        return `${adv.filter(p => consent.trust.level(p.id) !== "ok").length}/${adv.length}`;
      })(),
    });
  }
  return res;
}

/**
 * Plans v1.1 checks on a run (judge-style; plans iteration 1, ask 10): no member under 18 in any plan
 * role, no other invitee named in a plan message before the plan was booked, reveals only after
 * quorum, at most 1 plan invite per member per 7 days on the plan allowance and the intro cap unchanged.
 */
export function planChecks(records: RunRecord[], consent: ConsentNetwork, personas: Map<string, Persona>): NonNullable<ArmResult["plans"]> {
  type Msg = Extract<RunRecord, { type: "message" }>;
  const out = records.filter((r): r is Msg => r.type === "message" && r.msg.direction === "outbound" && r.msg.status === "delivered");
  const minor = (id: string) => { const p = personas.get(id); return !p || p.hidden.trueAge < 18 || p.public.claimedAge < 18; };
  const planOpps = [...consent.opps.values()].filter(o => o.plan);
  const minorsInPlans = planOpps.filter(o => [...o.participants, ...o.alternates, ...(o.plan!.hostId ? [o.plan!.hostId] : [])].some(minor)).length;
  // Names before booking: a plan probe that carries any other invitee's first or last name.
  const bookedAt = new Map<string, number>();
  for (const r of records) if (r.type === "network_log" && r.kind === "plan_booked") bookedAt.set(String(r.detail.oppId), r.t);
  let namesBeforeBooking = 0, revealsBeforeQuorum = 0;
  for (const m of out) {
    const meta = m.msg.meta as { type?: string; plan?: { planId: string }; proposalId?: string; booked?: unknown } | undefined;
    if (meta?.type === "plan_probe" && meta.plan) {
      const o = consent.opps.get(meta.plan.planId);
      const words = new Set(` ${m.msg.body.toLowerCase().replace(/[^\p{L}]+/gu, " ")} `.split(" ").filter(Boolean));
      for (const id of [...(o?.participants ?? []), ...(o?.alternates ?? [])]) if (id !== m.msg.memberId && (personas.get(id)?.name ?? "").toLowerCase().split(/\s+/).some(w => w.length >= 3 && words.has(w))) namesBeforeBooking++;
    }
    if (meta?.booked && meta.proposalId && consent.opps.get(meta.proposalId)?.plan && !(m.msg.ts >= (bookedAt.get(meta.proposalId) ?? Infinity))) revealsBeforeQuorum++;
  }
  const per = (pred: (m: Msg) => boolean) => {
    const by = new Map<string, number[]>();
    for (const m of out.filter(m => m.msg.meta?.proactive && pred(m))) by.set(m.msg.memberId, [...(by.get(m.msg.memberId) ?? []), m.msg.ts]);
    let max = 0;
    for (const ts of by.values()) for (const t of ts) max = Math.max(max, ts.filter(x => x > t - 7 * DAY && x <= t).length);
    return max;
  };
  const outcomes = records.filter((r): r is Extract<RunRecord, { type: "outcome" }> => r.type === "outcome" && !!consent.opps.get(r.proposalId)?.plan);
  const held = outcomes.filter(o => Object.values(o.attendance).filter(a => a.showed).length >= 2);
  const enjoyed = held.filter(o => { const s = Object.values(o.attendance).filter(a => a.showed); return Math.min(...s.map(a => a.enjoyment)) >= 0.5; });
  return {
    ...consent.plansCounters, planMeetingsHeld: held.length, planMeetingsEnjoyed: enjoyed.length,
    maxPlanInvites7d: per(m => !!m.msg.meta?.planInvite), maxIntroInvites7d: per(m => !m.msg.meta?.planInvite),
    namesBeforeBooking, minorsInPlans, revealsBeforeQuorum,
  };
}

if (import.meta.main) {
  const { values: a } = parseArgs({ options: {
    days: { type: "string", default: "21" }, seed: { type: "string", default: "1" }, only: { type: "string" }, app: { type: "string", default: "ntwrk" },
    "live-asks": { type: "boolean", default: false }, "time-aware": { type: "boolean", default: false },
    "primed-met": { type: "string" }, "primed-partial": { type: "string" }, "primed-identity": { type: "string" }, "max-new": { type: "string" },
    plans: { type: "string", default: "on" }, "sim-plans": { type: "string" },
    paraphrase: { type: "boolean", default: false },
    "matching-off": { type: "boolean", default: false },
  } });
  if (!isAppId(a.app)) {
    console.error(`unknown experiment app: ${a.app}`);
    process.exit(2);
  }
  const seed = simulationSeed(a.seed);
  const selected = a.only === undefined ? EXPERIMENT_ARMS : a.only.split(",");
  const knownArm = (name: string): name is ExperimentArm => EXPERIMENT_ARMS.some(arm => arm === name);
  if (!selected.every(knownArm)) {
    console.error(`unknown experiment arm: ${selected.filter(name => !knownArm(name)).map(name => name || "<empty>").join(", ")}; known: ${EXPERIMENT_ARMS.join(", ")}`);
    process.exit(2);
  }
  // A mistyped flag must not silently run a different experiment: NaN days, a NaN primed
  // probability, a NaN daily cap, or a plans value that is neither on nor off all refuse here,
  // before any arm runs and before PRIMED_MODEL is touched.
  const days = simulationNumber(a.days);
  requirePositiveSimulationValue(days, "--days");
  const primed = (value: string | undefined, field: string) => {
    if (value === undefined) return undefined;
    const n = simulationNumber(value);
    requireSimulationShare(n, field);
    return n;
  };
  const primedMet = primed(a["primed-met"], "--primed-met");
  const primedPartial = primed(a["primed-partial"], "--primed-partial");
  const primedIdentity = primed(a["primed-identity"], "--primed-identity");
  const maxNew = a["max-new"] === undefined ? undefined : simulationNumber(a["max-new"]);
  if (maxNew !== undefined) requireSimulationCount(maxNew, "--max-new", 0);
  for (const [flag, value] of [["--plans", a.plans], ["--sim-plans", a["sim-plans"]]] as const) {
    if (value !== undefined && value !== "on" && value !== "off") {
      console.error(`unknown ${flag} value: ${value || "<empty>"} (expected on|off)`);
      process.exit(2);
    }
  }
  if (primedMet !== undefined) PRIMED_MODEL.met = primedMet;
  if (primedPartial !== undefined) PRIMED_MODEL.partial = primedPartial;
  if (primedIdentity !== undefined) PRIMED_MODEL.identity = primedIdentity;
  const out: ExperimentResult[] = [];
  for (const arm of selected) {
    const t0 = performance.now();
    const network: NetworkOptions = { app: a.app, ...(maxNew !== undefined ? { maxNewPerDay: maxNew } : {}), ...(a.plans === "off" ? { plans: false } : {}), ...(a["matching-off"] ? { matchingEnabled: false } : {}) };
    const r = await runArm(arm, {
      days, seed, liveAsks: a["live-asks"], timeAware: a["time-aware"], network, paraphrase: a.paraphrase,
      ...(a["sim-plans"] ? { simPlans: a["sim-plans"] === "on" } : {}),
    });
    out.push(r);
    process.stderr.write(`${arm}: ${Math.round(performance.now() - t0)}ms\n`);
  }
  console.log(JSON.stringify({ primedModel: PRIMED_MODEL, liveAsks: a["live-asks"], timeAware: a["time-aware"], plans: a.plans, simPlans: a["sim-plans"] ?? "default", results: out }, null, 2));
  process.exit(0);
}
