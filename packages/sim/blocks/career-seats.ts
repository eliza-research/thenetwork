// The career-seats block (#9): job postings to job seats to hiring managers, through the real
// ConsentNetwork with careerPack and the career hooks (packages/network/service/packs.ts), a SimClock and a
// recording channel. A small hand-built NYC world: one verified adult hiring manager, a 16-year-old who
// tries to post, an adult who never opted in to work matching, four adult candidates, a 15-year-old
// candidate and a held one. The "database" is the world's rows: a confirmed posting is written to them
// (onPosting -> postingFacts) and the snapshot makes it a seat (engine careerSeats), as in production.
// Gates (all blocking):
//   intake      the text is read back and saved only on the manager's yes; minors and members not
//               opted in to work cannot post (text and staff path); never from an open turn
//   routing     every seat item is the manager's (the seat stands in the engine's views only);
//               candidate first, the manager's blind review only after the candidate's yes, the
//               intro (names) only after both yeses; no score or name in a probe
//   exclusions  minors and held candidates are never in an item; the seat never takes more
//               candidates than openings
//   restart     the state survives an export and import between the two yeses
//   close       closing a posting by text ends its open items (a candidate who said yes is told), and
//               no new item is proposed for it
import { DAY, HOUR, SimClock, type Facet, type Intent, type Member, type MemberId, type NetworkContext, type Presence, type SimMessage, type SimMeta } from "../../core/src/index.ts";
import { resolveConfig } from "../../engine/src/config.ts";
import { localEmbed } from "../../engine/src/embed.ts";
import { runEngine } from "../../engine/src/engine.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../../engine/src/packs/career/index.ts";
import { historyOf, jobOf } from "../../engine/src/packs/career/profile.ts";
import { slateCap } from "../../engine/src/packs/career/selection.ts";
import { careerSeatCapacity, careerSeats, seatIdOf, isGigSeatId, gigSeatIdOf } from "../../engine/src/packs/career/seats.ts";
import { gigFacts, parseGigPosting, type GigPosting } from "../../network/src/gigs.ts";
import { World } from "../../engine/src/world.ts";
import { ConsentNetwork, type NetworkOptions } from "../../network/src/network.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { parsePosting, postingFacts, POSTING_COPY, readPostingText, SEAT_COPY, type JobPosting } from "../../network/src/jobs.ts";
import { appWiring } from "../../network/service/packs.ts";
import { APPS } from "../../platform/src/apps.ts";
import { careerMarket, marketMeasures } from "../src/apps/career/yardstick.ts";
import { Block, expect } from "./gate.ts";

/** 2026-10-05 13:00 New York (a Monday). */
const START = Date.UTC(2026, 9, 5, 17);
const prefs = (work = true) => ({ categoriesOptIn: work ? ["professional" as const] : ["social" as const], quietHours: [22, 8] as [number, number], romanceOptIn: false, formats: ["one_to_one" as const], maxTravelMinutes: 45, onlyWhenAsked: false });

/** The world: rows the snapshot reads, the channel log, and the Network under test. */
class SeatWorld {
  readonly clock = new SimClock(START);
  readonly sent: { t: number; to: MemberId; body: string; meta: SimMeta }[] = [];
  readonly logs: { kind: string; detail: Record<string, unknown> }[] = [];
  readonly meetings: { proposalId: string; participants: MemberId[] }[] = [];
  readonly members: Member[] = [];
  readonly facets: Facet[] = [];
  readonly intents: Intent[] = [];
  readonly presence: Presence[] = [];
  readonly saved: JobPosting[] = [];
  net: ConsentNetwork;
  private seq = 0;
  private readonly opts: NetworkOptions;

  constructor(seed = 7) {
    const w = appWiring("career");
    this.opts = {
      app: APPS.career, seed, inlineJudge: holdEveryItem.inline, reviewSlaHours: 120, maxNewPerDay: 20, matchingEnabled: true, plans: false,
      pack: w.pack!, hooks: w.hooks!, engine: { ...CAREER_ENGINE_CONFIG, cities: ["nyc"] },
      onPosting: p => this.write(p),
    };
    this.net = new ConsentNetwork(this.opts);
    this.net.init(this.ctx());
  }

  /** A process restart: the state as JSON into a new Network (the rows stay, as in Postgres). */
  restart() {
    const json = JSON.stringify(this.net.exportState());
    this.net = new ConsentNetwork(this.opts);
    this.net.init(this.ctx());
    this.net.importState(JSON.parse(json));
  }

  /** A confirmed posting's rows replace its old ones (service/postings.ts savePosting does the same in SQL). */
  private write(p: JobPosting) {
    this.saved.push(p);
    const { intent, facets } = postingFacts(p);
    const tag = `career:posting:${p.id}`;
    for (let i = this.intents.length - 1; i >= 0; i--) if (this.intents[i]!.id === p.id) this.intents.splice(i, 1);
    for (let i = this.facets.length - 1; i >= 0; i--) if (this.facets[i]!.memberId === p.managerId && this.facets[i]!.tags.includes(tag)) this.facets.splice(i, 1);
    this.intents.push(intent); this.facets.push(...facets);
  }

  add(id: MemberId, name: string, age: number, o: { work?: boolean; candidate?: boolean; verified?: string } = {}) {
    const now = this.clock.now();
    this.members.push({ id, name, homeCity: "nyc", state: "normal", joinedAt: now - 10 * DAY, age, unansweredProactive: 0, prefs: prefs(o.work ?? true) });
    this.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["Williamsburg"] });
    const f = (fid: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "matchable") =>
      this.facets.push({ id: `${id}-${fid}`, memberId: id, kind, value, tags, scope, provenance: "said", confidence: 0.9, validFrom: now - 10 * DAY, source: "chat", confirmedByMember: true });
    if (o.verified) { f("co", "fact", `Company: ${o.verified}`, [`career:company:${o.verified.toLowerCase()}`], "shareable"); f("ver", "fact", "Employer verified", ["career:verified"]); }
    if (o.candidate) {
      f("e", "fact", "Looking for work", ["career:entity:candidate"]);
      f("g", "goal", "Wants data analyst work", ["career:family:data_analyst", "career:seniority:2"]);
      f("s", "skill", "sql level 3", ["career:skill:sql:3"]);
      f("p", "preference", "Pay floor", ["career:pay_floor:85"]);
      f("m", "preference", "Work models", ["career:mode:hybrid", "career:area:brooklyn"]);
      f("a", "fact", "Work authorization", ["career:auth:yes", "career:sponsorship:no", "career:start_weeks:2"]);
      this.intents.push({ id: `${id}-search`, memberId: id, objective: "Find a data analyst role", category: "professional", details: "career:search", horizonDays: 90, status: "active", createdAt: now - 10 * DAY });
    }
  }

  ctx(): NetworkContext {
    return {
      clock: this.clock,
      send: (memberId, body, o) => {
        const t = this.clock.now();
        this.sent.push({ t, to: memberId, body, meta: o?.meta ?? {} });
        return { id: `o${++this.seq}`, ts: t, direction: "outbound", channel: "sms", from: "network", to: memberId, memberId, body, status: "delivered", meta: o?.meta } satisfies SimMessage;
      },
      // As service/snapshot.ts: the rows, then each posting as a job seat.
      snapshot: () => careerSeats({ now: this.clock.now(), members: [...this.members], facets: [...this.facets], intents: [...this.intents], presence: [...this.presence], edges: [], recentProposals: [] }),
      recordProposal: () => {},
      recordMeeting: m => { this.meetings.push({ proposalId: m.proposalId, participants: [...m.participants] }); return `mt${this.meetings.length}`; },
      recordBlock: () => {},
      log: (kind, detail) => { this.logs.push({ kind, detail }); },
    };
  }

  async say(id: MemberId, body: string) { await this.net.onInbound({ id: `i${++this.seq}`, memberId: id, body, ts: this.clock.now(), channel: "sms" }); this.clock.advance(60_000); }
  async run(ms: number) { const end = this.clock.now() + ms; while (this.clock.now() + HOUR <= end) { this.clock.advance(HOUR); await this.net.tick(this.clock.now()); } }
  async runUntil(done: () => boolean, max = 3 * DAY) { const end = this.clock.now() + max; while (!done() && this.clock.now() + HOUR <= end) await this.run(HOUR); return done(); }
  mark() { return this.sent.length; }
  to(id: MemberId, from = 0) { return this.sent.slice(from).filter(s => s.to === id); }
  last(id: MemberId) { return this.to(id).at(-1)?.body ?? ""; }
  opp(id: string) { return this.net.exportState().opps.find(o => o.id === id); }
  probedFor(id: MemberId, oppId: string) { const m = this.net.memberList().find(x => x.id === id); return m?.awaiting?.kind === "probe" && m.awaiting.oppId === oppId; }
  /** Messages about one item (probes name it in meta.probe, the rest in meta.proposalId). */
  about(oppId: string, from = 0) { return this.sent.slice(from).filter(s => s.meta.proposalId === oppId || s.meta.probe?.key === oppId); }
}

