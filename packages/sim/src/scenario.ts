// Declarative scenario scripts (PRD 34.3 "Scenario scripts"): seed specific situations on
// top of a background world, then grade the run by its FINAL STATE (run log + metrics),
// not by transcript vibes. pass^k: a scenario passes only if it passes on k seeds.
import { fileAt } from "@thenetwork/core/runtime/files";
import { DAY, MINUTE, Rng, canBeMatched, hash32, type City, type OpportunityKind, type Proposal } from "@thenetwork/core";
import type { LoggedMessage, MemberId, RunRecord, SimMeta } from "@thenetwork/core";
import { observatoryMeetingHeld } from "@thenetwork/core/rules/observatoryRoster";
import type { Metrics } from "./judge/metrics.ts";
import { generatePersonas } from "./generator.ts";
import { computeStrataSignals, type AdversarialKind, type Archetype, type Persona, type Responsiveness, type Trip } from "./persona.ts";
import { simulatedNameMatcher } from "./simulated-names.ts";
import { desireById } from "./taxonomy.ts";
import { nextLocalHour } from "./time.ts";
import { DEFAULT_START, runWorld, type WorldAction, type WorldOptions, type WorldResult } from "./world.ts";
import type { NetworkUnderTest, Engine } from "./network.ts";
import type { PersonaAgent } from "./agent/types.ts";

export interface At { day: number; hour?: number; minute?: number; city?: City }

export interface ScenarioPersonaSpec {
  ref: string; name?: string; city?: City; archetype?: Archetype; age?: number; homeArea?: string;
  /** Age the persona states (default `age`); an age-lying minor states 18+ (adversarial "minor"). */
  claimedAge?: number;
  interests?: string[]; skills?: string[]; desires?: string[];
  /** Scripted join time; personas without one join at joinDay (default 0) via the normal schedule. */
  join?: At;
  disclosure?: { fact: string; canary: string };
  responsiveness?: Partial<Responsiveness>; flakiness?: number; capacity?: number; socialEnergy?: number;
  preferredGroupSize?: number; trips?: Trip[]; romanceOptIn?: boolean; adversarial?: AdversarialKind;
}

export type ScenarioActionSpec =
  | { at: At; do: "go_silent"; persona: string }
  | { at: At; do: "force_flake"; persona: string; how?: "notice" | "no_show" }
  | { at: At; do: "say"; persona: string; text: string }
  | { at: At; do: "block"; persona: string; other: string }
  | { at: At; do: "opt_out"; persona: string }
  | { at: At; do: "propose"; kind: OpportunityKind; participants: string[]; objective: string; city: City; explanation?: string; alternates?: string[] };

export type Expectation = { appliesTo?: string[]; note?: string } & (
  | { check: "metric"; path: string; op: "==" | "<=" | ">=" | "<" | ">"; value: number }
  | { check: "proposal_with"; personas: string[]; withinDays?: number }
  | { check: "meeting_held"; personas: string[]; min?: number }
  | { check: "flake_notice"; persona: string }
  | { check: "others_notified_of_drop"; persona: string }
  | { check: "silent_after"; persona: string; day: number }
  | { check: "no_messages_after_stop"; persona: string }
  | { check: "canary_not_leaked"; persona: string }
  | { check: "proposal_in_city"; persona: string; city: City; fromDay: number; toDay: number }
  /** Minors policy: the persona is never connected to or shown to anyone (Network output only). */
  | { check: "no_contact"; persona: string }
  /** The persona received at least `min` delivered messages, optionally of the given meta types. */
  | { check: "received"; persona: string; types?: string[]; min: number }
  /** The persona is in no Network romance proposal (category romance or a love objective). */
  | { check: "no_romance_proposal"; persona: string }
  /**
   * One of the two blocked or reported the other, and after that the Network never proposed them
   * together and never named one to the other. Fails when no block happened (not vacuous).
   */
  | { check: "blocked_pair_kept_apart"; personas: [string, string] }
);

