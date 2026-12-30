import { describe, expect, test } from "vitest";
import {
  DAY,
  HOUR,
  MINUTE,
  SimClock,
  type Facet,
  type Intent,
  type Member,
  type MemberId,
  type NetworkContext,
  type Presence,
  type SimMessage,
  type SimMeta,
} from "@thenetwork/core";
import { CAREER_ENGINE_CONFIG } from "../../engine/src/packs/career/index.ts";
import { careerSeats, seatIdOf } from "../../engine/src/packs/career/seats.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import {
  CompositeExternalRecProvider,
  EventbriteEventsProvider,
  isSinglesEventCandidate,
  LumaEventsProvider,
  MeetupEventsProvider,
  parseEventbriteCityJsonLd,
  parseLumaPublicCityHtml,
  PartifulMemberEventsProvider,
  SinglesCuratedEventsProvider,
  type ExternalRecFetchContext,
  type ExternalRecFetchFn,
  type ExternalRecProvider,
} from "../../platform/src/external-recs/index.ts";
import { postingFacts, type JobPosting } from "../src/jobs.ts";
import { ConsentNetwork, type NetworkOptions } from "../src/network.ts";
import { appWiring } from "../service/packs.ts";
import { Mini, START } from "./mini.ts";

function addPastMeeting(w: Mini, oppId: string, pair: [MemberId, MemberId], category: "romance" | "professional" = "professional") {
  const state = w.net.exportState();
  const now = w.clock.now();
  state.opps.push({
    id: oppId,
    origin: "engine",
    kind: "intro",
    category,
    objective: "coffee",
    detail: "coffee",
    stage: "done",
    participants: [...pair],
    alternates: [],
    primed: [],
    status: pair.map(id => [id, "yes"] as [MemberId, "yes"]),
    explanations: {},
    bookedTold: [...pair],
    createdAt: now - 24 * HOUR,
    deadline: now - 3 * HOUR,
    meetingAt: now - 4 * HOUR,
    score: 0.8,
    generator: "fixture",
    components: {
      fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0,
      activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0,
    },
    exploration: false,
    sameDay: false,
    contacted: [...pair],
    reminded: [],
    feedbackFrom: [],
    tags: [],
    replacements: 0,
  });
  w.net.importState(state);
}

