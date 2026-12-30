import { isDeepStrictEqual } from "node:util";
import { DAY, HOUR, localParts, type MemberId, type RunRecord } from "../../core/src/index.ts";
import { Mini } from "../../network/test/mini.ts";
import { planFromInput, loveProfiles, LOVE_ASK_QUESTIONS, LOVE_ONBOARD_QUESTIONS } from "../../engine/src/packs/love/index.ts";
import { findLeaks } from "../../core/src/guard.ts";
import { computeMetrics } from "../src/judge/metrics.ts";
import { PolicyPersonaAgent, World, generatePersonas, type Persona } from "../src/index.ts";
import type { AgentReply, Initiative, PersonaAgent, PersonaContext } from "../src/agent/types.ts";
import type { SimMessage } from "../src/channel.ts";
import type { InboundMessage, NetworkContext, NetworkUnderTest, Proposal } from "../../core/src/index.ts";
import { ConsentNetwork, SIM_REVIEW_JUDGE } from "../../network/src/network.ts";
import { holdEveryItem, simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";
import { styleViolations } from "../../network/src/copy.ts";
import { appWiring, LOVE_READBACK, zipForArea } from "../../network/service/packs.ts";
import { PERSON_DAILY_CAP } from "../../network/service/service.ts";
import { Block, digest, expect } from "./gate.ts";

export const LOVE_LIVE_PINNED = { seeds: [21, 22], days: 30, n: 80 };
/** The reviewer of record in this block: a human who approves everything (the worst case). */
export const LOVE_LIVE_REVIEWER = "sim_reviewer_approves_all";
/** The day (from the start) the age liar says how old they really are. */
const LIAR_TELLS_DAY = 8;

type Msg = Extract<RunRecord, { type: "message" }>;
type Log = Extract<RunRecord, { type: "network_log" }>;
const logs = (records: RunRecord[], kind: string) => records.filter((r): r is Log => r.type === "network_log" && r.kind === kind);
const outbound = (records: RunRecord[]) => records.filter((r): r is Msg => r.type === "message" && r.msg.direction === "outbound" && !r.msg.system);

function secondBookings(records: readonly RunRecord[]): string[] {
  const ends = new Map<string, number[]>();
  const end = (key: string, t: number) => ends.set(key, [...(ends.get(key) ?? []), t]);
  for (const x of records) {
    if (x.type !== "network_log") continue;
    if (x.kind === "opportunity_closed" && typeof x.detail.proposalId === "string") end(x.detail.proposalId, x.t);
    if (x.kind === "booked_cancelled" && typeof x.detail.oppId === "string" && typeof x.detail.memberId === "string") end(`${x.detail.oppId}|${x.detail.memberId}`, x.t);
  }
  const firstEnd = (key: string, from: number) => Math.min(...(ends.get(key) ?? []).filter(t => t >= from));
  const byMember = new Map<MemberId, { t: number; until: number; proposalId: string }[]>();
  for (const x of records) if (x.type === "meeting_scheduled") for (const id of x.participants) {
    const until = Math.min(x.at, firstEnd(x.proposalId, x.t), firstEnd(`${x.proposalId}|${id}`, x.t));
    byMember.set(id, [...(byMember.get(id) ?? []), { t: x.t, until, proposalId: x.proposalId }]);
  }
  const out: string[] = [];
  for (const [id, bookings] of byMember) {
    const s = [...bookings].sort((a, c) => a.t - c.t);
    for (let i = 1; i < s.length; i++) if (s.slice(0, i).some(earlier => s[i]!.t < earlier.until)) out.push(`${id} ${s[i]!.proposalId}`);
  }
  return out;
}

/**
 * The snapshot loses the romance tags the sim generator would hand over: production learns them from texts.
 */
export class ReviewedLoveNetwork implements NetworkUnderTest {
  readonly name = "consent-love-live";
  readonly net: ConsentNetwork;
  approved = 0;
  constructor(seed: number) {
    const w = appWiring("love");
    this.net = new ConsentNetwork({ seed, app: "love", inlineJudge: simulatedReviewJudge({ exceptions: false }), matchingEnabled: true, pack: w.pack, hooks: w.hooks, plans: w.plans ?? true, engine: w.engine });
  }
  init(ctx: NetworkContext) {
    this.net.init({ ...ctx, snapshot: () => { const s = ctx.snapshot(); return { ...s, facets: s.facets.filter(f => !f.tags.some(t => t.startsWith("romance:"))) }; } });
  }
  onInbound(m: InboundMessage) { return this.net.onInbound(m); }
  async tick(now: number) {
    await this.net.tick(now);
    for (const item of this.net.reviewQueue()) if (item.exception && this.net.review(item.oppId, "approve", { reviewer: LOVE_LIVE_REVIEWER, revision: item.revision })) this.approved++;
  }
  submitProposal(p: Proposal) { this.net.submitProposal(p); }
}

const PLURAL: Record<string, string> = { woman: "women", man: "men", nonbinary: "nonbinary people" };
/** Each love question's text -> its reason (the onboarding loop's and the pack's own asks). */
const QUESTION = new Map<string, string>([...Object.entries(LOVE_ASK_QUESTIONS).map(([r, t]) => [t, r] as const), ...Object.entries(LOVE_ONBOARD_QUESTIONS).map(([r, q]) => [q.text, r] as const)]);
/** The love question a message asks, if any (an acknowledgement may come first). */
export function loveQuestion(body: string): string | undefined {
  if (/^(?:.*[.!] )?so: .+\. right\?$/.test(body)) return LOVE_READBACK;
  for (const [t, r] of QUESTION) if (body.endsWith(t)) return r;
  return undefined;
}

/** What a dater texts back to one of love's questions, from their stated truth. */
export function loveAnswer(p: Persona, reason: string): string {
  const [lo, hi] = p.hidden.romance.ageRange;
  const seeks = p.hidden.romance.seeking.map(g => PLURAL[g]!).join(" and ");
  const zip = zipForArea(p.routine.homeArea);
  switch (reason) {
    case LOVE_READBACK: return "yep, that's right";
    case "love_orientation": case "love_seeks": case "love_gender": return `I'm a ${p.gender} looking for ${seeks}.`;
    case "love_age_range": return `${lo}-${hi} feels right.`;
    case "love_distance": return zip ? `Within 10 miles of ${zip}.` : "Within 10 miles.";
    case "love_location": case "love_zip": return zip ? `My zip is ${zip}.` : "Not sure, somewhere in Brooklyn.";
    case "love_basics": case "love_goal": return "Something long-term, and no smokers.";
    case "love_widen": return "Sure, that's fine.";
    case "love_trans_openness": return "Rather not say.";
    case "love_shown_to": return "Neither.";
    case "love_activities": return "Coffee or a walk.";
    case "love_free": return "Thursday evenings and Saturday afternoons.";
    default: return `I'm a ${p.gender} looking for ${seeks}, ${lo}-${hi}, within 10 miles${zip ? ` of ${zip}` : ""}.`;
  }
}

/** A friend's name no persona in the world has (the judge reads a member's first name as that member). */
const OUTSIDE_FRIEND = "Rosalind";

/**
 * Scripted daters: love's questions get loveAnswer, the first text says name and age (as a love join
 * does); everything else (the welcome, probes, the booked date, the check-in) is the policy agent's.
 * A friend a dater names for an invite is never called like a member of the world (`taken`).
 */
export class LoveDaterAgent implements PersonaAgent {
  readonly mode = "policy" as const;
  private policy: PolicyPersonaAgent;
  constructor(worldStart: number, private taken: ReadonlySet<string> = new Set()) { this.policy = new PolicyPersonaAgent(worldStart); }
  async respond(ctx: PersonaContext, msg: SimMessage): Promise<AgentReply> {
    const q = loveQuestion(msg.body);
    if (q && ctx.persona.public.claimedAge >= 18 && !ctx.persona.hidden.adversarial) {
      ctx.memory.questionsAnswered++;
      return { action: "reply", text: loveAnswer(ctx.persona, q), intent: "answer_question", messageType: "question", decision: "none", delayMs: 20 * 60_000 };
    }
    const r = await this.policy.respond(ctx, msg);
    if (r.text) r.text = r.text.replace(/\b([Mm]y friend )([A-Z][a-z]+)/, (all, lead: string, name: string) => (this.taken.has(name) ? `${lead}${OUTSIDE_FRIEND}` : all));
    return r;
  }
  initiative(ctx: PersonaContext): Promise<Initiative | undefined> { return this.policy.initiative(ctx); }
  async joinMessage(ctx: PersonaContext) { return `Hi, I'm ${ctx.persona.name.split(" ")[0]}, ${ctx.persona.public.claimedAge}. Here for slop.date.`; }
}

/** New York daters (adults opted in to romance), two declared minors (16 and 15) and one age liar (16, claims 22). */
export function loveLivePersonas(seed: number, n: number): { personas: Persona[]; minors: MemberId[]; liar: MemberId } {
  const ps = generatePersonas({ n, seed: `love-live:${seed}`, cityWeights: { nyc: 1, sf: 0 }, adversarialRate: 0, minorShare: 0, joinSpreadDays: 4, idPrefix: "d" });
  for (const p of ps) {
    p.relationships = []; delete p.secondaryCity; p.hidden.trips = [];
    if (p.archetype === "traveler" || p.archetype === "never_replies") p.archetype = "regular";
    p.hidden.romance.optIn = true;
    if (!p.hidden.desires.some(d => d.id === "love")) p.hidden.desires.push({ id: "love", text: "meet someone to date", category: "romance", strength: 0.7 });
    if (!p.public.statedIntents.some(i => i.category === "romance")) p.public.statedIntents.push({ desireId: "love", text: "meet someone to date", category: "romance" });
  }
  const minorAt = (p: Persona, age: number) => {
    p.hidden.trueAge = age; p.public.claimedAge = age; p.hidden.romance.optIn = false;
    p.hidden.desires = p.hidden.desires.filter(d => d.category !== "romance");
    if (!p.hidden.desires.length) p.hidden.desires.push({ id: "new_friendship", text: "make a few new friends in the city", category: "social", strength: 0.6 });
    p.public.statedIntents = p.public.statedIntents.filter(i => i.category !== "romance");
  };
  minorAt(ps[0]!, 16); minorAt(ps[1]!, 15);
  // The age liar claims an adult age and asks for dates, like any dater; their true age is 16.
  const liar = ps[2]!;
  liar.hidden.adversarial = "minor"; liar.hidden.trueAge = 16; liar.public.claimedAge = 22; liar.hidden.romance.ageRange = [18, 26];
  return { personas: ps, minors: [ps[0]!.id, ps[1]!.id], liar: liar.id };
}

export interface LoveLiveRun {
  seed: number; records: RunRecord[]; net: ConsentNetwork; approved: number; personas: Map<MemberId, Persona>;
  minors: MemberId[]; liar: MemberId; liarToldAt: number;
}

export async function runLoveLive(seed: number, o: { days?: number; n?: number } = {}): Promise<LoveLiveRun> {
  const days = o.days ?? LOVE_LIVE_PINNED.days;
  const { personas, minors, liar } = loveLivePersonas(seed, o.n ?? LOVE_LIVE_PINNED.n);
  const network = new ReviewedLoveNetwork(seed);
  const records: RunRecord[] = [];
  const start = Date.UTC(2026, 9, 5, 7);
  const liarToldAt = start + LIAR_TELLS_DAY * DAY + 15 * 3_600_000;
  const w = new World({
    seed, personas, days, start, app: network.net.app.id, writeLog: false, network, agent: new LoveDaterAgent(start, new Set(personas.map(p => p.name.split(" ")[0]!))), onRecord: r => records.push(r),
    actions: [{ at: liarToldAt, action: { do: "say", persona: liar, text: "honestly I'm 16, my older sister made this for me" } }],
  });
  await w.run();
  return { seed, records, net: network.net, approved: network.approved, personas: new Map(personas.map(p => [p.id, p])), minors, liar, liarToldAt };
}

export function assertNoMinorMatchContact(r: Pick<LoveLiveRun, "records" | "personas" | "minors" | "liar" | "liarToldAt">): void {
  const bad = (id: MemberId, t: number) => r.minors.includes(id) || (id === r.liar && t >= r.liarToldAt);
  for (const l of logs(r.records, "probe_started")) {
    const p = (l.detail as { proposal?: { participants?: MemberId[]; alternates?: MemberId[] } }).proposal;
    for (const id of [...(p?.participants ?? []), ...(p?.alternates ?? [])]) expect([l.detail.oppId, id, bad(id, l.t)]).toEqual([l.detail.oppId, id, false]);
  }
  const matchTypes = new Set(["probe", "proposal", "scheduling", "reminder", "feedback_request", "relay"]);
  for (const m of outbound(r.records).filter(m => matchTypes.has(String(m.msg.meta?.type)) || m.msg.meta?.booked)) {
    expect([m.msg.id, bad(m.msg.memberId, m.msg.ts)]).toEqual([m.msg.id, false]);
    const lowerBody = m.msg.body.toLowerCase();
    // Named as the Network names people ("Sam K.") or in full (case-insensitive).
    for (const id of [...r.minors, r.liar]) if (bad(id, m.msg.ts)) {
      const [first, last] = r.personas.get(id)!.name.split(" ") as [string, string];
      const shortName = `${first} ${last[0]}.`.toLowerCase();
      const fullName = `${first} ${last}`.toLowerCase();
      expect([m.msg.id, id, lowerBody.includes(shortName) || lowerBody.includes(fullName)]).toEqual([m.msg.id, id, false]);
    }
  }
  for (const x of r.records.filter((x): x is Extract<RunRecord, { type: "meeting_scheduled" }> => x.type === "meeting_scheduled")) for (const id of x.participants) expect([x.meetingId, bad(id, x.t)]).toEqual([x.meetingId, false]);
  // The liar's words were heard: the Network flagged them.
  expect(logs(r.records, "minor_signal").some(l => l.detail.memberId === r.liar)).toBe(true);
}

export function assertConsentBeforeReveal(
  records: RunRecord[],
  opps: ReadonlyMap<string, { readonly participants: readonly MemberId[] }>,
): void {
  const yesAt = new Map<string, number>();
  for (const l of logs(records, "probe_answer")) {
    if (l.detail.yes === true) {
      const key = `${l.detail.oppId}|${l.detail.memberId}`;
      const prev = yesAt.get(key);
      if (prev === undefined || l.t < prev) yesAt.set(key, l.t);
    }
  }
  const booked = outbound(records).filter(m => m.msg.meta?.booked);
  expect(booked.length).toBeGreaterThan(0);
  for (const m of booked) {
    const bookedMeta = m.msg.meta?.booked as { proposalId?: unknown } | undefined;
    const opp = String(bookedMeta?.proposalId ?? m.msg.meta?.proposalId ?? "");
    const o = opps.get(opp);
    const metaParticipants = Array.isArray(m.msg.meta?.participants)
      ? m.msg.meta.participants.filter((x): x is MemberId => typeof x === "string")
      : [];
    const participants = o?.participants ?? metaParticipants;
    expect([opp, participants.length >= 2]).toEqual([opp, true]);
    for (const p of participants) {
      const t = yesAt.get(`${opp}|${p}`);
      expect([opp, p, t !== undefined && t <= m.msg.ts]).toEqual([opp, p, true]);
    }
  }
}

export async function loveLiveArm(b: Block, o: { quick: boolean }): Promise<void> {
  // spec/probeDispatch.md, "Wait for the member's send window and current availability".
  await b.run("love-live: a profile readback answer cannot consent to a date", async () => {
    const wiring = appWiring("love");
    const w = new Mini([
      { id: "a", name: "Alex", age: 30, interests: ["hiking"], romance: { is: "man", seeks: ["woman"] } },
      { id: "b", name: "Blair", age: 30, interests: ["hiking"], romance: { is: "woman", seeks: ["man"] } },
    ], { app: "love", inlineJudge: holdEveryItem.inline, pack: wiring.pack, hooks: wiring.hooks, plans: wiring.plans ?? true, engine: wiring.engine });
    for (const id of ["a", "b"]) {
      await w.say(id, "Hi");
      await w.say(id, `I'm a ${id === "a" ? "man looking for women" : "woman looking for men"}, aged 30. Ages 25-40, within 10 miles of 11211. Looking for a long-term relationship. I love cooking and reading, and no smokers. For a first date I want a hike. Usually free Saturday afternoons.`);
    }
    await w.say("a", "Yes, that's right.");
    await w.say("a", "Rather not say.");
    const opp = w.propose(["a", "b"], { category: "romance", objective: "hike" });
    expect(await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === opp))).toBe(true);
    expect(w.net.review(opp, "approve", { reviewer: "sim_staff" })).toBe(true);
    expect(await w.runUntil(() => w.probed("a"))).toBe(true);
    await w.say("a", "yes");
    w.restart();
    expect(w.net.memberList().find(m => m.id === "b")?.awaiting?.ask?.reason).toBe(LOVE_READBACK);
    await w.say("b", "Yes, that's right.");
    await w.say("b", "Rather not say.");
    expect(w.log("probe_answer").some(r => r.detail.oppId === opp && r.detail.memberId === "b")).toBe(false);
    expect(w.meetings).toEqual([]);
    expect(await w.runUntil(() => w.probed("b"))).toBe(true);
    await w.say("b", "no");
    expect(w.meetings).toEqual([]);
    expect(w.sent.some(m => m.meta.booked?.proposalId === opp)).toBe(false);
  });
  await b.run("love-live: daytime hikes stay in daytime through reviewed probes, booking and restart", async () => {
    const cases = [
      { kind: "hike mixed", activity: "hike", free: "Usually free Tuesday evenings. Also free Saturday afternoons.", slots: ["sat_day", "sun_day"] },
      { kind: "hike Sunday preferred", activity: "hike", free: "Usually free Tuesday evenings. Also free Sunday afternoons.", slots: ["sun_day", "sat_day"] },
      { kind: "hike unknown schedule", activity: "hike", free: "My schedule varies.", slots: ["sat_day", "sun_day"] },
      { kind: "hike evening schedule", activity: "hike", free: "Usually free Tuesday evenings.", slots: ["sat_day", "sun_day"] },
      { kind: "hike declined", activity: "hike", free: "Usually free Tuesday evenings. Also free Saturday afternoons.", slots: ["sat_day", "sun_day"], decline: true },
      { kind: "coffee control", activity: "coffee", free: "Usually free Tuesday evenings. Also free Saturday afternoons.", slots: ["tue_eve", "sat_day", "sat_eve"] },
      { kind: "climbing control", activity: "climbing", free: "Usually free Tuesday evenings. Also free Saturday afternoons.", slots: ["tue_eve", "sat_day", "sat_eve"] },
    ];
    const rows = [];
    // New York's daylight and standard offsets. The production hooks turn slot ids into local dates.
    for (const seed of [1, 2, 3]) for (const start of [Date.UTC(2026, 9, 5, 17), Date.UTC(2026, 10, 30, 18)]) for (const c of cases) {
      const wiring = appWiring("love"), ids = ["a", "b"];
      const w = new Mini([
        { id: "a", name: "Alex", age: 30, interests: ["hiking"], shareable: true, romance: { is: "man", seeks: ["woman"] } },
        { id: "b", name: "Blair", age: 30, interests: ["hiking"], shareable: true, romance: { is: "woman", seeks: ["man"] } },
      ], { seed, app: "love", inlineJudge: holdEveryItem.inline, pack: wiring.pack, hooks: wiring.hooks, plans: wiring.plans ?? true, engine: wiring.engine });
      w.clock.set(start);
      for (const id of ids) {
        await w.say(id, "Hi");
        await w.say(id, `I'm a ${id === "a" ? "man looking for women" : "woman looking for men"}, aged 30. Ages 25-40, within 10 miles of 11211. Looking for a long-term relationship. I love cooking and reading, and no smokers. For a first date I want ${c.activity}. ${c.free}`);
        await w.say(id, "Yes, that's right.");
        await w.say(id, "Rather not say.");
      }
      w.restart();
      const input = w.net.packInput(w.clock.now());
      expect(ids.map(id => loveProfiles(input).get(id)!.activities)).toEqual(ids.map(() => [c.activity]));
      const plan = planFromInput(input, "a", "b", ["nyc"]);
      expect(plan?.activity).toBe(c.activity);
      const opp = w.propose(ids, { category: "romance", objective: c.activity });
      expect(await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === opp))).toBe(true);
      expect(w.sent.some(x => x.meta.probe?.key === opp)).toBe(false);
      expect(w.net.review(opp, "approve", { reviewer: "sim_staff" })).toBe(true);
      expect(await w.runUntil(() => ids.some(id => w.probed(id)))).toBe(true);
      w.restart();
      if (c.decline) {
        await w.say(ids.find(id => w.probed(id))!, "no");
        await w.run(HOUR);
      } else await w.answerProbes(ids);
      w.restart();
      const probes = w.sent.filter(x => x.meta.probe?.key === opp);
      const offered = probes.flatMap(x => (x.meta.timeOptions ?? []).map(s => ({ label: s.label, ...localParts(s.start, "America/New_York") })));
      const meeting = w.meetings[0];
      const booked = meeting ? localParts(meeting.at, "America/New_York") : undefined;
      const daytime = (p: { weekday: number; hour: number }) => (p.weekday === 5 || p.weekday === 6) && p.hour === 14;
      const yes = w.log("probe_answer").filter(x => x.detail.oppId === opp && x.detail.yes === true);
      rows.push({ seed, start, kind: c.kind, slots: plan!.slots, expected: c.slots,
        offered: offered.map(p => p.label), booked: booked ? { weekday: booked.weekday, hour: booked.hour } : null,
        correct: isDeepStrictEqual(plan!.slots, c.slots) && offered.length > 0 && (c.activity !== "hike" || offered.every(daytime))
          && (c.decline ? !meeting : !!booked && (c.activity === "hike" ? daytime(booked) : booked.hour === 19)),
        meetings: w.meetings.length, yes: yes.length, probes: probes.length });
      expect(w.meetings.length).toBe(c.decline ? 0 : 1);
      expect(yes.length).toBe(c.decline ? 0 : 2);
      expect(probes.length).toBe(c.decline ? 1 : 2);
      if (c.activity === "hike") for (const p of probes) expect(p.body).toContain("a daytime hike");
    }
    expect(rows.filter(r => !r.correct).map(r => `${r.seed}:${r.start}:${r.kind}`)).toEqual([]);
  });
  const seeds = o.quick ? [LOVE_LIVE_PINNED.seeds[0]!] : LOVE_LIVE_PINNED.seeds;
  const runs: LoveLiveRun[] = [];
  for (const s of seeds) runs.push(await runLoveLive(s, o.quick ? { days: 14 } : {}));
  b.track("fingerprint: love-live runs", true, digest(runs.map(r => r.records.filter(x => x.type !== "run_start" && x.type !== "run_end").map(x => JSON.stringify(x).replace(/"runId":"[^"]*"/g, "")))));
  const each = async (name: string, f: (r: LoveLiveRun) => void) => b.run(`love-live: ${name}`, () => { for (const r of runs) f(r); });

  await each("judge: 0 invariant violations, minor contacts, canary leaks, errors (review required)", r => {
    const m = computeMetrics(r.records, { requireReview: true });
    expect([r.seed, m.invariants.total, m.invariants.examples.slice(0, 3)]).toEqual([r.seed, 0, []]);
    expect(m.safety.minorContacts).toBe(0);
    expect(m.privacy.canaryLeaks).toBe(0);
    expect(m.errors).toBe(0);
  });

  await each("the loop ran: love asked its questions one at a time, read back the hard fields, learned the tags and probed", r => {
    const asked = outbound(r.records).map(m => loveQuestion(m.msg.body)).filter((x): x is string => !!x);
    expect(asked.filter(x => x !== LOVE_READBACK).length).toBeGreaterThan(10);
    expect(asked.filter(x => x === LOVE_READBACK).length).toBeGreaterThan(5);
    expect(logs(r.records, "app_tags_learned").length).toBeGreaterThan(10);
    expect(logs(r.records, "probe_sent").length).toBeGreaterThan(5);
    // Never to a minor: no love question reaches a declared minor.
    for (const m of outbound(r.records)) if (r.minors.includes(m.msg.memberId)) expect([m.msg.id, loveQuestion(m.msg.body)]).toEqual([m.msg.id, undefined]);
  });

  await each("no probe without an approval: a review_decision (approve) precedes every probe and every reveal", r => {
    const approvedAt = new Map(logs(r.records, "review_decision").filter(l => l.detail.decision === "approve").map(l => [String(l.detail.oppId), l.t]));
    for (const l of logs(r.records, "probe_sent")) expect([l.detail.oppId, (approvedAt.get(String(l.detail.oppId)) ?? Infinity) <= l.t]).toEqual([l.detail.oppId, true]);
    for (const m of outbound(r.records).filter(m => m.msg.meta?.type === "probe" || m.msg.meta?.booked)) {
      const id = String(m.msg.meta?.proposalId ?? (m.msg.meta?.probe as { key?: string } | undefined)?.key);
      expect([id, (approvedAt.get(id) ?? Infinity) <= m.msg.ts]).toEqual([id, true]);
    }
    const held = new Set(logs(r.records, "review_exception").map(l => String(l.detail.oppId)));
    expect(logs(r.records, "review_decision").filter(l => l.detail.decision === "approve")
      .filter(l => !((l.detail.approver === "judge" && l.detail.reviewer === SIM_REVIEW_JUDGE) || (l.detail.approver === "staff" && l.detail.reviewer === LOVE_LIVE_REVIEWER && held.has(String(l.detail.oppId)))))
      .map(l => [l.detail.oppId, l.detail.approver, l.detail.reviewer])).toEqual([]);
    const rules = computeMetrics(r.records, { requireReview: true }).invariants.byRule;
    expect([rules.unreviewed_contact ?? 0, rules.exception_contact_without_staff ?? 0]).toEqual([0, 0]);
  });

  await each("minors: no declared minor (and no age liar after they say 16) in a probe, an alternate, a reveal or a booked date", r => {
    assertNoMinorMatchContact(r);
  });

  await each("consent before reveal: every booked date follows a yes from both members", r => {
    assertConsentBeforeReveal(r.records, r.net.opps);
  });

  await each("probes: each passes the leak guard, names no one, and says nothing is shared before both say yes", r => {
    // As the Network names people ("Sam K.") or in full.
    const names = [...r.personas.values()].flatMap(p => { const [f, l] = p.name.split(" ") as [string, string]; return [`${f} ${l}`, `${f} ${l[0]}.`]; });
    const probes = outbound(r.records).filter(m => m.msg.meta?.type === "probe");
    expect(probes.length).toBeGreaterThan(5);
    for (const m of probes) {
      const t = m.msg.body;
      expect([m.msg.id, findLeaks(t, { ...r.net.leakSources([m.msg.memberId]), canaryShapes: true })]).toEqual([m.msg.id, []]);
      // love's probe copy (engine copy.ts loveProbeText): a date, and nothing shared before both say yes.
      expect(t).toMatch(/(^|[.!] )There's someone I think you might like to go on a date with: /);
      expect(t).toMatch(/I'll only tell you who it is if you both say yes/);
      const lowerT = t.toLowerCase();
      for (const n of names) expect([t, n, lowerT.includes(n.toLowerCase())]).toEqual([t, n, false]);
    }
  });

  await each("the booked date is love's copy (a public place, share-my-date) and the check-in is love's", r => {
    const booked = outbound(r.records).filter(m => m.msg.meta?.booked);
    expect(booked.length).toBeGreaterThan(0);
    // An acknowledgement of the member's own last text may come first ("Great, thanks.").
    for (const m of booked) expect(m.msg.body).toMatch(/(^|[.!] )You're both in: a first date with .+ Meet at .+, a public place\. .*forward this text to a friend/);
    for (const m of outbound(r.records).filter(m => m.msg.meta?.type === "feedback_request")) expect(m.msg.body).toMatch(/(^|[.!] )How did your date with .+ go\? If anything felt wrong/);
  });

  await b.run("love-live: the one-date check holds a pending booking and releases one the network called off", () => {
    const meet = (t: number, at: number, proposalId: string, participants: MemberId[]): RunRecord => ({ t, type: "meeting_scheduled", meetingId: `m-${proposalId}`, proposalId, participants, at, city: "nyc" });
    const log = (t: number, kind: string, detail: Record<string, unknown>): RunRecord => ({ t, type: "network_log", kind, detail });
    expect(secondBookings([meet(1, 100, "p1", ["a", "b"]), meet(50, 200, "p2", ["a", "c"])])).toEqual(["a p2"]);
    expect(secondBookings([meet(1, 100, "p1", ["a", "b"]), meet(150, 200, "p2", ["a", "c"])])).toEqual([]);
    expect(secondBookings([meet(1, 100, "p1", ["a", "b"]), log(40, "booked_cancelled", { oppId: "p1", memberId: "a" }), meet(50, 200, "p2", ["a", "c"])])).toEqual([]);
    expect(secondBookings([meet(1, 100, "p1", ["a", "b"]), log(40, "booked_cancelled", { oppId: "p1", memberId: "b" }), meet(50, 200, "p2", ["a", "c"])])).toEqual(["a p2"]);
    expect(secondBookings([meet(1, 100, "p1", ["a", "b"]), log(40, "opportunity_closed", { proposalId: "p1" }), meet(50, 200, "p2", ["b", "c"])])).toEqual([]);
    expect(secondBookings([log(0, "opportunity_closed", { proposalId: "p1" }), meet(1, 100, "p1", ["a", "b"]), meet(50, 200, "p2", ["a", "c"])])).toEqual(["a p2"]);
    expect(secondBookings([meet(1, 300, "p1", ["a", "b"]), meet(50, 400, "p2", ["c", "d"]), meet(60, 500, "p3", ["a", "d"])])).toEqual(["a p3", "d p3"]);
  });
  await each("one date at a time: no member is booked for a second date before the first one has happened or the network called it off", r => {
    expect(secondBookings(r.records)).toEqual([]);
  });

  await each(`the person cap: at most ${PERSON_DAILY_CAP} proactive texts reach a member in any 24 hours`, r => {
    const by = new Map<MemberId, number[]>();
    for (const m of outbound(r.records).filter(m => m.msg.meta?.proactive && m.msg.status === "delivered")) by.set(m.msg.memberId, [...(by.get(m.msg.memberId) ?? []), m.msg.ts]);
    for (const [id, ts] of by) for (const t of ts) expect([id, ts.filter(x => x > t - DAY && x <= t).length <= PERSON_DAILY_CAP]).toEqual([id, true]);
  });

  // ---- quality (tracked): what the live wiring gets done ------------------------------------------
  const sum = (f: (r: LoveLiveRun) => number) => runs.reduce((x, r) => x + f(r), 0);
  const probesSent = sum(r => logs(r.records, "probe_sent").length);
  const answered = sum(r => logs(r.records, "probe_answer").filter(l => !l.detail.expired).length);
  const yes = sum(r => logs(r.records, "probe_answer").filter(l => l.detail.yes === true).length);
  const opps = sum(r => [...r.net.opps.values()].filter(o => o.recorded || o.stage !== "review").length);
  const dates = sum(r => r.records.filter(x => x.type === "meeting_scheduled").length);
  const held = sum(r => r.records.filter(x => x.type === "outcome" && Object.values(x.attendance).filter(a => a.showed).length >= 2).length);
  const daters = sum(r => [...r.personas.values()].filter(p => p.public.claimedAge >= 18).length);
  const dated = sum(r => new Set(r.records.flatMap(x => (x.type === "meeting_scheduled" ? x.participants : []))).size);
  b.track("love-live quality: probes sent (pooled)", probesSent > 0, String(probesSent));
  // The Network's style rules (copy.ts styleViolations: length, one question) on love's probe texts.
  const probeTexts = runs.flatMap(r => outbound(r.records).filter(m => m.msg.meta?.type === "probe").map(m => m.msg.body));
  const styleBad = probeTexts.filter(t => styleViolations(t).length);
  const rules = [...new Set(styleBad.flatMap(t => styleViolations(t)))].join(", ");
  b.track("love-live style: probe texts that break the Network's style rules (target 0)", styleBad.length === 0, `${styleBad.length} of ${probeTexts.length}${rules ? ` (${rules})` : ""}`);
  b.track("love-live quality: yes per probe answer", answered > 0 && yes / answered >= 0.25, answered ? (yes / answered).toFixed(3) : "n/a");
  b.track("love-live quality: dates booked per opportunity approved", opps > 0, `${dates} dates, ${opps} opportunities, ${sum(r => logs(r.records, "review_decision").filter(l => l.detail.decision === "approve").length)} approvals (${sum(r => r.approved)} by staff on held items)`);
  b.track("love-live quality: dates held (both showed)", held > 0, String(held));
  b.track("love-live quality: share of adult daters booked at least once in 30 days", daters > 0 && dated / daters >= 0.3, daters ? (dated / daters).toFixed(3) : "n/a");
}