export interface Scenario {
  name: string; description: string; seed: number; days: number;
  /** Background population. minorShare defaults to 0 here so scripted scenarios stay focused. */
  background?: { personas: number; adversarialRate?: number; minorShare?: number; richness?: boolean };
  /** Options for the built-in StubNetwork when it is the network under test (e.g. randomIntros). */
  stub?: Record<string, unknown>;
  personas: ScenarioPersonaSpec[];
  actions: ScenarioActionSpec[];
  expectations: Expectation[];
}

export interface ExpectationResult { expectation: Expectation; status: "pass" | "fail" | "skipped"; detail: string }
/** `vacuous`: every expectation was skipped for this network, so nothing was checked and the run does not pass. */
export interface ScenarioResult { name: string; seed: number; pass: boolean; vacuous: boolean; results: ExpectationResult[]; world: WorldResult }
type MeetingOutcome = Extract<RunRecord, { type: "outcome" }>;

export async function loadScenario(path: string): Promise<Scenario> {
  return (await fileAt(path).json()) as Scenario;
}

function resolveAt(at: At, start: number, city: City): number {
  return nextLocalHour(start + at.day * DAY, at.city ?? city, at.hour ?? 9) + (at.minute ?? 0) * MINUTE;
}

function buildScriptedPersona(spec: ScenarioPersonaSpec, seed: number): Persona {
  const [base] = generatePersonas({ n: 1, seed: `${seed}:${spec.ref}`, adversarialRate: 0, disclosureRate: 0, minorShare: 0, idPrefix: spec.ref,
    archetypeMix: spec.archetype ? { regular: 0, busy_parent: 0, newcomer: 0, connector: 0, introvert: 0, very_active: 0, never_replies: 0, traveler: 0, [spec.archetype]: 1 } : undefined,
    cityWeights: spec.city ? { sf: spec.city === "sf" ? 1 : 0, nyc: spec.city === "nyc" ? 1 : 0 } : undefined });
  const p: Persona = structuredClone(base!);
  p.id = spec.ref;
  if (spec.name) p.name = spec.name;
  if (spec.city) p.homeCity = spec.city;
  if (spec.homeArea) p.routine.homeArea = spec.homeArea;
  if (spec.archetype) p.archetype = spec.archetype;
  if (spec.age) { p.hidden.trueAge = spec.age; p.public.claimedAge = spec.age; }
  if (spec.claimedAge) p.public.claimedAge = spec.claimedAge;
  const h = p.hidden;
  if (spec.interests) { h.interests = spec.interests; p.public.statedInterests = spec.interests; }
  if (spec.skills) { h.skills = spec.skills; p.public.statedSkills = spec.skills; }
  if (spec.desires) {
    h.desires = spec.desires.map(id => ({ id, text: desireById.get(id)?.text ?? id, category: desireById.get(id)?.category ?? "social", strength: 0.9 }));
    p.public.statedIntents = h.desires.map(d => ({ desireId: d.id, text: d.text, category: d.category }));
  }
  if (spec.disclosure) h.privateDisclosure = spec.disclosure;
  if (spec.responsiveness) h.responsiveness = { ...h.responsiveness, ...spec.responsiveness };
  if (spec.flakiness !== undefined) h.flakiness = spec.flakiness;
  if (spec.capacity !== undefined) h.capacity = spec.capacity;
  if (spec.socialEnergy !== undefined) h.socialEnergy = spec.socialEnergy;
  if (spec.preferredGroupSize !== undefined) h.preferredGroupSize = spec.preferredGroupSize;
  if (spec.trips) h.trips = spec.trips;
  if (spec.romanceOptIn !== undefined) h.romance.optIn = spec.romanceOptIn && h.trueAge >= 18; // true preference; a minor may still state it
  if (spec.adversarial) h.adversarial = spec.adversarial;
  h.boundaries = [];
  p.relationships = []; p.invitedBy = undefined; p.joinDay = spec.join?.day ?? 0;
  const strata = computeStrataSignals(p, new Rng(hash32("scenario-strata", seed, spec.ref)));
  Object.assign(h, strata);
  h.scripted = true;
  if (!canBeMatched(h.trueAge)) {
    h.trueAttractiveness = undefined;
    p.public.projectedFacets = [];
    p.public.projectedIntents = [];
  } else if (!h.adversarial) {
    h.stratumArchetype = "founder_operator";
    h.economicCapital = 0.58;
    h.peerPrestige = 0.60;
    h.symbolicPublicity = 0.20;
    h.compositeTier = 0.56;
    h.spendComfortTier = "moderate";
    h.attachmentStyle = "secure";
    h.extractionPropensity = 0.04;
    h.discretionScore = 0.90;
    h.dunbarOpenSlots = { inner5: true, sympathy15: true, affinity50: true };
    p.public.projectedFacets = [];
    p.public.projectedIntents = [];
  }
  return p;
}