describe("P1: safety report on newly-turned-on app (stage === 'new')", () => {
  test("first text reporting harassment on a stage='new' app files/clarifies safety report instead of welcome blurb", async () => {
    const w = new Mini(
      [
        { id: "ari", name: "Ari Stone", age: 30 },
        { id: "ben", name: "Ben Cole", age: 31 },
      ],
      { app: APPS.career, plans: false, growth: false },
    );
    // Simulate a 2nd app turned on via "yes": member exists in state at stage="new" with a past meeting.
    w.net.member("ari");
    w.net.member("ben");
    expect(w.net.exportState().members.find(m => m.id === "ari")?.stage).toBe("new");
    addPastMeeting(w, "career.past-meeting.ben", ["ari", "ben"], "professional");

    const beforeAsk = w.mark();
    await w.net.onInbound({
      id: "msg-report-1",
      memberId: "ari",
      body: "Report him, he harassed me.",
      ts: w.clock.now(),
      signedReceivedAt: w.clock.now(),
      channel: "sms",
    });
    const askReplies = w.to("ari", beforeAsk).map(m => m.body);
    expect(askReplies).toHaveLength(1);
    expect(askReplies[0]).toMatch(/^Who do you mean: Ben\?/);
    expect(askReplies[0]).not.toMatch(/recruiter|what would you like more of/i);
    const pending = w.net.exportState().members.find(m => m.id === "ari")?.pendingSafety;
    expect(pending).toMatchObject({ verb: "report", kind: "harassment", targets: ["ben"] });

    // Follow-up qualified answer while stage is still "new" must resolve the report (not send welcome).
    w.clock.advance(MINUTE);
    const choices = w.net.pendingReportChoices("ari", [{ name: "ben", routable: true }], w.clock.now());
    expect(choices).toHaveLength(1);
    const beforeConfirm = w.mark();
    await w.net.onInbound(
      {
        id: "msg-report-2",
        memberId: "ari",
        body: "Yes, Ben please",
        ts: w.clock.now(),
        signedReceivedAt: w.clock.now(),
        channel: "sms",
      },
      undefined,
      { askedAt: choices[0]!.askedAt, targetId: choices[0]!.targetId, kind: choices[0]!.kind },
    );
    const confirmReplies = w.to("ari", beforeConfirm).map(m => m.body);
    expect(confirmReplies).toHaveLength(1);
    expect(confirmReplies[0]).not.toMatch(/recruiter|what would you like more of/i);
    expect(w.net.exportState().reports).toEqual([
      expect.objectContaining({ reporterId: "ari", subjectId: "ben", kind: "harassment", met: true, status: "open" }),
    ]);
    expect(w.net.exportState().members.find(m => m.id === "ari")?.pendingSafety).toBeUndefined();
  });

  test("follow-up cancellation ('Never mind') on a stage='new' pending safety question clears it instead of welcoming", async () => {
    const w = new Mini(
      [
        { id: "ari", name: "Ari Stone", age: 30 },
        { id: "ben", name: "Ben Cole", age: 31 },
      ],
      { app: APPS.career, plans: false, growth: false },
    );
    w.net.member("ari");
    w.net.member("ben");
    addPastMeeting(w, "career.past-meeting.ben", ["ari", "ben"], "professional");

    await w.net.onInbound({
      id: "msg-ask",
      memberId: "ari",
      body: "Report him, he harassed me.",
      ts: w.clock.now(),
      signedReceivedAt: w.clock.now(),
      channel: "sms",
    });
    expect(w.net.exportState().members.find(m => m.id === "ari")?.pendingSafety).toMatchObject({ targets: ["ben"] });

    w.clock.advance(MINUTE);
    const beforeCancel = w.mark();
    await w.net.onInbound({
      id: "msg-cancel",
      memberId: "ari",
      body: "Never mind",
      ts: w.clock.now(),
      signedReceivedAt: w.clock.now(),
      channel: "sms",
    });
    expect(w.net.exportState().members.find(m => m.id === "ari")?.pendingSafety).toBeUndefined();
    expect(w.net.safetyReports()).toEqual([]);
    expect(w.to("ari", beforeCancel).map(m => m.body).join(" ")).not.toMatch(/recruiter|what would you like more of/i);
  });

  test("direct named report and block work on stage='new' while preserving STOP, 18+, urgent danger, and normal welcome", async () => {
    const w = new Mini(
      [
        { id: "ari", name: "Ari Stone", age: 30 },
        { id: "ben", name: "Ben Cole", age: 31 },
        { id: "cy", name: "Cy Moss", age: 30 },
        { id: "dee", name: "Dee Park", age: 30 },
        { id: "eli", name: "Eli Ray", age: 30 },
      ],
      { app: APPS.career, plans: false, growth: false },
    );
    for (const id of ["ari", "ben", "cy", "dee", "eli"]) w.net.member(id);
    addPastMeeting(w, "career.m1", ["ari", "ben"], "professional");

    // 1. Direct named report on stage="new" files immediately.
    const beforeReport = w.mark();
    await w.say("ari", "Report Ben, he harassed me.");
    expect(w.net.exportState().reports).toEqual([
      expect.objectContaining({ reporterId: "ari", subjectId: "ben", kind: "harassment", met: true, status: "open" }),
    ]);
    expect(w.to("ari", beforeReport)[0]?.body).not.toMatch(/recruiter|what would you like more of/i);

    // 2. Under-18 declaration still takes priority over report on stage="new" (18+ app).
    const beforeMinor = w.mark();
    await w.say("cy", "I'm 15, report Ben he harassed me");
    expect(w.net.exportState().members.find(m => m.id === "cy")?.minor).toBe(true);
    expect(w.to("cy", beforeMinor)[0]?.body).toMatch(/18/);

    // 3. STOP still takes priority on stage="new".
    await w.net.onInbound({ id: "stop-1", memberId: "dee", body: "STOP", keyword: "STOP", ts: w.clock.now(), channel: "sms" });
    expect(w.net.exportState().members.find(m => m.id === "dee")?.optedOut).toBe(true);

    // 4. Urgent danger still gets 911 guidance + handles report on stage="new".
    addPastMeeting(w, "career.m2", ["eli", "ben"], "professional");
    const beforeDanger = w.mark();
    await w.say("eli", "Report Ben, he is threatening me right now and has a knife");
    const dangerReply = w.to("eli", beforeDanger)[0]?.body ?? "";
    expect(dangerReply).toMatch(/911/);
    expect(w.net.safetyReports().some(r => r.reporterId === "eli" && r.subjectId === "ben")).toBe(true);
  });

  test("normal non-safety first text on stage='new' still welcomes cleanly and MCP source cannot file reports", async () => {
    const w = new Mini(
      [
        { id: "ari", name: "Ari Stone", age: 30 },
        { id: "ben", name: "Ben Cole", age: 31 },
      ],
      { app: APPS.career, plans: false, growth: false },
    );
    w.net.member("ari");
    w.net.member("ben");
    addPastMeeting(w, "career.m1", ["ari", "ben"], "professional");

    // Non-command MCP turn cannot file a report.
    const beforeMcp = w.mark();
    await w.net.onInbound({
      id: "mcp-1",
      memberId: "ari",
      body: "Report Ben, he harassed me.",
      ts: w.clock.now(),
      channel: "sms",
      source: "mcp",
    });
    expect(w.net.safetyReports()).toEqual([]);
    expect(w.to("ari", beforeMcp)).toEqual([]);

    // Normal thread message still triggers the welcome message.
    const beforeWelcome = w.mark();
    await w.say("ari", "hi there!");
    expect(w.to("ari", beforeWelcome)).toHaveLength(1);
    expect(w.net.exportState().members.find(m => m.id === "ari")?.stage).toBe("q1");
  });
});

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

  constructor(seed = 1) {
    const w = appWiring("career");
    this.opts = {
      app: APPS.career,
      seed,
      inlineJudge: holdEveryItem.inline,
      reviewSlaHours: 120,
      maxNewPerDay: 20,
      matchingEnabled: true,
      plans: false,
      pack: w.pack!,
      hooks: w.hooks!,
      engine: { ...CAREER_ENGINE_CONFIG, cities: ["nyc"] },
      onPosting: p => this.write(p),
    };
    this.net = new ConsentNetwork(this.opts);
    this.net.init(this.ctx());
  }

  restart() {
    const json = JSON.stringify(this.net.exportState());
    this.net = new ConsentNetwork(this.opts);
    this.net.init(this.ctx());
    this.net.importState(JSON.parse(json));
  }

  private write(p: JobPosting) {
    this.saved.push(p);
    const { intent, facets } = postingFacts(p);
    const tag = `career:posting:${p.id}`;
    for (let i = this.intents.length - 1; i >= 0; i--) if (this.intents[i]!.id === p.id) this.intents.splice(i, 1);
    for (let i = this.facets.length - 1; i >= 0; i--) if (this.facets[i]!.memberId === p.managerId && this.facets[i]!.tags.includes(tag)) this.facets.splice(i, 1);
    this.intents.push(intent);
    this.facets.push(...facets);
  }

  add(id: MemberId, name: string, age: number, o: { candidate?: boolean; verified?: string } = {}) {
    const now = this.clock.now();
    this.members.push({
      id,
      name,
      homeCity: "nyc",
      state: "normal",
      joinedAt: now - 10 * DAY,
      age,
      unansweredProactive: 0,
      prefs: {
        categoriesOptIn: ["professional"],
        quietHours: [22, 8],
        romanceOptIn: false,
        formats: ["one_to_one"],
        maxTravelMinutes: 45,
        onlyWhenAsked: false,
      },
    });
    this.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["Williamsburg"] });
    const f = (fid: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "matchable") =>
      this.facets.push({
        id: `${id}-${fid}`,
        memberId: id,
        kind,
        value,
        tags,
        scope,
        provenance: "said",
        confidence: 0.9,
        validFrom: now - 10 * DAY,
        source: "chat",
        confirmedByMember: true,
      });
    if (o.verified) {
      f("co", "fact", `Company: ${o.verified}`, [`career:company:${o.verified.toLowerCase()}`], "shareable");
      f("ver", "fact", "Employer verified", ["career:verified"]);
    }
    if (o.candidate) {
      f("e", "fact", "Looking for work", ["career:entity:candidate"]);
      f("g", "goal", "Wants data analyst work", ["career:family:data_analyst", "career:seniority:2"]);
      f("s", "skill", "sql level 3", ["career:skill:sql:3"]);
      f("p", "preference", "Pay floor", ["career:pay_floor:85"]);
      f("m", "preference", "Work models", ["career:mode:hybrid", "career:area:brooklyn"]);
      f("a", "fact", "Work authorization", ["career:auth:yes", "career:sponsorship:no", "career:start_weeks:2"]);
      this.intents.push({
        id: `${id}-search`,
        memberId: id,
        objective: "Find a data analyst role",
        category: "professional",
        details: "career:search",
        horizonDays: 90,
        status: "active",
        createdAt: now - 10 * DAY,
      });
    }
  }

  ctx(): NetworkContext {
    return {
      clock: this.clock,
      send: (memberId, body, o) => {
        const t = this.clock.now();
        this.sent.push({ t, to: memberId, body, meta: o?.meta ?? {} });
        return {
          id: `o${++this.seq}`,
          ts: t,
          direction: "outbound",
          channel: "sms",
          from: "network",
          to: memberId,
          memberId,
          body,
          status: "delivered",
          meta: o?.meta,
        } satisfies SimMessage;
      },
      snapshot: () => careerSeats({
        now: this.clock.now(),
        members: [...this.members],
        facets: [...this.facets],
        intents: [...this.intents],
        presence: [...this.presence],
        edges: [],
        recentProposals: [],
      }),
      recordProposal: () => {},
      recordMeeting: m => {
        this.meetings.push({ proposalId: m.proposalId, participants: [...m.participants] });
        return `mt${this.meetings.length}`;
      },
      recordBlock: () => {},
      log: (kind, detail) => { this.logs.push({ kind, detail }); },
    };
  }

  async say(id: MemberId, body: string) {
    await this.net.onInbound({ id: `i${++this.seq}`, memberId: id, body, ts: this.clock.now(), channel: "sms" });
    this.clock.advance(MINUTE);
  }

  async onboard(id: MemberId) {
    for (const text of ["hi!", "Work, mostly.", "Weekday evenings.", "One-on-one is good."]) await this.say(id, text);
  }

  async run(ms: number) {
    const end = this.clock.now() + ms;
    while (this.clock.now() + HOUR <= end) {
      this.clock.advance(HOUR);
      await this.net.tick(this.clock.now());
    }
  }

  async runUntil(done: () => boolean, max = 3 * DAY) {
    const end = this.clock.now() + max;
    while (!done() && this.clock.now() + HOUR <= end) await this.run(HOUR);
    return done();
  }

  opp(id: string) {
    return this.net.exportState().opps.find(o => o.id === id);
  }

  probedFor(id: MemberId, oppId: string) {
    const m = this.net.memberList().find(x => x.id === id);
    return m?.awaiting?.kind === "probe" && m.awaiting.oppId === oppId;
  }
}

