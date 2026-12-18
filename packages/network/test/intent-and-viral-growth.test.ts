import { describe, expect, test } from "vitest";
import { DAY, isVenueAllAges, LeakGuard } from "@thenetwork/core";
import { extractLoveProfile } from "@thenetwork/engine/src/packs/love/extract.ts";
import { classify, extractProfile, extractTargetCity } from "../src/classify.ts";
import { buildBringAFriendInviteCopy } from "../src/copy.ts";
import { parseExchangeCommand } from "../src/exchange.ts";
import { understandPrompt, validateUnderstood } from "../src/extract.ts";
import { isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";
import { memberInvitationLink, type MemberInviteRequest } from "../src/invitation.ts";
import { isPostingCommand, parsePosting } from "../src/jobs.ts";
import { parseBringAFriendCommand } from "../src/network.ts";
import { careerSearchCommand } from "../service/career-candidate-search.ts";
import { careerGigSearchCommand } from "../service/career-gig-search.ts";
import { soloConciergeRequest, soloVenueFallbacks } from "../service/solo-concierge.ts";
import { Mini } from "./mini.ts";

describe("5 benchmark intent phrases (offline deterministic extraction + routing)", () => {
  test("1. 'I need to make $500 this weekend' routes to gig income + Career gig search draft", () => {
    const phrase = "I need to make $500 this weekend";
    const c = classify(phrase);
    expect(c.kind).toBe("people_request");
    expect(c.desireId).toBe("earn_gig_income");
    expect(c.category).toBe("professional");
    expect(c.abuse).toEqual([]);

    const gig = parseNaturalGigIntent(phrase);
    expect(gig).toMatchObject({
      side: "seeking",
      rateUnit: "fixed",
      rateMinCents: 50_000,
      rateMaxCents: 50_000,
      turnaround: "this_week",
    });

    const cmd = careerGigSearchCommand(phrase);
    expect(cmd).toMatchObject({
      kind: "draft",
      terms: {
        categories: ["general_task"],
        rateUnit: "fixed",
        floorCents: 50_000,
        modes: ["remote"],
      },
    });

    // Scam phrases are still blocked.
    expect(parseNaturalGigIntent("I need to make $500 this weekend via wire transfer check cashing")).toBeUndefined();
    expect(careerGigSearchCommand("I need to make $500 this weekend via wire transfer")).toBeUndefined();
  });

  test("1b. 'I need a paid gig' routes to gig income + Career gig search draft", () => {
    // classify() already reads these as earn_gig_income, but the gig seeker
    // pattern only accepted a bare or plural gig after the verb, so the
    // natural gig intent — and with it the Career gig search draft — was
    // silently dropped for the singular "a gig" form members actually use.
    for (const phrase of ["I need a paid gig", "looking for a freelance gig", "I need a side gig", "find me a gig"]) {
      const gig = parseNaturalGigIntent(phrase);
      expect(gig, phrase).toMatchObject({ side: "seeking" });
      expect(careerGigSearchCommand(phrase), phrase).toMatchObject({
        kind: "draft",
        terms: { categories: ["general_task"], modes: ["remote"] },
      });
    }

    // Bare "a gig" is the same seeking intent.
    expect(parseNaturalGigIntent("I need a gig")).toMatchObject({ side: "seeking" });

    // Still not a gig intent: posting or closing a gig, a non-work gig, or a scam cue.
    expect(parseNaturalGigIntent("I want to post a new gig")).toBeUndefined();
    expect(parseNaturalGigIntent("I want to close my mover gig")).toBeUndefined();
    expect(parseNaturalGigIntent("Looking for a freelance tutor?")).toBeUndefined();
    expect(parseNaturalGigIntent("I have a gig tonight")).toBeUndefined();
    expect(parseNaturalGigIntent("I need a paid gig via wire transfer")).toBeUndefined();
  });

  test("2. 'I'm a photographer selling portraits' routes to service offering, photography_pro skill, and exchange create", () => {
    const phrase = "I'm a photographer selling portraits";
    const c = classify(phrase);
    expect(c.kind).toBe("people_request");
    expect(c.desireId).toBe("offer_local_service");
    expect(c.category).toBe("help");
    expect(c.abuse).toEqual([]);

    const prof = extractProfile(phrase);
    expect(prof.interests).toContain("photography");
    expect(prof.skills).toContain("photography_pro");

    const gig = parseNaturalGigIntent(phrase);
    expect(gig).toMatchObject({
      side: "offering",
      category: "photography",
    });

    const ex = parseExchangeCommand(phrase, { age: 27, source: "thread", defaultCity: "nyc" });
    expect(ex.kind).toBe("command");
    if (ex.kind === "command" && ex.command.kind === "create") {
      expect(ex.command.draft.side).toBe("offering");
      expect(ex.command.draft.category).toBe("services");
      expect(ex.command.draft.subCategory).toBe("services_general");
    } else {
      throw new Error("expected exchange create command");
    }

    // Minors are strictly refused on local exchange.
    const minorEx = parseExchangeCommand(phrase, { age: 16, source: "thread", defaultCity: "nyc" });
    expect(minorEx).toMatchObject({ kind: "refused", reason: "adults_only" });
  });

  test("2b. realtor / real estate agent offering apartment hunting help routes like other local services", () => {
    for (const phrase of [
      "I'm a realtor offering apartment hunting help",
      "I'm a real estate agent offering apartment hunting help",
      "I'm a realtor available for apartment hunting",
    ]) {
      const c = classify(phrase);
      expect(c.kind, phrase).toBe("people_request");
      expect(c.desireId, phrase).toBe("offer_local_service");
      expect(parseNaturalGigIntent(phrase), phrase).toMatchObject({ side: "offering" });
      const ex = parseExchangeCommand(phrase, { age: 27, source: "thread", defaultCity: "nyc" });
      expect(ex.kind, phrase).toBe("command");
      if (ex.kind === "command" && ex.command.kind === "create") {
        expect(ex.command.draft.side).toBe("offering");
        expect(ex.command.draft.category).toBe("services");
        expect(ex.command.draft.subCategory).toBe("services_general");
      } else {
        throw new Error("expected exchange create command");
      }
    }

    // Seeking a realtor is a gig/service request, like seeking a photographer.
    expect(isGigCommand("looking for a realtor")).toBe(true);
    expect(isGigCommand("looking for a real estate agent")).toBe(true);
    expect(isGigCommand("need two real estate agents")).toBe(true);

    // Bare identity and plain apartment seeking are unchanged.
    expect(classify("I'm a realtor").desireId).not.toBe("offer_local_service");
    expect(isGigCommand("looking for an apartment")).toBe(false);
    const iso = parseExchangeCommand("ISO apartment hunting, 2br in Brooklyn $2500", { age: 27, source: "thread", defaultCity: "nyc" });
    expect(iso.kind).toBe("command");
    if (iso.kind === "command" && iso.command.kind === "create") {
      expect(iso.command.draft.category).toBe("housing");
      expect(iso.command.draft.subCategory).toBe("housing_apt");
    } else {
      throw new Error("expected exchange create command");
    }
  });

  test("3. 'I want to hire a React dev' routes to hiring job posting without misclassifying as job seeker", () => {
    const phrase = "I want to hire a React dev";
    const c = classify(phrase);
    expect(c.kind).toBe("people_request");
    expect(c.desireId).toBe("hire_talent");
    expect(c.category).toBe("professional");

    expect(isPostingCommand(phrase)).toBe(true);
    const draft = parsePosting(phrase);
    expect(draft.title).toBe("react dev");

    // Must not confuse employer hiring intent with candidate job search.
    expect(careerSearchCommand(phrase)).toBeUndefined();
  });

  test("4. 'I want to find my future spouse' extracts serious long_term dating goal", () => {
    for (const phrase of [
      "I want to find my future spouse",
      "Looking for the love of my life",
      "Hoping to find my soulmate and settle down",
    ]) {
      const c = classify(phrase);
      expect(c.kind).toBe("people_request");
      expect(c.desireId).toBe("love");
      expect(c.category).toBe("romance");

      const love = extractLoveProfile([phrase]);
      expect(love.goal?.value).toBe("long_term");
    }
  });

  test("5. 'I just moved to Austin and want cool events' routes to plans_request with targetCity and solo concierge", () => {
    const phrase = "I just moved to Austin and want cool events";
    const c = classify(phrase);
    expect(c.kind).toBe("plans_request");
    expect(c.category).toBe("events");
    expect(c.desireId).toBe("local_events");
    expect(c.targetCity).toBe("Austin");

    const solo = soloConciergeRequest(phrase);
    expect(solo).toEqual({ period: "next seven days", targetCity: "Austin" });

    // Compound age/safety turns still bypass solo concierge so minor safety never gets skipped.
    expect(soloConciergeRequest("Anything fun near Chelsea Market but I'm 16.")).toBeUndefined();

    // NYC solo venue fallbacks stay empty per spec/soloConciergeJourney.md; non-NYC launch cities provide seed venues.
    expect(soloVenueFallbacks("nyc")).toEqual([]);
    const sfFallbacks = soloVenueFallbacks("sf");
    expect(sfFallbacks.length).toBeGreaterThan(0);
    expect(sfFallbacks.some(v => isVenueAllAges(v))).toBe(true);
  });

  test.each([
    ["then moved to Austin", "Austin"],
    ["I just moved to Austin", "Austin"],
    ["now I’m visiting Austin", "Austin"],
    ["my sister is visiting Austin", undefined],
    ["my sister and I moved to Austin", "Austin"],
    ["I never liked it and moved to Austin", "Austin"],
    ["we moved to Austin", "Austin"],
    ["Alex moved to Austin", undefined],
    ["my sister moved to Austin", undefined],
    ["my wife moved to Austin", undefined],
    ["she moved to Austin", undefined],
    ["she said “I moved to Austin”", undefined],
    ["I haven't moved to Austin", undefined],
    ["I never moved to Austin", undefined],
    ["I'm not moving to Austin", undefined],
  ] as const)("routes a later move only for the member: %s", (move, targetCity) => {
    const phrase = `I moved to Chicago and ${move} and I want cool events`;
    expect(soloConciergeRequest(phrase, "chicago")).toEqual({
      period: "next seven days",
      ...(targetCity ? { targetCity } : {}),
    });
    expect(extractProfile(phrase, "chicago").targetCity).toBe(targetCity);
  });

  test.each([
    "I'd like to know if there are events in Austin",
    "my weekend plans in Austin",
    "we want to make our weekend plans in Austin",
    "my friends and I want events in Austin",
  ])("keeps the requested location for %s", phrase => {
    expect(extractTargetCity(phrase)).toBe("Austin");
    expect(extractProfile(phrase).targetCity).toBe("Austin");
  });

  test("extractTargetCity keeps non-ASCII city names whole", () => {
    expect(extractTargetCity("I just moved to São Paulo and want cool events")).toBe("São Paulo");
    expect(extractTargetCity("I just moved to Sa\u0303o Paulo")).toBe("Sa\u0303o Paulo");
    expect(extractTargetCity("new to München, looking for events")).toBe("München");
    expect(extractTargetCity("visiting Łódź this week")).toBe("Łódź");
    expect(extractTargetCity("events in Montréal please")).toBe("Montréal");
    expect(extractTargetCity("I just moved to Austin123")).toBeUndefined();
  });
});

describe("LLM understand prompt & schema + NL Career search + Exchange publish", () => {
  test("understandPrompt exposes work, exchange, loveGoal, targetCity, eventAsk and validateUnderstood validates them", () => {
    const messages = understandPrompt("I want to hire a React dev", { city: "nyc" });
    const sys = messages[0]!.content;
    expect(sys).toContain('"work"');
    expect(sys).toContain('"exchange"');
    expect(sys).toContain('"loveGoal"');
    expect(sys).toContain('"targetCity"');
    expect(sys).toContain('"eventAsk"');
    expect(sys).toContain("earn_gig_income");
    expect(sys).toContain("offer_local_service");
    expect(sys).toContain("hire_talent");
    expect(sys).toContain("local_events");

    const parsed = validateUnderstood({
      consent: null,
      times: [],
      wants: ["hire_talent", "local_events"],
      notWanted: [],
      interests: [],
      skills: [],
      area: null,
      targetCity: "Austin",
      selfAge: 29,
      redLines: [],
      spendTier: null,
      transitions: [],
      guilds: [],
      work: { mode: "jobs", side: "offering", role: "technical", remoteOk: true },
      exchange: { side: "offering", category: "services", priceCents: 15_000 },
      loveGoal: "long_term",
      eventAsk: true,
    });
    expect(parsed).toMatchObject({
      wants: ["hire_talent", "local_events"],
      targetCity: "Austin",
      work: { mode: "jobs", side: "offering", role: "technical", remoteOk: true },
      exchange: { side: "offering", category: "services", priceCents: 15_000 },
      loveGoal: "long_term",
      eventAsk: true,
    });

    expect(() => validateUnderstood({
      wants: [], notWanted: [], interests: [], skills: [], loveGoal: "invalid_goal",
    })).toThrow("bad_love_goal");
    expect(() => validateUnderstood({
      wants: [], notWanted: [], interests: [], skills: [], exchange: { side: "bad" },
    })).toThrow("bad_exchange_side");
  });

  test("ConsentNetwork consumes extended LLM desires, eventAsk, redLines, work/exchange/loveGoal without crashing", async () => {
    const w = new Mini([{ id: "rae", name: "Rae Kim", age: 29, area: "Williamsburg" }], {
      understand: async () => ({
        wants: ["earn_gig_income"],
        notWanted: [],
        interests: [],
        skills: [],
        redLines: ["strict_sober"],
        targetCity: "Austin",
        work: { mode: "gigs", side: "seeking", role: "technical" },
        exchange: { side: "offering", category: "services", priceCents: 20_000 },
        loveGoal: "long_term",
        eventAsk: true,
      }),
    });
    await w.onboard("rae");
    await w.say("rae", "Looking to pick up some work soon");
    const member = w.net.memberList().find(m => m.id === "rae")!;
    expect(member.learned.desires.has("earn_gig_income")).toBe(true);
    expect(member.learned.redLines?.has("strict_sober")).toBe(true);
    const appTagIds = (member.appTags ?? []).map(t => t.tag);
    expect(appTagIds).toEqual(expect.arrayContaining([
      "llm:work:mode:gigs",
      "llm:work:side:seeking",
      "llm:work:role:technical",
      "llm:exchange:cat:services",
      "llm:exchange:side:offering",
      "llm:love:goal:long_term",
    ]));
    expect(w.logs.some(l => l.kind === "learned" && l.detail.targetCity === "Austin")).toBe(true);
  });

  test("an out-of-scope want is not learned as a standing desire on friends", async () => {
    const w = new Mini([{ id: "rae", name: "Rae Kim", age: 29, area: "Williamsburg" }], { app: "friendship" });
    await w.say("rae", "hi");
    await w.say("rae", "I want to meet someone to date");
    const member = w.net.memberList().find(m => m.id === "rae")!;
    expect(member.learned.desires.has("love")).toBe(false);
  });

  test("parseExchangeCommand parses publish/confirm draft lifecycle commands and blocks MCP/minors", () => {
    const byRef = parseExchangeCommand("publish EX-ABCDEFGHIJKL", { age: 28, source: "thread", defaultCity: "nyc" });
    expect(byRef).toEqual({ kind: "command", command: { kind: "publish", ref: "EX-ABCDEFGHIJKL" } });

    const byIndex = parseExchangeCommand("confirm draft #2", { age: 28, source: "thread", defaultCity: "nyc" });
    expect(byIndex).toEqual({ kind: "command", command: { kind: "publish", index: 2 } });

    const byQuery = parseExchangeCommand("publish my portrait draft", { age: 28, source: "thread", defaultCity: "nyc" });
    expect(byQuery).toEqual({ kind: "command", command: { kind: "publish", query: "portrait" } });

    const fromMcp = parseExchangeCommand("publish EX-ABCDEFGHIJKL", { age: 28, source: "mcp", defaultCity: "nyc" });
    expect(fromMcp).toMatchObject({ kind: "refused", reason: "thread_command_only" });

    const minor = parseExchangeCommand("publish EX-ABCDEFGHIJKL", { age: 16, source: "thread", defaultCity: "nyc" });
    expect(minor).toMatchObject({ kind: "refused", reason: "adults_only" });
  });

  test("careerSearchCommand accepts natural-language candidate job search into explicit draft", () => {
    const cmd = careerSearchCommand("I'm looking for a remote senior software engineer job paying $165k with python and sql");
    expect(cmd).toMatchObject({
      kind: "draft",
      terms: {
        role: "software_engineer",
        level: 4,
        floorCents: 16_500_000,
        modes: ["remote"],
      },
    });
    if (cmd?.kind === "draft" && cmd.terms) {
      expect(cmd.terms.skills.map(s => s.id)).toEqual(expect.arrayContaining(["python", "sql"]));
    }
  });
});

describe("Production viral invitesWork, growth-reply vouch handoff, and adult-only +1 Bring a Friend", () => {
  test("invitesWork is enabled with issueMemberInvite and growth-ask friend reply enters 2-step private vouch", async () => {
    const token = "C".repeat(43);
    const link = memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, token);
    const requests: MemberInviteRequest[] = [];
    const w = new Mini([{ id: "rae", name: "Rae Kim", age: 30, area: "Greenpoint", interests: ["climbing"] }], {
      growth: true,
      memberInviteTurnAllowed: () => true,
      issueMemberInvite: req => {
        requests.push(req);
        return { status: "issued", url: link };
      },
    });
    await w.onboard("rae");
    await w.run(DAY);
    await w.say("rae", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.");
    expect(await w.runUntil(() => w.to("rae").some(s => /couldn't find someone/.test(s.body)), 5 * DAY)).toBe(true);

    // With issueMemberInvite + growth: true, requestNoneYet offers an invite and awaits growth!
    const none = w.to("rae").find(s => /couldn't find someone/.test(s.body))!;
    expect(none.body).toMatch(/invite/i);
    expect(w.net.memberList().find(m => m.id === "rae")?.awaiting?.kind).toBe("growth");

    // Replying with a friend's first name starts the 2-step vouch draft seamlessly.
    const mark = w.mark();
    await w.say("rae", "Maya");
    expect(w.to("rae", mark).some(m => /How long and how well have you known Maya/.test(m.body))).toBe(true);
    await w.say("rae", "3 years, well");
    await w.say("rae", "CONFIRM INVITE");

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      inviterId: "rae",
      firstName: "Maya",
      relationship: "friend",
      durationMonths: 36,
      depth: "well",
      disposition: "issue",
    });
    expect(w.to("rae", mark).some(m => m.body.includes(link))).toBe(true);
    // Token never leaks into serialized state.
    expect(JSON.stringify(w.net.exportState())).not.toContain(token);
  });

  test("adult-only +1 Bring a Friend works for adults, blocks minors, and passes LeakGuard", async () => {
    expect(parseBringAFriendCommand("Can I bring a +1?")).toEqual({});
    expect(parseBringAFriendCommand("Can I bring my friend?")).toEqual({});
    expect(parseBringAFriendCommand("bring my friend")).toEqual({});
    expect(parseBringAFriendCommand("I want to bring my friend")).toEqual({});
    expect(parseBringAFriendCommand("I don't want to bring my friend")).toBeUndefined();
    expect(parseBringAFriendCommand("Can I bring my friend's camera?")).toBeUndefined();
    expect(parseBringAFriendCommand("Can I bring a friendly dog?")).toBeUndefined();
    expect(parseBringAFriendCommand("Bring my friend Maya")).toEqual({ friendName: "Maya", relationship: "friend" });
    expect(parseBringAFriendCommand("Don't bring my friend Maya")).toBeUndefined();

    // LeakGuard sanity check on all bring-a-friend copy variants
    const guard = new LeakGuard();
    for (const copyText of [
      buildBringAFriendInviteCopy({ adultAllowed: false }),
      buildBringAFriendInviteCopy({ adultAllowed: true, canInvite: false }),
      buildBringAFriendInviteCopy({ adultAllowed: true, canInvite: true, planLabel: "Saturday Coffee" }),
      buildBringAFriendInviteCopy({ adultAllowed: true, canInvite: true, planLabel: "Saturday Coffee", friendName: "Maya" }),
    ]) {
      expect(guard.check(copyText)).toEqual([]);
    }

    const token = "D".repeat(43);
    const link = memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, token);
    const requests: MemberInviteRequest[] = [];
    const w = new Mini([
      { id: "adult", name: "Rae Kim", age: 29, area: "Williamsburg" },
      { id: "minor", name: "Pia Lee", age: 16, area: "Williamsburg" },
    ], {
      growth: true,
      memberInviteTurnAllowed: () => true,
      issueMemberInvite: req => {
        requests.push(req);
        return { status: "issued", url: link };
      },
    });
    await w.onboard("adult", "minor");

    // Minor is strictly blocked from +1 bring-a-friend invites (nameless and named).
    const minorMark = w.mark();
    await w.say("minor", "Can I bring a +1?");
    await w.say("minor", "Bring my friend Sam");
    const minorReplies = w.to("minor", minorMark).map(m => m.body).join(" ");
    expect(minorReplies).toMatch(/adults 18\+/i);
    expect(minorReplies).not.toContain("https://");
    expect(requests).toHaveLength(0);

    // Adult can ask "Can I bring a +1?" -> reply "Maya" -> complete 2-step vouch -> get link.
    const adultMark = w.mark();
    await w.say("adult", "Can I bring a +1?");
    expect(w.to("adult", adultMark).some(m => /Reply with your friend's first name/i.test(m.body))).toBe(true);
    await w.say("adult", "Maya");
    await w.say("adult", "2 years, well");
    await w.say("adult", "CONFIRM INVITE");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ inviterId: "adult", firstName: "Maya", relationship: "friend" });
    expect(w.to("adult", adultMark).some(m => m.body.includes(link))).toBe(true);
  });
  test("recent proposals carry their roles into the engine input", () => {
    const w = new Mini([
      { id: "host", name: "Host", age: 30 },
      { id: "guest", name: "Guest", age: 31 },
    ]);
    const now = w.clock.now();
    const opps = (w.net as unknown as { opps: Map<string, unknown> }).opps;
    opps.set("opp-1", {
      id: "opp-1", origin: "engine", kind: "group", category: "social", objective: "Pottery group",
      participants: ["host", "guest"], alternates: [], roles: { host: "host", guest: "peer" },
      createdAt: now - DAY, score: 0.6, exploration: false, explanations: {}, generator: "group",
      stage: "closed", contacted: new Set(["host", "guest"]),
    });
    const recent = w.net.engineInput(now).recentProposals;
    expect(recent.find(p => p.id === "opp-1")?.roles).toEqual({ host: "host", guest: "peer" });
  });

});