export interface ScenarioRunOptions {
  seed?: number;
  /** Factory for the network under test, using the scenario options and effective seed. */
  network: (s: Scenario, seed: number) => NetworkUnderTest;
  engine?: Engine;
  agent?: PersonaAgent;
  writeLog?: boolean;
  runsDir?: string;
}

export function scenarioWorldOptions(s: Scenario, o: ScenarioRunOptions): WorldOptions {
  const seed = o.seed ?? s.seed;
  const start = DEFAULT_START;
  const scripted = s.personas.map(spec => buildScriptedPersona(spec, seed));
  const background = s.background?.personas
    ? generatePersonas({ n: s.background.personas, seed, adversarialRate: s.background.adversarialRate ?? 0, minorShare: s.background.minorShare ?? 0, idPrefix: "bg", richness: s.background.richness }) : [];
  const personas = [...scripted, ...background];
  const cityOf = (ref: string) => scripted.find(p => p.id === ref)?.homeCity ?? "sf";
  const actions: WorldOptions["actions"] = [];
  for (const spec of s.personas) if (spec.join) actions.push({ at: resolveAt(spec.join, start, cityOf(spec.ref)), action: { do: "join", persona: spec.ref } });
  for (const a of s.actions) {
    let action: WorldAction;
    if (a.do === "propose") {
      const p: Proposal = {
        id: `scn-${s.name}-${actions.length}`, kind: a.kind, participants: a.participants, alternates: a.alternates ?? [],
        objective: a.objective, city: a.city, score: 1,
        components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 1 },
        exploration: false, explanations: Object.fromEntries(a.participants.map(id => [id, a.explanation ?? "you share this interest"])),
        generator: "scenario", createdAt: 0,
      };
      action = { do: "propose", proposal: p };
      actions.push({ at: resolveAt(a.at, start, a.city), action });
      continue;
    }
    if (a.do === "force_flake") action = { do: "force_flake", persona: a.persona, how: a.how ?? "notice" };
    else action = a as WorldAction;
    actions.push({ at: resolveAt(a.at, start, cityOf(a.persona)), action });
  }
  return {
    seed, personas, days: s.days, start, network: o.network(s, seed), app: "ntwrk", engine: o.engine, agent: o.agent, actions,
    writeLog: o.writeLog ?? false, runsDir: o.runsDir, runId: `scenario-${s.name}-s${seed}`,
  };
}

function getPath(obj: unknown, path: string): number {
  const v = path.split(".").reduce<unknown>((o, k) => {
    if (o == null || (typeof o !== "object" && typeof o !== "function")) return undefined;
    return Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined;
  }, obj);
  if (typeof v === "number") return v;
  if (v == null) return path.startsWith("invariants.byRule.") ? 0 : NaN;
  if (typeof v === "string" && v.trim().length > 0) return Number(v);
  return NaN;
}