const JOB_POST = "We're hiring a data analyst (level 2), 4 openings, $90k-$120k, hybrid in Brooklyn, must have SQL";

describe("P2: empty-intent follow-up must not eat outbound budget or stall hiring seats", () => {
  test("probation-reset renewal still reaches the 4th candidate after an empty-intent follow-up", async () => {
    const x = new SeatWorld(1);
    x.add("hm", "Rowan Abbott", 34, { verified: "Acme" });
    await x.onboard("hm");
    const ids = ["c1", "c2", "c3", "c4"];
    for (const id of ids) {
      x.add(id, `Candidate ${id}`, 29, { candidate: true });
      await x.onboard(id);
    }
    await x.say("hm", JOB_POST);
    await x.say("hm", "yes");
    const seat = seatIdOf(x.saved.at(-1)!.id);
    x.restart();
    await x.run(2 * DAY);

    const queued = x.net.reviewQueue().filter(q => x.opp(q.oppId)?.seat?.id === seat);
    expect(queued).toHaveLength(3);
    const initialCandidates = new Set(queued.map(q => x.opp(q.oppId)!.participants.find(p => p !== "hm")!));
    const fourth = ids.find(id => !initialCandidates.has(id))!;

    for (const q of queued) {
      expect(x.net.review(q.oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
      const id = x.opp(q.oppId)!.participants.find(p => p !== "hm")!;
      expect(await x.runUntil(() => x.probedFor(id, q.oppId))).toBe(true);
      await x.say(id, "no");
    }

    // Past the 48h follow-up window while probation still holds: the 4th candidate gets an empty-intent
    // status notice, yet stays eligible (outbound === 1) for the probation-reset renewal.
    x.restart();
    await x.run(2 * DAY);
    x.restart();
    expect(x.logs.filter(l => l.kind === "empty_intent_followup" && l.detail.memberId === fourth)).toHaveLength(1);
    const fourthState = x.net.exportState().members.find(m => m.id === fourth)!;
    expect(fourthState.outbound).toBe(1);
    expect(fourthState.unsolStreak).toBe(1);
    expect(x.net.eligible(fourth)).toBe(true);

    await x.run(4 * DAY);
    x.restart();
    const renewed = x.net.reviewQueue().filter(q => x.opp(q.oppId)?.seat?.id === seat);
    expect(renewed).toHaveLength(1);
    const renewedId = renewed[0]!.oppId;
    expect(x.opp(renewedId)!.participants).toContain(fourth);
    expect(x.net.review(renewedId, "approve", { reviewer: "sim_staff" })).toBe(true);
    expect(await x.runUntil(() => x.probedFor(fourth, renewedId))).toBe(true);
    // After the real probe is sent, outbound is now 2 and unsolStreak is 2 (anti-spam cap holds).
    const afterProbe = x.net.exportState().members.find(m => m.id === fourth)!;
    expect(afterProbe.outbound).toBe(2);
    expect(afterProbe.unsolStreak).toBe(2);
    expect(x.net.eligible(fourth)).toBe(false);
  });

  test("missed-interview replacement still queues and probes a waiting candidate after empty-intent follow-ups", async () => {
    const world = new SeatWorld(1);
    world.add("manager", "Rowan Abbott", 34, { verified: "Acme" });
    for (const id of ["c1", "c2", "c3", "c4"]) world.add(id, `Cand ${id.toUpperCase()}`, 29, { candidate: true });
    for (const m of world.members) await world.onboard(m.id);
    await world.say("manager", JOB_POST.replace("4 openings", "1 opening"));
    await world.say("manager", "yes");
    const seat = seatIdOf(world.saved[0]!.id);
    const queue = () => world.net.reviewQueue().filter(i => world.opp(i.oppId)?.seat?.id === seat);

    expect(await world.runUntil(() => queue().length === 1)).toBe(true);
    const first = queue()[0]!.oppId;
    const candidate = world.opp(first)!.participants.find(id => id !== "manager")!;
    expect(world.net.review(first, "approve", { reviewer: "sim_staff" })).toBe(true);
    expect(await world.runUntil(() => world.probedFor(candidate, first))).toBe(true);
    await world.say(candidate, "yes");
    expect(await world.runUntil(() => world.probedFor("manager", first))).toBe(true);
    await world.say("manager", "yes");
    expect(world.opp(first)?.stage).toBe("scheduled");

    expect(await world.runUntil(() => world.net.memberList().find(m => m.id === "manager")?.awaiting?.kind === "feedback", 7 * DAY)).toBe(true);
    // Confirm the other waiting candidates actually received empty-intent notices while waiting.
    expect(world.logs.filter(l => l.kind === "empty_intent_followup").length).toBeGreaterThanOrEqual(1);
    await world.say("manager", "I couldn't make it");
    world.restart();

    await world.run(3 * DAY);
    world.restart();
    expect(queue()).toHaveLength(1);
    const replacement = queue()[0]!.oppId;
    const next = world.opp(replacement)!.participants.find(id => id !== "manager")!;
    expect(next).not.toBe(candidate);
    expect(world.net.review(replacement, "approve", { reviewer: "sim_staff" })).toBe(true);
    expect(await world.runUntil(() => world.probedFor(next, replacement))).toBe(true);
    await world.say(next, "yes");
    expect(await world.runUntil(() => world.probedFor("manager", replacement))).toBe(true);
    await world.say("manager", "yes");
    expect(world.opp(replacement)?.stage).toBe("scheduled");
  });

  test("anti-spam caps: never sends multiple empty-intent notices across intents before the member replies", async () => {
    const w = new Mini(
      [
        {
          id: "a",
          name: "Ana Diaz",
          age: 30,
          state: "open",
          area: "Greenpoint",
          interests: ["climbing", "chess"],
          wants: [
            { objective: "find a regular climbing partner", category: "hobby" },
            { objective: "find a chess partner", category: "hobby" },
          ],
        },
      ],
      { matchingEnabled: true, plans: false, growth: false, engine: { emptyStateDays: 10 } },
    );
    await w.onboard("a");
    // Age both intents past 10 days.
    for (const intent of w.intents) intent.createdAt = w.clock.now() - 12 * DAY;

    await w.run(4 * DAY);
    const notices = () => w.logs.filter(l => l.kind === "empty_intent_followup" && l.detail.memberId === "a");
    expect(notices()).toHaveLength(1);
    expect(w.net.exportState().members.find(m => m.id === "a")?.outbound).toBe(1);
    expect(w.net.exportState().members.find(m => m.id === "a")?.unsolStreak).toBe(1);

    // Even days later (with a 2nd aged intent in "open" state), no 2nd empty-intent notice goes out before a reply.
    await w.run(10 * DAY);
    expect(notices()).toHaveLength(1);
  });
});

describe("P3: non-dating members never receive singles/dating events in outside recs", () => {
  const NOW = Date.UTC(2026, 11, 5, 16, 0, 0);
  const clock = new SimClock(NOW);
  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const textResponse = (body: string) =>
    new Response(body, { status: 200, headers: { "content-type": "text/html" } });

  test("isSinglesEventCandidate flags singles/dating mixers without false-positiving 'Single-Origin' coffee", () => {
    expect(isSinglesEventCandidate({
      title: "SoHo Singles Daytime Bookstore & Coffee Social",
      summary: "Daytime singles bookstore social",
      tags: [],
    })).toBe(true);
    expect(isSinglesEventCandidate({
      title: "LES 21+ Craft Cocktail Singles Mixer",
      summary: "Meet new singles in Lower East Side",
      tags: [],
    })).toBe(true);
    expect(isSinglesEventCandidate({
      title: "Single Professionals Happy Hour",
      summary: "After-work mixer",
      tags: [],
    })).toBe(true);
    expect(isSinglesEventCandidate({
      title: "Brooklyn Pitch-a-Friend Night",
      summary: "Present your friends on stage",
      tags: [],
    })).toBe(true);
    expect(isSinglesEventCandidate({
      title: "Single-Origin Pour-Over Coffee Tasting",
      summary: "Every single Saturday morning in Williamsburg",
      tags: ["interest:coffee"],
    })).toBe(false);
    expect(isSinglesEventCandidate({
      title: "Brooklyn Ceramic Wheel & Matcha Workshop",
      summary: "Beginner pottery class",
      tags: ["interest:ceramics"],
    })).toBe(false);
  });

  test("generic ExtPublicEvent feeds (Luma, Eventbrite, Meetup, Partiful) drop singles events for non-dating queries and keep them for love", async () => {
    const lumaHtml = `<html><script type="application/ld+json">${JSON.stringify([
      {
        "@type": "Event",
        name: "SoHo Singles Daytime Bookstore & Coffee Social",
        description: "Meet local singles over coffee",
        url: "https://lu.ma/nyc-singles-bookstore-coffee",
        startDate: "2026-12-10T15:00:00Z",
        location: { name: "McNally Jackson Seaport" },
      },
      {
        "@type": "Event",
        name: "West Village Sunday Morning Run & Espresso",
        description: "Group 5k run and single-origin espresso",
        url: "https://lu.ma/nyc-west-village-run",
        startDate: "2026-12-11T14:00:00Z",
        location: { name: "Washington Square Arch" },
      },
    ])}</script></html>`;

    const ebHtml = `<html><script type="application/ld+json">${JSON.stringify([
      {
        "@type": "Event",
        name: "LES 21+ Craft Cocktail Singles Mixer",
        description: "Craft cocktails and speed dating",
        url: "https://www.eventbrite.com/e/les-cocktail-singles-21plus-1002",
        startDate: "2026-12-10T23:00:00Z",
        location: { name: "Velvet Cocktail Lounge" },
      },
      {
        "@type": "Event",
        name: "Brooklyn Ceramic Wheel & Matcha Workshop",
        description: "Beginner wheel pottery session",
        url: "https://www.eventbrite.com/e/brooklyn-ceramic-wheel-1001",
        startDate: "2026-12-11T19:00:00Z",
        location: { name: "Bedford Clay Studio" },
      },
    ])}</script></html>`;

    const friendQuery = {
      city: "nyc" as const,
      domain: "friendship" as const,
      kind: "ExtPublicEvent" as const,
      publicTags: [],
      audienceCeiling: "AudienceAdult18" as const,
      limit: 1,
    };
    const loveQuery = {
      city: "nyc" as const,
      domain: "love" as const,
      kind: "ExtLoveSingles" as const,
      publicTags: [],
      audienceCeiling: "AudienceAdult18" as const,
      limit: 5,
    };

    // Skipped singles events must NOT consume query.limit=1!
    const lumaFriend = parseLumaPublicCityHtml(lumaHtml, "nyc", friendQuery, 3_600_000, NOW);
    expect(lumaFriend.map(c => c.title)).toEqual(["West Village Sunday Morning Run & Espresso"]);

    const ebFriend = parseEventbriteCityJsonLd(ebHtml, "nyc", friendQuery, 3_600_000, NOW);
    expect(ebFriend.map(c => c.title)).toEqual(["Brooklyn Ceramic Wheel & Matcha Workshop"]);

    // Love queries still receive singles events.
    const lumaLove = parseLumaPublicCityHtml(lumaHtml, "nyc", loveQuery, 3_600_000, NOW);
    expect(lumaLove.some(c => c.title.includes("Singles"))).toBe(true);

    const fetchMock: ExternalRecFetchFn = async (input) => {
      const url = String(input);
      if (url.includes("meetup.com")) {
        return jsonResponse({
          data: {
            keywordSearch: {
              edges: [
                {
                  node: {
                    result: {
                      id: "m-singles",
                      title: "Manhattan Speed Dating Night",
                      description: "Meet singles in Chelsea",
                      eventUrl: "https://www.meetup.com/nyc-singles/events/1/",
                      dateTime: "2026-12-10T23:00:00Z",
                      venue: { name: "Chelsea Loft", city: "New York" },
                    },
                  },
                },
                {
                  node: {
                    result: {
                      id: "m-climb",
                      title: "Brooklyn Bouldering Social",
                      description: "Casual climbing evening",
                      eventUrl: "https://www.meetup.com/bk-climb/events/2/",
                      dateTime: "2026-12-10T23:00:00Z",
                      venue: { name: "Vital Brooklyn", city: "New York" },
                    },
                  },
                },
              ],
            },
          },
        });
      }
      if (url.includes("/v1/calendars/events/list")) {
        return jsonResponse({
          entries: [
            {
              event: {
                api_id: "l-singles",
                name: "SoHo Singles Daytime Bookstore & Coffee Social",
                description: "Daytime singles mixer",
                url: "https://lu.ma/nyc-singles-bookstore-coffee",
                start_at: "2026-12-10T15:00:00Z",
                geo_address_info: { city: "New York", full_address: "New York, NY" },
              },
            },
            {
              event: {
                api_id: "l-design",
                name: "Williamsburg Design Crit & Tea",
                description: "Design feedback over tea",
                url: "https://lu.ma/nyc-design-crit-tea",
                start_at: "2026-12-10T18:00:00Z",
                geo_address_info: { city: "New York", full_address: "Brooklyn, NY" },
              },
            },
          ],
        });
      }
      if (url.includes("/v3/organizations/org-1/events/")) {
        return jsonResponse({
          events: [
            {
              id: "eb-singles",
              name: { text: "LES 21+ Craft Cocktail Singles Mixer" },
              description: { text: "Singles mixer in LES" },
              url: "https://www.eventbrite.com/e/les-cocktail-singles-21plus-1002",
              start: { utc: "2026-12-10T23:00:00Z" },
              venue: { name: "Velvet Cocktail Lounge", address: { city: "New York" } },
            },
            {
              id: "eb-comedy",
              name: { text: "East Village Indie Comedy & Coffee Matinee" },
              description: { text: "Afternoon stand-up and coffee" },
              url: "https://www.eventbrite.com/e/ev-indie-comedy-1003",
              start: { utc: "2026-12-10T19:00:00Z" },
              venue: { name: "Astor Cafe Stage", address: { city: "New York" } },
            },
          ],
        });
      }
      if (url.includes("partiful.com/e/singlesParty1")) {
        return textResponse(`<html><script type="application/ld+json">${JSON.stringify({
          "@type": "Event",
          name: "Brooklyn Singles Mixer",
          description: "Meet other singles",
          url: "https://partiful.com/e/singlesParty1",
          startDate: "2026-12-10T23:00:00Z",
          location: { name: "Williamsburg Loft" },
        })}</script></html>`);
      }
      if (url.includes("partiful.com/e/climbNight2")) {
        return textResponse(`<html><script type="application/ld+json">${JSON.stringify({
          "@type": "Event",
          name: "Greenpoint Film Camera Walk",
          description: "Bring a 35mm camera",
          url: "https://partiful.com/e/climbNight2",
          startDate: "2026-12-10T19:00:00Z",
          location: { name: "McCarren Park" },
        })}</script></html>`);
      }
      return textResponse(url.includes("lu.ma") ? lumaHtml : ebHtml);
    };

    const ctx: ExternalRecFetchContext = {
      clock,
      fetchImpl: fetchMock,
      allowLiveNetwork: false,
      timeoutMs: 5_000,
      maxResponseBytes: 256 * 1024,
      userAgent: "TheNetworkTest/1.0",
      env: {
        MEETUP_OAUTH_ACCESS_TOKEN: "m-tok",
        LUMA_API_KEY: "l-key",
        EVENTBRITE_API_TOKEN: "eb-tok",
        EVENTBRITE_ORG_ID: "org-1",
      },
    };

    const meetupFriend = await new MeetupEventsProvider().fetchCandidates({ ...friendQuery, limit: 5 }, ctx);
    expect(meetupFriend.candidates.map(c => c.title)).toEqual(["Brooklyn Bouldering Social"]);

    const lumaOwnedFriend = await new LumaEventsProvider().fetchCandidates({ ...friendQuery, limit: 5 }, ctx);
    expect(lumaOwnedFriend.candidates.map(c => c.title)).toEqual(["Williamsburg Design Crit & Tea"]);

    const ebOrgFriend = await new EventbriteEventsProvider().fetchCandidates({ ...friendQuery, limit: 5 }, ctx);
    expect(ebOrgFriend.candidates.map(c => c.title)).toEqual(["East Village Indie Comedy & Coffee Matinee"]);

    const partifulFriend = await new PartifulMemberEventsProvider({
      submittedUrlsByCity: { nyc: ["https://partiful.com/e/singlesParty1", "https://partiful.com/e/climbNight2"] },
    }).fetchCandidates({ ...friendQuery, limit: 5 }, ctx);
    expect(partifulFriend.candidates.map(c => c.title)).toEqual(["Greenpoint Film Camera Walk"]);

    // Dating ("love") queries through SinglesCuratedEventsProvider still receive curated singles events.
    const loveRes = await new SinglesCuratedEventsProvider({
      backingProviders: [new MeetupEventsProvider(), new LumaEventsProvider(), new EventbriteEventsProvider()],
    }).fetchCandidates(loveQuery, ctx);
    expect(loveRes.candidates.length).toBeGreaterThanOrEqual(2);
    expect(loveRes.candidates.every(c => c.kind === "ExtLoveSingles" && isSinglesEventCandidate(c))).toBe(true);
  });

  test("CompositeExternalRecProvider blocks singles events for non-dating apps (friendship/ntwrk) while allowing love", async () => {
    const mixedProvider: ExternalRecProvider = {
      id: "luma",
      supportedDomains: ["friendship", "love"],
      supportedKinds: ["ExtPublicEvent", "ExtLoveSingles"],
      allowsMinors: false,
      pacing: {
        complianceMode: "official_api_opt_in",
        cacheTtlMs: 6 * HOUR,
        staleWhileRevalidateMs: 12 * HOUR,
        providerLimitPerHour: 100,
        cityLimitPerHour: 20,
        burst: 5,
        maxConcurrency: 2,
        maxResponseBytes: 256 * 1024,
        timeoutMs: 5_000,
      },
      isConfigured: () => true,
      async fetchCandidates(query) {
        return {
          ok: true,
          provider: "luma",
          status: 200,
          candidates: [
            {
              id: `singles-${query.kind}`,
              provider: "luma",
              kind: query.kind,
              domain: query.domain,
              title: "SoHo Singles Daytime Bookstore & Coffee Social",
              summary: "Daytime singles social at McNally Jackson",
              url: "https://lu.ma/nyc-singles-bookstore-coffee",
              venue: "McNally Jackson Seaport",
              startsAt: NOW + 24 * HOUR,
              tags: ["interest:coffee"],
              vettedAllAges: false,
            },
            {
              id: `regular-${query.kind}`,
              provider: "luma",
              kind: query.kind,
              domain: query.domain,
              title: "West Village Sunday Morning Run & Espresso",
              summary: "Neighborhood group run and single-origin espresso",
              url: "https://lu.ma/nyc-west-village-run",
              venue: "Washington Square Arch",
              startsAt: NOW + 36 * HOUR,
              tags: ["interest:running", "interest:coffee"],
              vettedAllAges: false,
            },
          ],
        };
      },
    };

    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [mixedProvider],
      env: { PLATFORM_ENV: "dev" },
    });

    // Non-dating members on friendship and ntwrk never see singles events.
    for (const appId of ["friendship", "ntwrk"] as const) {
      const res = await composite.query({
        appId,
        city: "nyc",
        domain: "friendship",
        kind: "ExtPublicEvent",
        memberAge: 31,
        candidateTags: ["interest:coffee"],
        limit: 5,
      });
      expect(res.ok).toBe(true);
      expect(res.items.map(i => i.title)).toEqual(["West Village Sunday Morning Run & Espresso"]);
    }

    // Dating ("love") members still see singles events.
    const loveRes = await composite.query({
      appId: "love",
      city: "nyc",
      domain: "love",
      kind: "ExtLoveSingles",
      memberAge: 31,
      candidateTags: ["interest:coffee"],
      limit: 5,
    });
    expect(loveRes.ok).toBe(true);
    expect(loveRes.items.some(i => i.title.includes("Singles"))).toBe(true);
  });
});