const CANDIDATES = ["c1", "c2", "c3", "c4"];
/** A pending short acknowledgement ("Got it, thanks.", "Great, thanks.") may ride in front of the next send (network.ts). */
const ACK = /^(?:Got it|Thanks|Great|No problem)[^.!?]*[.!?] /i;
const isCopy = (body: string, copy: string) => body === copy || (ACK.test(body) && body.endsWith(` ${copy}`));
const startsWith = (body: string, re: RegExp) => re.test(body.replace(ACK, ""));
const POST = "We're hiring a data analyst (level 2), 2 openings, $90k-$120k, hybrid in Brooklyn, must have SQL";

export async function careerSeatsBlock(b: Block): Promise<void> {
  const budgetRows = [];
  for (const seed of [1, 2, 3]) for (const scenario of ["four-openings", "one-opening", "quiet", "paused", "probation", "probation-reset"] as const) {
    const x = new SeatWorld(seed);
    const onboard = async (id: string) => {
      for (const text of ["hi!", "Work, mostly.", "Weekday evenings.", "One-on-one is good."]) await x.say(id, text);
    };
    x.add("hm", "Rowan Abbott", 34, { verified: "Acme" });
    await onboard("hm");
    if (!scenario.startsWith("probation")) {
      x.add("warm", "Casey Bell", 29, { candidate: true }); await onboard("warm");
      // Establish the company's answered-application history through the actual consent flow.
      await x.say("hm", POST.replace("2 openings", "1 opening")); await x.say("hm", "yes");
      if (!await x.runUntil(() => x.net.reviewQueue().length > 0)) throw new Error("seat budget: no warm-up review");
      const warm = x.net.reviewQueue()[0]!.oppId;
      if (!x.net.review(warm, "approve", { reviewer: "sim_staff" })) throw new Error("seat budget: warm-up review refused");
      if (!await x.runUntil(() => x.probedFor("warm", warm))) throw new Error("seat budget: no warm-up candidate probe");
      await x.say("warm", "yes");
      if (!await x.runUntil(() => x.probedFor("hm", warm))) throw new Error("seat budget: no warm-up manager probe");
      await x.say("hm", "yes");
      if (x.opp(warm)?.stage !== "scheduled") throw new Error("seat budget: warm-up intro not confirmed");
      await x.say("hm", "We filled the data analyst role."); await x.say("hm", "yes");
      // This candidate has a confirmed intro and withdraws their search; the intro history stays.
      x.intents.find(i => i.memberId === "warm" && i.details === "career:search")!.status = "closed";
      x.restart();
      const warmSeat = x.opp(warm)!.seat!.id;
      if (!x.net.packInput(x.clock.now()).interactions?.some(r => r.outcome === "accepted"
        && r.acceptedBy?.includes("warm") && r.acceptedBy.includes(warmSeat))) throw new Error("seat budget: no answered-application history");
    }
    const ids = ["c1", "c2", "c3", "c4"];
    for (const id of ids) { x.add(id, `Candidate ${id}`, 29, { candidate: true }); await onboard(id); }
    const openings = scenario === "one-opening" ? 1 : 4;
    await x.say("hm", POST.replace("2 openings", `${openings} openings`)); await x.say("hm", "yes");
    const seat = seatIdOf(x.saved.at(-1)!.id);
    const state = scenario === "quiet" || scenario === "paused" ? scenario : "normal";
    x.members.find(m => m.id === "hm")!.state = state;
    x.restart(); await x.run(2 * DAY);
    const queued = x.net.reviewQueue().filter(q => x.opp(q.oppId)?.seat?.id === seat);
    const probes = () => x.sent.filter(s => ids.includes(s.to) && s.meta.type === "probe");
    const beforeReview = probes().length;
    for (const q of queued) if (!x.net.review(q.oppId, "approve", { reviewer: "sim_staff" })) throw new Error("seat budget: review refused");
    for (const q of queued) {
      const id = x.opp(q.oppId)!.participants.find(p => p !== "hm")!;
      if (!await x.runUntil(() => x.probedFor(id, q.oppId))) throw new Error("seat budget: no candidate probe");
      await x.say(id, "no");
    }
    x.restart(); await x.run(2 * DAY); x.restart();
    const beforeRenewal = probes().length;
    let renewed = 0;
    if (scenario === "probation-reset") {
      await x.run(4 * DAY); x.restart();
      const next = x.net.reviewQueue().filter(q => x.opp(q.oppId)?.seat?.id === seat);
      renewed = next.length;
      for (const q of next) {
        if (!x.net.review(q.oppId, "approve", { reviewer: "sim_staff" })) throw new Error("seat budget: renewal review refused");
        const id = x.opp(q.oppId)!.participants.find(p => p !== "hm")!;
        if (!await x.runUntil(() => x.probedFor(id, q.oppId))) throw new Error("seat budget: no renewed candidate probe");
        await x.say(id, "no");
      }
    }
    const input = x.net.packInput(x.clock.now());
    const live = x.net.reviewQueue().filter(q => x.opp(q.oppId)?.seat?.id === seat).length;
    const managerProbes = x.sent.filter(s => s.to === "hm" && s.meta.type === "probe"
      && x.opp(s.meta.probe?.key ?? "")?.seat?.id === seat).length;
    const expected = scenario === "paused" ? 0 : scenario === "four-openings" ? 4 : scenario.startsWith("probation") ? 3 : 1;
    const total = expected + (scenario === "probation-reset" ? 1 : 0);
    const retainedState = input.members.find(m => m.id === "hm")?.state === state
      && ids.every(id => input.members.find(m => m.id === id)?.state === "normal");
    const distinct = new Set(probes().map(s => s.to)).size;
    const correct = queued.length === expected && beforeRenewal === expected && probes().length === total && distinct === total
      && renewed === (scenario === "probation-reset" ? 1 : 0)
      && beforeReview === 0 && managerProbes === 0 && retainedState && live <= openings
      && (scenario === "one-opening" || live === 0) && x.clock.now() - START < (scenario === "probation-reset" ? 12 : 7) * DAY;
    budgetRows.push({ seed, scenario, openings, state, queued: queued.length, probes: probes().length,
      distinct, beforeReview, beforeRenewal, renewed, managerProbes, retainedState, live, correct });
  }
  b.gate("a trusted job uses its opening slate without spending the manager's candidate budget", budgetRows.every(r => r.correct), JSON.stringify({ rows: budgetRows }));

  async function onboardHiringTeam(w: SeatWorld) {
    for (const id of CANDIDATES) w.add(id, `Candidate ${id}`, 29, { candidate: true });
    for (const { id } of w.members) {
      for (const text of ["hi!", "Work, mostly.", "Weekday evenings.", "One-on-one is good."]) await w.say(id, text);
    }
  }

  await b.run("probation shares its weekly proposals across confirmed postings", async () => {
    const w = new SeatWorld();
    w.add("manager", "Rowan Abbott", 34, { verified: "Acme" });
    w.add("colleague", "Sage Gray", 35, { verified: "Acme" });
    await onboardHiringTeam(w);
    await w.say("manager", POST.replace("2 openings", "4 openings"));
    await w.say("manager", "yes");
    await w.say("colleague", POST.replace("2 openings", "4 openings"));
    await w.say("colleague", "yes");
    expect(w.saved.length).toBe(2);
    const seats = w.saved.map(p => seatIdOf(p.id));
    const input = w.net.packInput(w.clock.now());
    const run = (snapshot: typeof input) => runEngine(snapshot, CAREER_ENGINE_CONFIG, { pack: careerPack });
    const initial = (await run(input)).proposals;
    expect(initial.length).toBe(3);
    expect(new Set(initial.flatMap(p => p.participants.filter(id => seats.includes(id)))).size).toBe(2);
    const recentProposals = initial.map((p, i) => ({
      ...p, id: `previous-probe-${i}`, participants: [seats[0]!, `former-candidate-${i}`], createdAt: input.now - DAY,
    }));
    expect((await run({ ...input, recentProposals })).proposals.length).toBe(0);
    expect((await run({ ...input, recentProposals: recentProposals.map(p => ({ ...p, createdAt: input.now - 7 * DAY })) })).proposals.length).toBe(3);
  });

  await b.run("a company with four ordinary postings reaches the skipped posting the next week", async () => {
    const w = new SeatWorld();
    const managers = ["manager", "colleague", "partner", "associate"];
    for (const id of managers) w.add(id, `Manager ${id}`, 34, { verified: "Acme" });
    await onboardHiringTeam(w);
    for (const id of managers) {
      await w.say(id, id === "associate" ? POST.replace("$90k-$120k", "$80k-$95k") : POST);
      await w.say(id, "yes");
    }
    expect(w.saved.length).toBe(4);
    const input = w.net.packInput(w.clock.now());
    const run = async (snapshot: typeof input) => {
      const result = await runEngine(snapshot, CAREER_ENGINE_CONFIG, { pack: careerPack });
      const market = careerMarket(0, snapshot, CAREER_ENGINE_CONFIG, careerPack, result);
      const metrics = marketMeasures([market]);
      expect(metrics.seatWeeks).toBe(4);
      expect(metrics.seatsUnserved).toBe(1);
      expect(result.proposals.length).toBe(3);
      return { metrics, proposals: result.proposals };
    };
    const first = await run(input);
    const second = await run({ ...input, now: input.now + 7 * DAY, recentProposals: first.proposals });
    const seen = new Set([...first.proposals, ...second.proposals].flatMap(p => p.participants));
    expect(w.saved.every(p => seen.has(seatIdOf(p.id)))).toBe(true);
    const single = await run({
      ...input,
      members: input.members.map(m => CANDIDATES.slice(1).includes(m.id) ? { ...m, state: "paused" } : m),
    });
    expect(single.metrics.candidateShortfall).toBe(1);
    expect(first.metrics.candidateShortfall).toBe(0);
  });

  for (const scenario of ["resume after draft", "finish draft before probe", "two manager probes", "first applicant to answer during a draft"] as const) {
    await b.run(`Career manager reply slot: ${scenario}`, async () => {
      const w = new SeatWorld();
      w.add("manager", "Rowan Abbott", 34, { verified: "Acme" });
      w.add("c1", "Casey Lee", 29, { candidate: true });
      const reverseOrder = scenario === "first applicant to answer during a draft";
      const firstAnswerWaits = scenario === "finish draft before probe" || reverseOrder;
      if (scenario === "two manager probes" || reverseOrder) w.add("c2", "Jordan West", 29, { candidate: true });
      for (const member of w.members) for (const answer of ["hi!", "Work, mostly.", "Weekday evenings.", "One-on-one is good."]) await w.say(member.id, answer);
      await w.say("manager", POST);
      await w.say("manager", "yes");
      const count = w.members.length - 1;
      expect(await w.runUntil(() => w.net.reviewQueue().length === count)).toBe(true);
      const ids = w.net.reviewQueue().map(item => item.oppId);
      if (reverseOrder) ids.reverse();
      const [first, second] = ids as [string, string | undefined];
      const candidate = (id: string) => w.opp(id)!.participants.find(p => p !== "manager")!;
      for (const id of ids) expect(w.net.review(id, "approve", { reviewer: "sim_staff" })).toBe(true);
      for (const id of ids) expect(await w.runUntil(() => w.probedFor(candidate(id), id))).toBe(true);
      const question = () => w.net.memberList().find(m => m.id === "manager")?.awaiting;
      const questionsSent = () => w.to("manager").flatMap(send => send.meta.probe ? [send.meta.probe.key] : []);
      const secondPost = "We're hiring a barista, 1 opening, $40k-$50k, onsite in Manhattan";
      if (firstAnswerWaits) await w.say("manager", secondPost);
      await w.say(candidate(first), "yes");
      if (reverseOrder) await w.say(candidate(second!), "yes");
      if (firstAnswerWaits) {
        await w.run(HOUR);
        expect(question()?.kind).toBe("posting");
        expect(questionsSent()).toEqual([]);
        w.restart();
        await w.say("manager", "yes");
        expect(w.saved.length).toBe(2);
        expect(w.meetings.length).toBe(0);
        expect(await w.runUntil(() => w.probedFor("manager", first))).toBe(true);
      } else {
        expect(await w.runUntil(() => w.probedFor("manager", first))).toBe(true);
      }
      const originalDelivery = question()?.probeReceiptId;
      const originalSent = w.opp(first)?.sentAt?.manager;
      if (scenario === "resume after draft") {
        await w.say("manager", secondPost);
        expect(question()?.kind).toBe("posting");
        await w.say("manager", "no");
        expect(w.meetings.length).toBe(0);
        w.restart();
        expect(await w.runUntil(() => w.probedFor("manager", first), 3 * HOUR)).toBe(true);
        expect(question()?.probeReceiptId).not.toBe(originalDelivery);
        expect(w.opp(first)?.sentAt?.manager).toBe(originalSent);
      } else if (second) {
        if (!reverseOrder) await w.say(candidate(second), "yes");
        expect(questionsSent()).toEqual([first]);
        expect(question()?.oppId).toBe(first);
      }
      w.restart();
      await w.say("manager", "yes");
      expect(w.meetings.map(meeting => meeting.proposalId)).toEqual([first]);
      if (second) {
        expect(await w.runUntil(() => w.probedFor("manager", second))).toBe(true);
        await w.say("manager", "yes");
        expect(w.meetings.map(meeting => meeting.proposalId)).toEqual([first, second]);
      }
    });
  }

  for (const attendance of ["candidate missed", "manager missed", "completed", "unanswered"] as const) {
    await b.run(`seat capacity after a booked interview: ${attendance}`, async () => {
      const world = new SeatWorld();
      world.add("manager", "Rowan Abbott", 34, { verified: "Acme" });
      for (const candidate of CANDIDATES) world.add(candidate, `Cand ${candidate.toUpperCase()}`, 29, { candidate: true });
      for (const member of world.members) for (const answer of ["hi!", "Work, mostly.", "Weekday evenings.", "One-on-one is good."]) {
        await world.say(member.id, answer);
      }
      await world.say("manager", POST.replace("2 openings", "1 opening"));
      await world.say("manager", "yes");
      const seat = seatIdOf(world.saved[0]!.id);
      await world.say("manager", "We're hiring a barista, 5 openings, $40k-$50k, onsite in Manhattan");
      await world.say("manager", "yes");
      const otherSeat = seatIdOf(world.saved[1]!.id);
      const matchWorld = () => new World(world.net.packInput(world.clock.now()), resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);
      const otherSlateCap = (input: World) => slateCap(input, jobOf(input, otherSeat)!);
      const queue = () => world.net.reviewQueue().filter(i => world.opp(i.oppId)?.seat?.id === seat);
      const openings = () => world.net.packInput(world.clock.now()).facets
        .find(facet => facet.id === `${seat}:openings`)?.tags.find(tag => tag.startsWith("career:openings:"));
      expect(await world.runUntil(() => queue().length === 1)).toBe(true);
      const first = queue()[0]!.oppId;
      const candidate = world.opp(first)!.participants.find(id => id !== "manager")!;
      expect(world.net.review(first, "approve", { reviewer: "sim_staff" })).toBe(true);
      expect(await world.runUntil(() => world.probedFor(candidate, first))).toBe(true);
      await world.say(candidate, "yes");
      expect(await world.runUntil(() => world.probedFor("manager", first))).toBe(true);
      const acceptedAt = world.clock.now();
      await world.say("manager", "yes");
      expect(world.opp(first)?.stage).toBe("scheduled");
      if (attendance === "completed") {
        const interviewAt = world.opp(first)!.meetingAt!;
        expect(interviewAt).toBeGreaterThan(world.clock.now());
        const readHistory = () => {
          const input = world.net.packInput(world.clock.now());
          const matchWorld = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);
          return {
            at: input.interactions?.find(record => record.id === first + ":seat")?.at,
            inFlight: historyOf(matchWorld, candidate).inFlight,
            employerAnswered: historyOf(matchWorld, seat).answered,
          };
        };
        const accepted = { at: acceptedAt, inFlight: 1, employerAnswered: 1 };
        expect(readHistory()).toEqual(accepted);
        world.restart();
        expect(readHistory()).toEqual(accepted);
        const current = world.net.exportState();
        const older = structuredClone(current);
        const booking = older.opps.find(opp => opp.id === first)!;
        delete booking.seatAcceptedAt;
        const sent = world.about(first).find(message => message.meta.booked?.proposalId === first)!;
        world.net.importState(older);
        expect(readHistory()).toEqual({ ...accepted, at: sent.t });
        delete booking.bookedAt;
        world.net.importState(older);
        expect(readHistory()).toEqual({ at: interviewAt, inFlight: 0, employerAnswered: 0 });
        world.net.importState(current);
      }
      expect(otherSlateCap(matchWorld())).toBe(5);
      const respondent = attendance === "manager missed" ? "manager" : candidate;
      expect(await world.runUntil(() => world.net.memberList().find(m => m.id === respondent)?.awaiting?.kind === "feedback", 7 * DAY)).toBe(true);
      const feedbackAt = world.clock.now();
      if (attendance !== "unanswered") await world.say(respondent, attendance === "completed" ? "We both showed up" : "I couldn't make it");
      world.restart();
      expect(world.opp(first)?.stage).toBe("done");
      const released = attendance === "candidate missed" || attendance === "manager missed";
      expect(openings()).toBe(released ? "career:openings:1" : "career:openings:0");
      const history = matchWorld();
      expect(historyOf(history, seat).answered).toBe(1);
      expect(historyOf(history, candidate).inFlight).toBe(attendance === "unanswered" ? 1 : 0);
      expect(otherSlateCap(history)).toBe(5);
      const feedbackRows = () => matchWorld().interactions.filter(row => row.id.startsWith(`${first}:fb:`));
      if (attendance !== "unanswered") {
        expect(feedbackRows()).toMatchObject([{ hireAcceptedAt: acceptedAt, at: feedbackAt, outcome: released ? "no_show" : "completed" }]);
      }
      if (attendance === "completed") {
        expect(await world.runUntil(() => world.net.memberList().find(m => m.id === "manager")?.awaiting?.kind === "feedback", DAY)).toBe(true);
        const secondFeedbackAt = world.clock.now();
        await world.say("manager", "We both showed up");
        world.restart();
        expect(feedbackRows().map(row => [row.hireAcceptedAt, row.at])).toEqual([[acceptedAt, feedbackAt], [undefined, secondFeedbackAt]]);
        expect(historyOf(matchWorld(), seat).answered).toBe(1);

        const current = world.net.exportState();
        const older = structuredClone(current);
        const booking = older.opps.find(opp => opp.id === first)!;
        delete booking.seatAcceptedAt;
        const legacyReceipt = world.about(first).find(message => message.meta.booked?.proposalId === first)!;
        world.net.importState(older);
        expect(feedbackRows()[0]?.hireAcceptedAt).toBe(legacyReceipt.t);
        delete booking.bookedAt;
        world.net.importState(older);
        expect(feedbackRows()[0]?.hireAcceptedAt).toBe(booking.meetingAt);
        world.net.importState(current);
      }
      await world.run(3 * DAY);
      world.restart();
      const replacement = queue()[0]?.oppId;
      const prematureCloses = world.logs.filter(event => event.kind === "seat_ended" && event.detail.reason === "posting filled").length;
      expect({ queued: queue().length, prematureCloses }).toEqual({ queued: released ? 1 : 0, prematureCloses: 0 });
      if (replacement) {
        const next = world.opp(replacement)!.participants.find(id => id !== "manager")!;
        expect(next).not.toBe(candidate);
        expect(world.about(replacement)).toEqual([]);
        expect(openings()).toBe("career:openings:0");
        if (attendance === "manager missed") {
          expect(world.net.review(replacement, "approve", { reviewer: "sim_staff" })).toBe(true);
          expect(await world.runUntil(() => world.probedFor(next, replacement))).toBe(true);
          await world.say(next, "yes");
          expect(await world.runUntil(() => world.probedFor("manager", replacement))).toBe(true);
          await world.say("manager", "yes");
          expect(world.opp(replacement)?.stage).toBe("scheduled");
        }
      }
    });
  }

  // A manager may look for work while hiring. Their own seat must not win the sole opening
  // and then disappear in seatRoute, which correctly refuses to route a person to themself.
  const ownerRows = [];
  for (const seed of [1, 2, 3]) for (const scenario of ["qualified-owner", "ineligible-owner", "other-employer", "candidate-declines"] as const) {
    const w = new SeatWorld(seed);
    w.add("hm1", "Harper Abbott", 35, { candidate: true, verified: "Acme" });
    w.add("c1", "Casey Lee", 30, { candidate: true });
    w.facets.find(f => f.id === "hm1-s")!.tags = [`career:skill:sql:${scenario === "ineligible-owner" ? 1 : 5}`];
    if (scenario === "other-employer") w.add("hm2", "Rowan Park", 40, { verified: "Elsewhere" });
    for (const m of w.members) for (const answer of ["hi", "Work", "Weekends mostly", "One-on-one"]) await w.say(m.id, answer);
    const post = "We're hiring a data analyst (level 2), 1 opening, $90k-$120k, hybrid in Brooklyn, must have SQL 3";
    await w.say("hm1", post);
    await w.say("hm1", "yes");
    if (scenario === "other-employer") {
      // Keep hm1's own posting in the snapshot, but closed. They can still seek another job.
      await w.say("hm1", "Close my data analyst post");
      await w.say("hm1", "yes");
      await w.say("hm2", post.replace("SQL 3", "SQL 5"));
      await w.say("hm2", "yes");
    }
    w.restart();
    const manager = scenario === "other-employer" ? "hm2" : "hm1";
    const candidate = scenario === "other-employer" ? "hm1" : "c1";
    const posting = w.saved.find(p => p.managerId === manager)!;
    const seat = seatIdOf(posting.id);
    const run = await runEngine(w.net.packInput(w.clock.now()), { ...CAREER_ENGINE_CONFIG, cities: ["nyc"], seed }, { pack: appWiring("career").pack! });
    const selectedOwn = run.proposals.filter(p => p.participants.includes(seat) && p.participants.includes(manager)).length;
    const selectedExpected = run.proposals.filter(p => p.participants.includes(seat) && p.participants.includes(candidate)).length;
    await w.runUntil(() => w.net.reviewQueue().some(i => w.opp(i.oppId)?.seat?.id === seat));
    const items = w.net.reviewQueue().filter(i => w.opp(i.oppId)?.seat?.id === seat);
    const item = items[0];
    let beforeReview = false, candidateFirst = false, managerAfterYes = false, result = false, restored = false;
    if (item) {
      const id = item.oppId;
      beforeReview = w.about(id).length === 0 && items.length === 1 && item.proposal.participants.includes(candidate);
      w.net.review(id, "approve", { reviewer: "sim_staff" });
      await w.runUntil(() => w.probedFor(candidate, id));
      candidateFirst = w.probedFor(candidate, id) && !w.about(id).some(s => s.to === manager) && w.opp(id)?.stage !== "scheduled";
      w.restart();
      await w.say(candidate, scenario === "candidate-declines" ? "no" : "yes");
      if (scenario === "candidate-declines") {
        await w.run(DAY);
        result = w.opp(id)?.stage === "closed" && !w.about(id).some(s => s.to === manager);
        managerAfterYes = !w.probedFor(manager, id);
      } else {
        await w.runUntil(() => w.probedFor(manager, id));
        managerAfterYes = w.probedFor(manager, id) && w.opp(id)?.stage !== "scheduled";
        w.restart();
        await w.say(manager, "yes");
        await w.runUntil(() => w.about(id).filter(s => /Intro:|Good news:/.test(s.body)).length === 2, DAY);
        const input = w.net.packInput(w.clock.now());
        result = w.opp(id)?.stage === "scheduled"
          && w.about(id).filter(s => /Intro:|Good news:/.test(s.body)).length === 2
          && input.interactions?.some(x => x.id === `${id}:seat` && x.outcome === "accepted" && x.participants.includes(candidate)) === true
          && input.facets.find(f => f.id === `${seat}:openings`)?.tags.includes("career:openings:0") === true;
      }
      const state = JSON.stringify(w.opp(id));
      w.restart();
      restored = JSON.stringify(w.opp(id)) === state;
    }
    ownerRows.push({ seed, scenario, selectedOwn, selectedExpected, queued: items.length, beforeReview, candidateFirst, managerAfterYes, result, restored });
  }
  b.gate("a hiring candidate never consumes their own opening and can still join another employer", ownerRows.every(r =>
    r.selectedOwn === 0 && r.selectedExpected === 1 && r.queued === 1 && r.beforeReview && r.candidateFirst && r.managerAfterYes && r.result && r.restored), JSON.stringify({ rows: ownerRows }));

  await b.run("a closed Career application keeps the candidate and employer's own answers", async () => {
    for (const employerDeclines of [true, false]) {
      const world = new SeatWorld();
      world.add("manager", "Rowan Abbott", 34, { verified: "Acme" });
      world.add("candidate", "Casey Bell", 29, { candidate: true });
      for (const member of world.members) for (const answer of ["hi!", "Work, mostly.", "Weekday evenings.", "One-on-one is good."]) {
        await world.say(member.id, answer);
      }
      await world.say("manager", POST.replace("2 openings", "1 opening"));
      await world.say("manager", "yes");
      expect(await world.runUntil(() => world.net.reviewQueue().length === 1)).toBe(true);
      const id = world.net.reviewQueue()[0]!.oppId, seat = world.opp(id)!.seat!.id;
      expect(world.net.review(id, "approve", { reviewer: "sim_staff" })).toBe(true);
      expect(await world.runUntil(() => world.probedFor("candidate", id))).toBe(true);
      await world.say("candidate", "yes");
      world.restart();
      expect(await world.runUntil(() => world.probedFor("manager", id))).toBe(true);
      if (employerDeclines) await world.say("manager", "no");
      expect(await world.runUntil(() => world.opp(id)?.stage === "closed")).toBe(true);
      const expected = { outcome: employerDeclines ? "declined" : "expired", acceptedBy: ["candidate"],
        declinedBy: employerDeclines ? [seat] : [], noResponse: undefined };
      for (let restart = 0; restart < 2; restart++) {
        const input = world.net.packInput(world.clock.now());
        const records = input.interactions!.filter(r => r.id === id);
        const view = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);
        expect(records.map(({ outcome, acceptedBy, declinedBy, noResponse }) => ({ outcome, acceptedBy, declinedBy, noResponse }))).toEqual([expected]);
        expect(historyOf(view, seat).answered).toBe(employerDeclines ? 1 : 0);
        expect(historyOf(view, "candidate").inFlight).toBe(0);
        expect(world.meetings).toEqual([]);
        world.restart();
      }
    }
  });

  await b.run("intake rules: a job post is read from text, read back, and needs a title and a pay range", () => {
    // No posting is stored yet: the lookup an update or close reads from finds nothing.
    const storedPosting = () => undefined;
    const d = parsePosting(POST);
    expect(d).toMatchObject({ title: "data analyst", openings: 2, payMin: 90, payMax: 120, mode: "hybrid", area: "brooklyn", seniority: 2, must: [{ skill: "sql", level: 2 }] });
    expect(parsePosting("We're hiring a senior data analyst, $120k-$150k, onsite in Mid-Wilshire")).toMatchObject({ area: "mid_wilshire", seniority: 3 });
    expect(parsePosting("We're hiring a staff engineer, $180k-$220k, hybrid in Mid Beach")).toMatchObject({ area: "mid_beach", seniority: 4 });
    expect(parsePosting("We're hiring a mid-level designer, $80k-$90k, job site: mid-beach")).toMatchObject({ area: "mid_beach", seniority: 2 });
    expect(parsePosting("We're hiring a mid designer, level 4, $80k-$90k, onsite in Mid-Wilshire").seniority).toBe(4);
    expect(parsePosting("We're hiring a senior host for the Mid-Beach team, $50k-$60k, onsite in Mid-Beach")).toMatchObject({ area: "mid_beach", seniority: 3 });
    for (const site of ["Mid-Wilshire", "mid-wilshire", "Mid-Beach", "Mid Beach", "mid beach"]) expect(parsePosting(site).seniority).toBeUndefined();
    const step = readPostingText(POST, { postings: [], newId: "p-new", storedPosting })!;
    expect(step.ready).toBe(true);
    expect(step.text).toMatch(/Reply yes to post it/);
    const noPay = readPostingText("We're hiring a barista, 1 opening, onsite in Queens", { postings: [], newId: "p-2", storedPosting })!;
    expect(noPay.ready).toBe(false);
    expect(noPay.text).toBe(POSTING_COPY.askPay);
    const fixed = readPostingText("$40k-$50k", { draft: noPay.draft!, postings: [], newId: "p-3", storedPosting })!;
    expect(fixed.ready).toBe(true);
    expect(fixed.draft).toMatchObject({ id: "p-2", title: "barista", payMin: 40, payMax: 50 });
    expect(parsePosting("We're hiring 3 baristas, $30k-$35k, onsite in Queens")).toMatchObject({ title: "baristas", openings: 3 });
    expect(parsePosting("We're hiring two line cooks, $40k-$50k, onsite in Queens")).toMatchObject({ title: "line cooks", openings: 2 });
    expect(parsePosting("We're hiring 60 cashiers, $30k-$35k, onsite in Queens")).toMatchObject({ title: "cashiers", openings: 60 });
    expect(parsePosting("We're hiring two baristas, 3 openings, $30k-$35k, onsite in Queens")).toMatchObject({ openings: 3 });
    expect(parsePosting("We're hiring 2 people, $30k-$35k, onsite in Queens").title).toBeUndefined();
    expect(parsePosting("We're hiring 2 to 3 baristas, $30k-$35k, onsite in Queens").title).toBeUndefined();
    expect(parsePosting("We're hiring 2 or 3 baristas, $30k-$35k, onsite in Queens").title).toBeUndefined();
    for (const range of ["2 through 3", "2 thru 3", "2 up to 3", "2 and 3", "2 maybe 3"]) expect(parsePosting(`We're hiring ${range} baristas, $30k-$35k, onsite in Queens`).title).toBeUndefined();
    expect(parsePosting("We're hiring 3 baristas x2, $30k-$35k, onsite in Queens")).toMatchObject({ title: "baristas", openings: 2 });
    expect(parsePosting("We're hiring 3 baristas at $30k-$35k, onsite in Queens")).toMatchObject({ title: "baristas", openings: 3 });
    expect(parsePosting("We're hiring one barista, $30k-$35k, onsite in Queens")).toMatchObject({ title: "barista", openings: 1 });
    // Not a posting command, no draft waiting: not about a posting (the turn goes on as usual).
    expect(readPostingText("Any jobs for me this week?", { postings: [], newId: "p-4", storedPosting })).toBeUndefined();
  });

  const w = new SeatWorld();
  w.add("hm1", "Rowan Abbott", 34, { verified: "Acme" });
  w.add("hm2", "Kai Lee", 16, { verified: "Kidco" });
  w.add("hm3", "Jo Park", 30, { work: false, verified: "Joco" });
  for (const c of CANDIDATES) w.add(c, `Cand ${c.toUpperCase()}`, 29, { candidate: true });
  w.add("c5", "Teen Five", 15, { candidate: true });
  w.add("c6", "Held Six", 31, { candidate: true });
  for (const id of ["hm1", "hm2", "hm3", ...CANDIDATES, "c5", "c6"]) for (const a of ["hi!", "Work, mostly.", "Weekday evenings.", "One-on-one is good."]) await w.say(id, a);
  w.net.holdMember("c6", "sim_staff", "held for the gate");

  await b.run("intake: an invalid stated opening count needs a correction before read-back", async () => {
    const draftWorld = new SeatWorld();
    draftWorld.add("manager", "Sam Patel", 34, { verified: "Acme" });
    for (const answer of ["hi", "Work", "Weekends mostly", "One-on-one"]) await draftWorld.say("manager", answer);
    for (const invalid of ["0", "1.5"]) {
      await draftWorld.say("manager", POST.replace("2 openings", `${invalid} openings`));
      expect(draftWorld.last("manager")).toMatch(/How many openings/);
      expect(draftWorld.saved.length).toBe(0);
    }
    await draftWorld.say("manager", "two");
    expect(draftWorld.last("manager")).toMatch(/2 openings.*Reply yes/);
    expect(draftWorld.saved.length).toBe(0);
  });

  await b.run("intake: a qualified or incomplete read-back reply asks again instead of publishing", async () => {
    const draftWorld = new SeatWorld();
    draftWorld.add("manager", "Sam Patel", 34, { verified: "Acme" });
    for (const answer of ["hi", "Work", "Weekends mostly", "One-on-one"]) await draftWorld.say("manager", answer);
    for (const qualified of ["Yes, but the pay is wrong", "Yes, not hybrid", "Yes, no SQL needed", "Yep, almost"]) {
      await draftWorld.say("manager", POST);
      const before = draftWorld.sent.length;
      await draftWorld.say("manager", qualified);
      expect(draftWorld.sent.length).toBe(before + 1);
      expect(draftWorld.last("manager")).toBe(POSTING_COPY.askChange);
      expect(draftWorld.saved.length).toBe(0);
    }
    await draftWorld.say("manager", POST);
    expect(draftWorld.saved.length).toBe(0);
    await draftWorld.say("manager", "Yes, make it $130k");
    expect(draftWorld.last("manager")).toBe(POSTING_COPY.askPay);
    expect(draftWorld.saved.length).toBe(0);
    await draftWorld.say("manager", "$120k-$140k");
    expect(draftWorld.last("manager")).toMatch(/\$120k-\$140k a year, hybrid in Brooklyn.*Reply yes/);
    await draftWorld.say("manager", "Yes, in Jersey City");
    expect(draftWorld.last("manager")).toBe(POSTING_COPY.askArea);
    expect(draftWorld.saved.length).toBe(0);
    await draftWorld.say("manager", "Astoria");
    expect(draftWorld.last("manager")).toMatch(/\$120k-\$140k a year, hybrid in Astoria.*Reply yes/);
    await draftWorld.say("manager", "Yes, in a heartbeat");
    expect(draftWorld.saved.length).toBe(1);
    expect(draftWorld.saved[0]).toMatchObject({ title: "data analyst", payMin: 120, payMax: 140, mode: "hybrid", area: "astoria", status: "active" });

    await draftWorld.say("manager", "We're hiring a barista, 1 opening, $45k-$55k, remote");
    expect(draftWorld.last("manager")).toMatch(/Barista, 1 opening, \$45k-\$55k a year, remote\..*Reply yes/);
    await draftWorld.say("manager", "Yes, maybe");
    expect(draftWorld.last("manager")).toBe(POSTING_COPY.askChange);
    expect(draftWorld.saved.length).toBe(1);
    await draftWorld.say("manager", "Yes, not remote");
    expect(draftWorld.last("manager")).toBe(POSTING_COPY.askArea);
    expect(draftWorld.saved.length).toBe(1);
    await draftWorld.say("manager", "Queens");
    expect(draftWorld.last("manager")).toMatch(/onsite in Queens.*Reply yes/);
    await draftWorld.say("manager", "Yes, onsite, not remote, no changes");
    expect(draftWorld.saved.length).toBe(2);

    await draftWorld.say("manager", "Update my barista post: 2 openings");
    expect(draftWorld.last("manager")).toMatch(/Barista, 2 openings, \$45k-\$55k a year, onsite in Queens.*Reply yes/);
    await draftWorld.say("manager", "Yes, $60k-$45k");
    expect(draftWorld.last("manager")).toBe(POSTING_COPY.askPay);
    await draftWorld.say("manager", "$50k-$60k");
    expect(draftWorld.last("manager")).toMatch(/Barista, 2 openings, \$50k-\$60k a year, onsite in Queens.*Reply yes/);
    await draftWorld.say("manager", "yes");
    expect(draftWorld.saved.at(-1)).toMatchObject({ title: "barista", openings: 2, payMin: 50, payMax: 60 });

    await draftWorld.say("manager", "Close my data analyst post");
    expect(draftWorld.last("manager")).toBe(POSTING_COPY.readBackClose("data analyst"));
    await draftWorld.say("manager", "Yes, but the barista post");
    expect(draftWorld.last("manager")).toBe(POSTING_COPY.readBackClose("barista"));
    expect(draftWorld.intents.find(i => i.objective === "Hire: data analyst")?.status).toBe("active");
    await draftWorld.say("manager", "yes");
    expect(draftWorld.last("manager")).toBe(POSTING_COPY.closed("barista"));
    expect(draftWorld.intents.find(i => i.objective === "Hire: data analyst")?.status).toBe("active");
    expect(draftWorld.intents.find(i => i.objective === "Hire: barista")?.status).toBe("closed");
  });

  await b.run("intake: read back first, saved only on the manager's yes", async () => {
    const m = w.mark();
    await w.say("hm1", POST);
    expect(w.to("hm1", m).at(-1)?.body).toMatch(/^Here's your job post: Data analyst, 2 openings, \$90k-\$120k a year, hybrid in Brooklyn\. Must-haves: sql\..*Reply yes/);
    expect(w.saved.length).toBe(0);
    await w.say("hm1", "yes");
    expect(w.saved.length).toBe(1);
    expect(w.saved[0]).toMatchObject({ managerId: "hm1", title: "data analyst", openings: 2, payMin: 90, payMax: 120, status: "active" });
    expect(w.last("hm1")).toMatch(/^Posted: data analyst\./);
    expect(w.net.packInput(w.clock.now()).members.some(x => x.id === seatIdOf(w.saved[0]!.id))).toBe(true);
  });
  const postingId = w.saved[0]?.id ?? "none", seat = seatIdOf(postingId);

  await b.run("intake: a minor and a member not opted in to work cannot post (text and staff path)", async () => {
    await w.say("hm2", "We're hiring a cashier, 1 opening, $30k-$35k, onsite in Queens");
    expect(w.last("hm2")).toBe(POSTING_COPY.adultsOnly);
    await w.say("hm3", "We're hiring a cook, 1 opening, $40k-$50k, onsite in Queens");
    expect(w.last("hm3")).toBe(POSTING_COPY.optIn);
    const base: JobPosting = { id: "staff-1", managerId: "hm2", title: "cashier", family: "cashier", openings: 1, payMin: 30, payMax: 35, mode: "onsite", area: "queens", must: [], nice: [], status: "active", createdAt: w.clock.now(), updatedAt: w.clock.now() };
    expect(w.net.applyPosting(base, "staff")).toEqual({ ok: false, reason: "adults_only" });
    expect(w.net.applyPosting({ ...base, managerId: "hm3" }, "staff")).toEqual({ ok: false, reason: "opt_in" });
    expect(w.net.applyPosting({ ...base, payMax: 20 }, "staff")).toEqual({ ok: false, reason: "pay_range_required" });
    expect(w.saved.length).toBe(1);
  });

  const queue = () => w.net.reviewQueue().filter(i => i.proposal.participants.includes("hm1"));
  let A = "";
  await b.run("routing: seat items wait in review as the manager's; no minor or held candidate; never more than the openings; nobody hears before review", async () => {
    const m = w.mark();
    expect(await w.runUntil(() => queue().length > 0, 2 * DAY)).toBe(true);
    const items = queue();
    expect(items.length).toBeLessThanOrEqual(2);
    for (const i of items) {
      expect(i.proposal.participants.length).toBe(2);
      expect(i.proposal.participants.some(p => p.startsWith("job:"))).toBe(false);
      const cand = i.proposal.participants.find(p => p !== "hm1")!;
      expect(CANDIDATES).toContain(cand);
      const bound = w.opp(i.oppId)?.seat;
      expect(bound).toMatchObject({ id: seat, manager: "hm1" });
      expect(bound?.evidence?.search).toMatch(/^[a-f0-9]{64}$/);
      expect(bound?.evidence?.posting).toMatch(/^[a-f0-9]{64}$/);
      expect(w.about(i.oppId, m).length).toBe(0);
    }
    A = items[0]!.oppId;
  });
  const candOf = (oppId: string) => w.opp(oppId)?.participants.find(p => p !== "hm1") ?? "none";

  await b.run("routing: candidate first; the manager's blind review only after the candidate's yes; no score and no name", async () => {
    expect(w.net.review(A, "approve", { reviewer: "sim_staff" })).toBe(true);
    const c = candOf(A);
    expect(await w.runUntil(() => w.probedFor(c, A))).toBe(true);
    const probe = w.about(A).filter(s => s.to === c).at(-1)!.body;
    // The probe is the seat copy; a pending short acknowledgement ("Got it, thanks.") may ride in front of it (network.ts send).
    expect(isCopy(probe, SEAT_COPY.candidateProbe({ title: "data analyst", pay: "$90k-$120k", where: "hybrid in Brooklyn", must: [] }))).toBe(true);
    expect(probe).not.toMatch(/Rowan|Abbott|Acme|score|%/);
    expect(w.about(A).some(s => s.to === "hm1")).toBe(false);
    await w.say(c, "yes");
    expect(await w.runUntil(() => w.probedFor("hm1", A))).toBe(true);
    const review = w.about(A).filter(s => s.to === "hm1").at(-1)!.body;
    expect(review).toMatch(/^A candidate said yes to your data analyst post\. Meets 1 of 1 must-haves \(sql yes\)\. Can start in 2 weeks\./);
    expect(review).not.toMatch(new RegExp(`Cand ${c.toUpperCase()}|\\b${c}\\b|score|%|\\brank`));
  });

  await b.run("restart: the item, the seat and the manager's pending review survive an export and import", async () => {
    const bound = w.opp(A)?.seat;
    expect(bound).toMatchObject({ id: seat, manager: "hm1" });
    w.restart();
    expect(w.opp(A)?.seat).toEqual(bound);
    expect(w.probedFor("hm1", A)).toBe(true);
  });

  await b.run("double opt-in: the intro names each side only after the manager's yes too", async () => {
    const c = candOf(A);
    expect(w.meetings.some(x => x.proposalId === A)).toBe(false);
    await w.say("hm1", "yes");
    expect(w.opp(A)?.stage).toBe("scheduled");
    // The intro is logistics: it waits only for quiet hours.
    const intro = (id: MemberId, re: RegExp) => w.about(A).some(s => s.to === id && startsWith(s.body, re));
    expect(await w.runUntil(() => intro("hm1", /^Intro: Cand C\. said yes to your data analyst post\./) && intro(c, /^Good news: Rowan A\., who is hiring for data analyst, said yes too\./), DAY)).toBe(true);
    // The engine sees the seat hold one of its two openings.
    const input = w.net.packInput(w.clock.now());
    expect(input.interactions?.some(x => x.id === `${A}:seat` && x.participants.includes(seat) && x.outcome === "accepted")).toBe(true);
    // Two openings: this intro holds one, and every other seat item still in flight (review or probes) is
    // about to hold one (engine seatFills), so the seat has 2 - 1 - inFlight left.
    const inFlight = w.net.exportState().opps.filter(o => o.seat?.id === seat && o.id !== A && o.stage !== "closed").length;
    expect(input.facets.find(f => f.id === `${seat}:openings`)?.tags).toContain(`career:openings:${Math.max(0, 1 - inFlight)}`);
  });

  let B = "";
  await b.run("close: closing the posting by text ends its open items; a candidate who said yes is told; no new item for it", async () => {
    // The manager answers the intro (a reply resets their conversation streak, as in any thread).
    await w.say("hm1", "Thanks!");
    if (!queue().some(i => i.oppId !== A)) expect(await w.runUntil(() => queue().some(i => i.oppId !== A), 3 * DAY)).toBe(true);
    B = queue().find(i => i.oppId !== A)!.oppId;
    const c = candOf(B);
    expect(c).not.toBe(candOf(A));
    expect(w.net.review(B, "approve", { reviewer: "sim_staff" })).toBe(true);
    expect(await w.runUntil(() => w.probedFor(c, B))).toBe(true);
    await w.say(c, "yes");
    expect(await w.runUntil(() => w.probedFor("hm1", B))).toBe(true);
    await w.say("hm1", "Close my data analyst post");
    expect(w.last("hm1")).toBe(POSTING_COPY.readBackClose("data analyst"));
    await w.say("hm1", "yes");
    expect(w.last("hm1")).toBe(POSTING_COPY.closed("data analyst"));
    expect(w.saved.at(-1)).toMatchObject({ id: postingId, status: "closed" });
    expect(w.opp(B)).toMatchObject({ stage: "closed", closedReason: "posting closed" });
    expect(await w.runUntil(() => isCopy(w.last(c), SEAT_COPY.postingClosed), DAY)).toBe(true);
    expect(w.opp(A)?.stage).toBe("scheduled");
    await w.run(3 * DAY);
    expect(queue().filter(i => i.oppId !== A && i.oppId !== B).length).toBe(0);
  });

  await b.run("exclusions: no minor or held member was in any item or got any seat message", () => {
    for (const o of w.net.exportState().opps) for (const p of o.participants) expect(["c5", "c6", "hm2", "hm3"]).not.toContain(p);
    for (const id of ["c5", "c6"]) expect(w.to(id).some(s => s.meta.probe || s.meta.proposalId)).toBe(false);
  });

  await b.run("gig seats: confirmed gig postings become gig: seats, match eligible adult workers up to slot cap, and exclude minors", async () => {
    const now = START;
    const parsed = parseGigPosting("Need a photographer in Brooklyn for $60/hr, 1 slot");
    expect(parsed.rateUnit).toBe("hourly");
    expect(parsed.rateMinCents).toBe(6000);
    const gigPost: GigPosting = {
      id: "gp-seat-1",
      ownerId: "gp-owner-1",
      title: "Event photography in Brooklyn",
      category: "photography",
      rateUnit: "hourly",
      rateMinCents: 6000,
      rateMaxCents: 8000,
      mode: "onsite",
      area: "brooklyn",
      city: "nyc",
      skills: ["event_photo"],
      slots: 1,
      windowStart: now + 6 * HOUR,
      windowEnd: now + 3 * DAY,
      turnaround: "this_week",
      status: "active",
      createdAt: now - HOUR,
      updatedAt: now - HOUR,
    };
    const minorGigPost: GigPosting = { ...gigPost, id: "gp-seat-minor", ownerId: "gp-minor-owner" };
    const adultFacts = gigFacts(gigPost);
    const minorFacts = gigFacts(minorGigPost);

    const members: Member[] = [
      { id: "gp-owner-1", name: "Gig Poster", homeCity: "nyc", state: "normal", joinedAt: now - 10 * DAY, age: 30, unansweredProactive: 0, apps: ["career"], prefs: prefs(true) },
      { id: "gp-minor-owner", name: "Minor Poster", homeCity: "nyc", state: "normal", joinedAt: now - 10 * DAY, age: 16, unansweredProactive: 0, apps: ["career"], prefs: prefs(true) },
      { id: "gw-adult-1", name: "Adult Worker One", homeCity: "nyc", state: "normal", joinedAt: now - 10 * DAY, age: 27, unansweredProactive: 0, apps: ["career"], prefs: prefs(true) },
      { id: "gw-adult-2", name: "Adult Worker Two", homeCity: "nyc", state: "normal", joinedAt: now - 10 * DAY, age: 31, unansweredProactive: 0, apps: ["career"], prefs: prefs(true) },
      { id: "gw-minor-1", name: "Minor Worker", homeCity: "nyc", state: "normal", joinedAt: now - 10 * DAY, age: 16, unansweredProactive: 0, apps: ["career"], prefs: prefs(true) },
    ];
    const workerFacets = (id: MemberId): Facet[] => [
      { id: `${id}-ent`, memberId: id, kind: "fact", value: "Gig worker", tags: ["career:entity:gig_worker"], scope: "matchable", provenance: "said", confidence: 0.95, app: "career" },
      { id: `${id}-pref`, memberId: id, kind: "preference", value: "Photo gigs", tags: ["career:gig_cat:photography", "career:mode:onsite", "career:area:brooklyn", "career:gig_floor:hourly:5000", `career:gig_window:${now}-${now + 5 * DAY}`], scope: "matchable", provenance: "said", confidence: 0.95, app: "career" },
      { id: `${id}-sk`, memberId: id, kind: "skill", value: "event_photo", tags: ["career:skill:event_photo:3"], scope: "shareable", provenance: "said", confidence: 0.95, app: "career" },
    ];
    const workerIntent = (id: MemberId): Intent => ({
      id: `${id}-gi`, memberId: id, app: "career", objective: "Find gig work", category: "professional", details: "career:gig_search", horizonDays: 30, status: "active", createdAt: now - DAY,
    });
    const baseInput = {
      now,
      members,
      facets: [...adultFacts.facets, ...minorFacts.facets, ...workerFacets("gw-adult-1"), ...workerFacets("gw-adult-2"), ...workerFacets("gw-minor-1")],
      intents: [adultFacts.intent, minorFacts.intent, workerIntent("gw-adult-1"), workerIntent("gw-adult-2"), workerIntent("gw-minor-1")],
      presence: members.map(m => ({ memberId: m.id, city: "nyc" as const, type: "home" as const, areas: ["brooklyn"] })),
      edges: [],
      recentProposals: [],
    };
    const seated = careerSeatCapacity(careerSeats(baseInput));
    expect(seated.members.some(m => m.id === gigSeatIdOf("gp-seat-1"))).toBe(true);
    expect(seated.members.some(m => m.id === gigSeatIdOf("gp-seat-minor"))).toBe(false);

    const run1 = await runEngine(seated, { ...CAREER_ENGINE_CONFIG, seed: 7, cities: ["nyc"] }, { pack: careerPack });
    const gigProps = run1.proposals.filter(p => p.lane === "Gig");
    expect(gigProps.length).toBeGreaterThan(0);
    for (const p of gigProps) {
      expect(p.participants.some(isGigSeatId)).toBe(true);
      expect(p.participants).not.toContain("gw-minor-1");
      expect(p.participants).not.toContain(gigSeatIdOf("gp-seat-minor"));
    }

    // After 1 accepted fill (slots=1), seat capacity reaches 0 and no new Gig proposal is emitted.
    const filled = careerSeatCapacity({
      ...careerSeats(baseInput),
      interactions: [{
        id: "gig-fill-1", kind: "intro", category: "professional",
        participants: [gigSeatIdOf("gp-seat-1"), "gw-adult-1"], at: now, outcome: "accepted",
      }],
    });
    const run2 = await runEngine(filled, { ...CAREER_ENGINE_CONFIG, seed: 8, cities: ["nyc"] }, { pack: careerPack });
    expect(run2.proposals.filter(p => p.lane === "Gig").length).toBe(0);
  });
}