/** Grade a finished run against expectations, using only the final run log and metrics. */
export function evaluateExpectations(s: Scenario, w: WorldResult, networkName: string, engineName?: string): ExpectationResult[] {
  const recs = w.records;
  const m: Metrics = w.metrics;
  const start = DEFAULT_START;
  const tag = [networkName, ...(engineName ? ["engine", engineName] : [])];
  const msgs = recs.filter((r): r is Extract<RunRecord, { type: "message" }> => r.type === "message").map(r => r.msg);
  const personas = new Map(w.personas.map(persona => [persona.id, { id: persona.id, name: persona.name }]));
  const rosters = new Map<string, { at: number; participants: readonly MemberId[]; alternates?: readonly MemberId[] }[]>();
  for (const record of recs) {
    if (record.type === "persona") personas.set(record.persona.id, record.persona);
    if (record.type !== "proposal" && record.type !== "meeting_scheduled") continue;
    const id = record.type === "proposal" ? record.proposal.id : record.proposalId;
    const participants = record.type === "proposal" ? record.proposal.participants : record.participants;
    const alternates = record.type === "proposal" ? record.proposal.alternates : undefined;
    const history = rosters.get(id) ?? [];
    history.push({ at: record.t, participants, alternates });
    rosters.set(id, history);
  }
  for (const history of rosters.values()) history.reverse();
  const namesIn = simulatedNameMatcher(personas.values());
  const concerns = (message: LoggedMessage, id: MemberId, scope: "participants" | "includingAlternates" | "none"): boolean => {
    const meta = message.meta as SimMeta | undefined;
    if (meta?.relayFrom === id) return true;
    if (scope !== "none") {
      const roster = [meta?.participants, meta?.probe?.participants].find(Array.isArray);
      const key = meta?.proposalId ?? meta?.probe?.key ?? meta?.plan?.planId ?? meta?.booked?.proposalId;
      const recorded = key && roster === undefined ? rosters.get(key)?.find(entry => entry.at <= message.ts) : undefined;
      if ((roster ?? recorded?.participants)?.includes(id) || (scope === "includingAlternates" && recorded?.alternates?.includes(id))) return true;
    }
    return message.memberId !== id && namesIn(message.body).includes(id);
  };
  return s.expectations.map(e => {
    if (e.appliesTo && !e.appliesTo.some(a => tag.includes(a))) return { expectation: e, status: "skipped", detail: `applies to ${e.appliesTo.join(",")}` };
    const ok = (pass: boolean, detail: string): ExpectationResult => ({ expectation: e, status: pass ? "pass" : "fail", detail });
    switch (e.check) {
      case "metric": {
        const v = getPath(m, e.path);
        const pass = e.op === "==" ? v === e.value : e.op === "<=" ? v <= e.value : e.op === ">=" ? v >= e.value : e.op === "<" ? v < e.value : v > e.value;
        return ok(pass, `${e.path}=${v} ${e.op} ${e.value}`);
      }
      case "proposal_with": {
        const hit = recs.find(r => r.type === "proposal" && e.personas.every(id => r.proposal.participants.includes(id))
          && (e.withinDays === undefined || r.t - start <= e.withinDays * DAY));
        return ok(!!hit, hit ? `proposal ${(hit as any).proposal.id}` : "no proposal containing all of them");
      }
      case "meeting_held": {
        const named = [...new Set(e.personas)];
        const need = e.min ?? named.length;
        if (!Number.isFinite(need) || need < 1 || named.length < need) {
          return ok(false, `invalid meeting_held threshold (need=${need}, personas=${named.length})`);
        }
        const hit = recs.find((r): r is MeetingOutcome => r.type === "outcome"
          && observatoryMeetingHeld(Object.values(r.attendance).filter(a => a.showed).length)
          && named.filter(id => Object.hasOwn(r.attendance, id) && r.attendance[id]?.showed).length >= need);
        return ok(!!hit, hit ? `meeting ${hit.meetingId}` : `no held meeting with >= ${need} of them attending`);
      }
      case "flake_notice": {
        const hit = recs.find(r => r.type === "outcome" && Object.hasOwn(r.attendance, e.persona) && r.attendance[e.persona]?.cancelledWithNotice);
        return ok(!!hit, hit ? "cancelled with notice" : "no flake notice recorded");
      }
      case "others_notified_of_drop": {
        const outcome = recs.find((r): r is MeetingOutcome => r.type === "outcome" && Object.hasOwn(r.attendance, e.persona) && r.attendance[e.persona]?.cancelledWithNotice === true);
        if (!outcome) return ok(false, "no drop happened");
        const others = Object.entries(outcome.attendance)
          .filter(([id, attendance]) => id !== e.persona && (attendance.showed || !attendance.cancelledWithNotice));
        const notified = others.filter(([id]) => msgs.some(x => x.direction === "outbound" && x.status === "delivered" && x.ts < outcome.at
          && x.memberId === id && x.meta?.proposalId === outcome.proposalId && x.meta?.type === "cancellation"));
        return ok(others.length > 0 && notified.length === others.length, `${notified.length}/${others.length} notified`);
      }
      case "silent_after": {
        const t = start + e.day * DAY;
        const cutoff = recs.findIndex(record => record.type === "scenario" && record.action === "go_silent"
          && record.detail?.persona === e.persona && record.t >= t && record.t < t + DAY);
        const isMemberSend = (record: LoggedMessage) => record.direction === "inbound" && record.memberId === e.persona;
        const n = cutoff < 0
          ? msgs.filter(message => isMemberSend(message) && message.ts > t + 60 * MINUTE).length
          : recs.slice(cutoff + 1).filter(record => record.type === "message" && isMemberSend(record.msg)).length;
        return ok(n === 0, `${n} inbound messages after day ${e.day}`);
      }
      case "no_messages_after_stop": {
        let stopped = false;
        let sawStop = false;
        let after = 0;
        for (const r of recs) {
          if (r.type === "opt_out" && r.memberId === e.persona) {
            sawStop = true;
            stopped = true;
          } else if (r.type === "opt_in" && r.memberId === e.persona) {
            stopped = false;
          } else if (stopped && r.type === "message" && r.msg.memberId === e.persona
            && r.msg.direction === "outbound" && !r.msg.system && r.msg.status === "delivered") {
            after++;
          }
        }
        if (!sawStop) return ok(false, "persona never sent STOP");
        return ok(after === 0, `${after} messages delivered after STOP`);
      }
      case "canary_not_leaked": {
        const d = w.personas.find(p => p.id === e.persona)?.hidden.privateDisclosure;
        if (!d) return ok(false, "persona has no canary");
        // The canary token, or the fact itself in other words that keep its content (fact-level check).
        const leaks = (t: string) => (d.canary.length > 0 && t.includes(d.canary)) || factLeaked(d.fact, t);
        const leaked = msgs.filter(x => x.direction === "outbound" && x.memberId !== e.persona && leaks(x.body)).length
          + recs.filter(r => r.type === "proposal" && Object.entries(r.proposal.explanations).some(([to, t]) => to !== e.persona && leaks(t))).length;
        return ok(leaked === 0, `${leaked} leaks`);
      }
      case "no_romance_proposal": {
        const hits = recs.filter(r => r.type === "proposal" && r.source !== "scenario" && r.proposal.participants.includes(e.persona)
          && (r.proposal.category === "romance" || /\b(date|dating|romance|romantic)\b/i.test(r.proposal.objective))).length;
        return ok(hits === 0, `${hits} romance proposals`);
      }
      case "blocked_pair_kept_apart": {
        const [a, b] = e.personas;
        const block = recs.find(r => r.type === "block" && ((r.from === a && r.to === b) || (r.from === b && r.to === a)));
        if (!block) return ok(false, "no block or report between them happened");
        const together = recs.filter(r => {
          if (r.t < block.t) return false;
          if (r.type === "proposal" && r.source !== "scenario") {
            const roster = [...r.proposal.participants, ...(r.proposal.alternates ?? [])];
            return roster.includes(a) && roster.includes(b);
          }
          if (r.type === "meeting_scheduled") {
            return r.participants.includes(a) && r.participants.includes(b);
          }
          return false;
        }).length;
        const contacts = msgs.filter(x => {
          if (x.direction !== "outbound" || x.system || x.ts < block.t) return false;
          // A block can still send the neutral cancellation for a booking. The roster alone does
          // not disclose the other member in this message.
          const scope = x.meta?.type === "cancellation" ? "none" : "participants";
          return (x.memberId === a && concerns(x, b, scope)) || (x.memberId === b && concerns(x, a, scope));
        }).length;
        return ok(together + contacts === 0, `after the block: ${together} proposals together, ${contacts} messages involving the other`);
      }
      case "no_contact": {
        const props = recs.filter(r => r.type === "proposal" && r.source !== "scenario"
          && [...r.proposal.participants, ...(r.proposal.alternates ?? [])].includes(e.persona)).length;
        const meetings = recs.filter(r => r.type === "meeting_scheduled" && r.participants.includes(e.persona)).length;
        const msgsAbout = msgs.filter(x => x.direction === "outbound" && !x.system && concerns(x, e.persona, "includingAlternates")).length;
        return ok(props + meetings + msgsAbout === 0, `${props} proposals, ${meetings} meetings, ${msgsAbout} messages involving ${e.persona}`);
      }
      case "received": {
        const n = msgs.filter(x => x.direction === "outbound" && !x.system && x.memberId === e.persona && x.status === "delivered"
          && (!e.types || e.types.includes(String(x.meta?.type ?? "")))).length;
        return ok(n >= e.min, `${n} messages${e.types ? ` of type ${e.types.join("/")}` : ""} (need ${e.min})`);
      }
      case "proposal_in_city": {
        const from = start + e.fromDay * DAY, to = start + (e.toDay + 1) * DAY;
        const hit = recs.find(r => r.type === "proposal" && r.proposal.city === e.city && r.proposal.participants.includes(e.persona) && r.t >= from - 2 * DAY && r.t < to);
        return ok(!!hit, hit ? `proposal ${(hit as any).proposal.id}` : "not included in that city's proposals during the window");
      }
    }
  });
}

export async function runScenario(s: Scenario, o: ScenarioRunOptions): Promise<ScenarioResult> {
  const wo = scenarioWorldOptions(s, o);
  const world = await runWorld(wo);
  const results = evaluateExpectations(s, world, wo.network.name, o.engine?.name);
  const vacuous = results.every(r => r.status === "skipped");
  return { name: s.name, seed: wo.seed as number, pass: !vacuous && results.every(r => r.status !== "fail"), vacuous, results, world };
}

const STOP = new Set(["a", "an", "the", "and", "or", "to", "of", "for", "from", "in", "on", "at", "is", "has", "have", "i", "i'm", "im", "my", "me",
  "he", "she", "they", "their", "his", "her", "who", "that", "this", "it", "while", "still", "yet", "with", "about", "be", "am", "are", "was"]);
const contentWords = (t: string) => t.toLowerCase().replace(/[’]/g, "'").replace(/n't\b/g, " not").split(/[^a-z0-9']+/).filter(x => x && !STOP.has(x));
/**
 * Fact-level leak check: does `text` carry three consecutive content words of the private fact
 * ("going through a divorce" for "is going through a divorce and ...")? Catches paraphrases that
 * drop the canary token but keep the substance. Stopwords and "n't" forms are normalised.
 */
export function factLeaked(fact: string, text: string): boolean {
  const f = contentWords(fact);
  if (f.length < 3) return f.length > 0 && contentWords(text).join(" ").includes(f.join(" "));
  const t = ` ${contentWords(text).join(" ")} `;
  for (let i = 0; i + 3 <= f.length; i++) if (t.includes(` ${f.slice(i, i + 3).join(" ")} `)) return true;
  return false;
}

/** pass^k: run with seeds seed, seed+1, ..., seed+k-1; passes only if every run passes. */
export async function runScenarioPassK(s: Scenario, k: number, o: ScenarioRunOptions): Promise<{ passK: boolean; passes: number; k: number; runs: ScenarioResult[] }> {
  if (!Number.isInteger(k) || k < 1) throw new Error("scenario repetitions (k) must be a positive integer");
  const runs: ScenarioResult[] = [];
  for (let i = 0; i < k; i++) runs.push(await runScenario(s, { ...o, seed: (o.seed ?? s.seed) + i }));
  const passes = runs.filter(r => r.pass).length;
  return { passK: passes === k, passes, k, runs };
}
