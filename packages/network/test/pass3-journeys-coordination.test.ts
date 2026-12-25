// spec/safetyCase.md, "Story: Get immediate safety guidance in a member conversation"
// spec/meetupCoordination.md, "Story: Coordinate safe on-site arrivals and backup pivots"
import { describe, expect, test } from "vitest";
import {
  ALL_SEED_VENUES,
  CITY_TZ,
  DAY,
  HOUR,
  MINUTE,
  SimClock,
  cityTzLabel,
  fromLocal,
  localParts,
  seedVenuesForCity,
  type City,
  type MemberId,
  type Proposal,
} from "@thenetwork/core";
import { friendshipKit } from "@thenetwork/engine";
import { outputLeaks } from "@thenetwork/core/model-output";
import { APPS } from "../../platform/src/apps.ts";
import {
  ConsentNetwork,
  MeetupCoordinator,
  VenueManager,
  availabilityTags,
  classify,
  copyFor,
  emergencyCheckInReportKind,
  extractRedLineTags,
  parseProbeReply,
  plansPlaceQuestionForCity,
  publicPlanLocation,
  simulatedReviewJudge,
  statedWindows,
  statesImmediateDanger,
  type MeetupCoordHost,
  type NetworkOptions,
} from "../src/index.ts";
import { parseRescheduleCommand } from "../src/rescheduling.ts";
import { venueBookingLink } from "../src/venue-booking-link.ts";
import { optOutPhrase } from "../../core/src/replies.ts";
import { memberFactCommand } from "../service/member-fact-command.ts";
import { participationCommand } from "../service/participation-controls.ts";
import { profileReadRequest, savedProfileText } from "../service/profile-read.ts";
import { soloConciergeRequest } from "../service/solo-concierge.ts";
import { travelPresenceCommand } from "../service/travel-presence.ts";
import { Mini, START } from "./mini.ts";

function sfWorld(
  specs: Array<{ id: MemberId; name: string; age?: number; area?: string; interests?: string[] }>,
  opts: NetworkOptions = {}
): Mini {
  const w = new Mini([], {
    city: "sf",
    engine: { cities: ["sf"], ...opts.engine },
    ...opts,
  });
  for (const s of specs) {
    w.members.push({
      id: s.id,
      name: s.name,
      homeCity: "sf",
      state: "normal",
      joinedAt: w.clock.now(),
      age: s.age ?? 30,
      unansweredProactive: 0,
      prefs: {
        categoriesOptIn: ["social", "hobby", "professional", "events", "growth", "help"],
        quietHours: [22, 8],
        romanceOptIn: false,
        formats: ["one_to_one", "small_group", "event"],
        maxTravelMinutes: 45,
        onlyWhenAsked: false,
      },
    });
    w.presence.push({ memberId: s.id, city: "sf", type: "home", areas: [s.area ?? "Mission"] });
    for (const tag of s.interests ?? ["coffee", "hiking"]) {
      w.facets.push({
        id: `${s.id}:interest:${tag}`,
        memberId: s.id,
        kind: "interest",
        value: tag,
        tags: [tag],
        scope: "shareable",
        provenance: "said",
        confidence: 0.9,
        validFrom: w.clock.now(),
        source: "chat",
        observedAt: w.clock.now(),
        inferred: false,
        confirmedByMember: true,
      });
    }
  }
  return w;
}

function proposeInCity(w: Mini, city: City, participants: MemberId[], objective = "coffee and conversation"): string {
  const now = w.clock.now();
  const id = `pass3-${city}-${participants.join("-")}-${now}`;
  const p: Proposal = {
    id,
    kind: participants.length > 2 ? "group" : "intro",
    participants,
    alternates: [],
    objective,
    category: "social",
    city,
    window: { start: now + DAY, end: now + 5 * DAY },
    score: 0.8,
    exploration: false,
    explanations: Object.fromEntries(participants.map(m => [m, "Shared interests nearby."])),
    generator: "player",
    createdAt: now,
    components: {
      fit: 0.8,
      mutualBenefit: 0.8,
      warmPath: 0,
      novelty: 0.8,
      timingFit: 0.8,
      activationCost: 0,
      interruptionCost: 0,
      load: 0,
      repetition: 0,
      socialRisk: 0,
      confidence: 0.9,
    },
  };
  w.net.submitProposal(p);
  return id;
}

describe("Pass 3 Wave 2: Safety, multilingual consent, and under-13 refusal", () => {
  test("unanchored emergency and panic texts trigger statesImmediateDanger while benign texts do not", async () => {
    for (const danger of [
      "help he won't let me leave",
      "please call 911",
      "he's following me to my car right now",
      "I'm hiding in the bathroom",
      "llama al 911 no me deja salir",
      "he has a knife and is threatening me",
      "need an out, feel unsafe",
      "I don't feel safe",
      "I feel unsafe",
      "don't feel safe",
      "not feeling safe",
      "Sometimes. I feel unsafe",
    ]) {
      expect(statesImmediateDanger(danger), danger).toBe(true);
    }

    for (const benign of [
      "I love following basketball",
      "that movie trapped me",
      "he's following me on instagram",
      "report Ben, he threatened me yesterday",
      "if someone trapped me I would call 911",
      "I do not feel unsafe",
      "feeling unsafe is normal",
      "I feel unsafe when I walk home alone at night",
      "I'm feeling unsafe about the meeting tomorrow",
      "If he's been drinking, I don't feel safe",
      "When I walk home alone at night, I feel unsafe",
      "Sometimes, I feel unsafe",
      "my friend texted me: I feel unsafe",
      "she said I feel unsafe",
    ]) {
      expect(statesImmediateDanger(benign), benign).toBe(false);
    }

    expect(emergencyCheckInReportKind("I feel unsafe")).toBe("unsafe");
    expect(emergencyCheckInReportKind("need an out, feel unsafe")).toBe("unsafe");
    expect(emergencyCheckInReportKind("I don't feel safe")).toBe("unsafe");
    expect(emergencyCheckInReportKind("If he's been drinking, I don't feel safe")).toBeUndefined();
    expect(emergencyCheckInReportKind("my friend texted me: I feel unsafe")).toBeUndefined();
    expect(emergencyCheckInReportKind("I do not feel unsafe")).toBeUndefined();

    const w = new Mini([{ id: "ana", name: "Ana", age: 29, area: "Williamsburg" }]);
    await w.onboard("ana");
    const mark = w.mark();
    await w.say("ana", "help he won't let me leave");
    const replies = w.to("ana", mark).map(m => m.body).join(" ");
    expect(replies).toContain("911");
  });

  test("Spanish, formal/senior, Gen-Z, and double-negative replies parse cleanly and Spanish under-13 is refused", async () => {
    const options = [
      { key: "a", start: 1, end: 2, label: "Thursday 7pm" },
      { key: "b", start: 3, end: 4, label: "Saturday 11am" },
      { key: "c", start: 5, end: 6, label: "Sunday 2pm" },
    ];
    expect(parseProbeReply("sí, claro", options).answer).toBe("yes");
    expect(parseProbeReply("me apunto", options).answer).toBe("yes");
    expect(parseProbeReply("no puedo", options).answer).toBe("no");
    expect(parseProbeReply("otro día", options).answer).toBe("unclear");
    expect(parseProbeReply("I would be delighted", options).answer).toBe("yes");
    expect(parseProbeReply("by all means", options).answer).toBe("yes");
    expect(parseProbeReply("certainly", options).answer).toBe("yes");
    expect(parseProbeReply("I'm afraid not", options).answer).toBe("no");
    expect(parseProbeReply("say less", options).answer).toBe("yes");
    expect(parseProbeReply("lfg", options).answer).toBe("yes");
    expect(parseProbeReply("fs", options).answer).toBe("yes");
    expect(parseProbeReply("ofc", options).answer).toBe("yes");
    expect(parseProbeReply("not not interested", options).answer).toBe("unclear");
    expect(parseProbeReply("I wouldn't say no", options).answer).toBe("unclear");
    expect(parseProbeReply("no yeah", options).answer).toBe("yes");
    expect(parseProbeReply("all good, thanks", options).answer).toBe("no");

    const esChild = classify("tengo 11 años");
    expect(esChild.statedAge).toBe(11);
    expect(esChild.minorSignal).toBe(true);

    const w = new Mini([{ id: "kid", name: "Mateo", area: "Williamsburg" }]);
    await w.say("kid", "Hola");
    await w.say("kid", "tengo 11 años");
    const state = w.net.exportState().members.find(m => m.id === "kid");
    expect(state).toBeUndefined();
    const allReplies = w.to("kid").map(m => m.body).join(" ");
    expect(allReplies).toMatch(/(?:al menos|mayores de) 13 años/i);
    expect(allReplies).toMatch(/no podemos registrarte/i);
  });
});

describe("Pass 3 Wave 2: Live Top-1 venue pivot, red-line backups, and 5-city timezone accuracy", () => {
  test("booked venue objection pivots up to 3 red-line-safe unique spots with silent partner swap instead of dropping", async () => {
    const w = sfWorld([
      { id: "ana", name: "Ana", age: 30, area: "Mission", interests: ["coffee", "books"] },
      { id: "ben", name: "Ben", age: 31, area: "Hayes Valley", interests: ["coffee", "books"] },
    ]);
    await w.onboard("ana", "ben");
    await w.say("ana", "I'm strictly sober, no bars please.");

    const oppId = proposeInCity(w, "sf", ["ana", "ben"]);
    await w.answerProbes(["ana", "ben"]);
    expect(w.meetings.length).toBe(1);

    const opp = () => w.net.exportState().opps.find(o => o.id === oppId)!;
    expect(opp().stage).toBe("scheduled");
    const initialVenueId = opp().venueId;
    expect(initialVenueId).toBeTruthy();

    const seenIds = new Set<string>([initialVenueId!]);
    const objections = [
      "not feeling a bar, somewhere quieter",
      "too far from me, somewhere closer",
    ];
    for (const [idx, text] of objections.entries()) {
      const mark = w.mark();
      await w.say("ana", text);
      expect(opp().stage).toBe("scheduled");
      const nextId = opp().venueId!;
      expect(seenIds.has(nextId)).toBe(false);
      seenIds.add(nextId);

      const rec = ALL_SEED_VENUES.find(v => v.id === nextId);
      if (rec) {
        expect(rec.isBarOnly).toBe(false);
        expect(rec.alcoholOptional).toBe(true);
      }

      const partnerMsgs = w.to("ben", mark).map(m => m.body).join(" ");
      expect(partnerMsgs).toContain(opp().venue!);
      expect(partnerMsgs.toLowerCase()).not.toContain("sober");
      expect(w.log("venue_pivoted").length).toBe(idx + 1);
    }

    const mark3 = w.mark();
    await w.say("ana", "not feeling that spot either, try another vibe");
    expect(opp().stage).toBe("scheduled");
    expect(w.log("venue_pivot_exhausted").length).toBe(1);
    const exhaustedMsg = w.to("ana", mark3).map(m => m.body).join(" ");
    expect(exhaustedMsg.toLowerCase()).toContain("public spot");
  });

  test("5-city timezones, labels, neighborhood lookup, friendshipKit geo, and venueBookingLink work outside NYC", () => {
    const nycWin = statedWindows(["evening:Thu"], START, CITY_TZ.nyc)!;
    const sfWin = statedWindows(["evening:Thu"], START, CITY_TZ.sf)!;
    expect(nycWin.windows.length).toBeGreaterThan(0);
    expect(sfWin.windows.length).toBeGreaterThan(0);
    expect(sfWin.windows[0]!.start - nycWin.windows[0]!.start).toBe(3 * HOUR);
    expect(localParts(sfWin.windows[0]!.start, CITY_TZ.sf).hour).toBe(17);

    const sfCopy = copyFor({ agent: "Friendship", name: "friends.help" }, "sf");
    const laCopy = copyFor({ agent: "Friendship", name: "friends.help" }, "la");
    const offerText = sfCopy.rescheduleOffer("Thursday, Oct 8, 2026 at 7:00 PM", "Friday, Oct 9, 2026 at 7:00 PM", "abcdefghijklmnop");
    const updatedText = laCopy.rescheduleUpdated("Friday, Oct 9, 2026 at 7:00 PM");
    expect(offerText).toContain("Pacific time");
    expect(offerText).not.toContain("New York time");
    expect(updatedText).toContain("Pacific time");
    expect(updatedText).not.toContain("New York time");
    expect(cityTzLabel("chicago")).toBe("Central time");
    expect(cityTzLabel("miami")).toBe("Eastern time");

    for (const [city, phrase, wantArea] of [
      ["sf", "in Mission", "Mission District"],
      ["la", "in Silver Lake", "Silver Lake"],
      ["chicago", "in West Loop", "West Loop / Fulton Market"],
      ["miami", "in Brickell", "Brickell"],
    ] as const) {
      expect(plansPlaceQuestionForCity(city)).not.toContain("NYC");
      expect(publicPlanLocation(phrase, true, city).area).toBe(wantArea);
      expect(friendshipKit.hoodForCity(city, wantArea)).toBeDefined();
    }
    expect(friendshipKit.transitMinutesInCity("sf", friendshipKit.hoodForCity("sf", "Mission")!, friendshipKit.hoodForCity("sf", "Hayes Valley")!)).toBeGreaterThan(0);
    expect(friendshipKit.transitMinutesInCity("chicago", friendshipKit.hoodForCity("chicago", "West Loop")!, friendshipKit.hoodForCity("chicago", "River North")!)).toBeGreaterThan(0);

    const nycBooked = venueBookingLink("Té Company", "nyc");
    expect(nycBooked === undefined || typeof nycBooked === "string").toBe(true);
    const seedWithBooking = (["sf", "la", "chicago", "miami"] as const)
      .flatMap(c => seedVenuesForCity(c).map(v => ({ city: c, venue: v as typeof v & { bookingUrl?: string } })))
      .find(x => typeof x.venue.bookingUrl === "string");
    if (seedWithBooking) {
      expect(venueBookingLink(seedWithBooking.venue.name, seedWithBooking.city)).toBe(seedWithBooking.venue.bookingUrl);
    }
    expect(venueBookingLink("Nonexistent Spot", "sf")).toBeUndefined();
    expect(venueBookingLink("Brooklyn Museum", "nyc")).toBe("https://secure.brooklynmuseum.org/");
    expect(venueBookingLink("Brooklyn Museum", "sf")).toBeUndefined();
  });
});

describe("Pass 3 Wave 2: Natural-language scheduling, counter-proposal relay, 3->2 pivot, and day-of coordination", () => {
  test("natural-language availability tags handle relative days, after-hour, daypart exclusions, and bare evenings", () => {
    const tueTags = availabilityTags("tue after 6", START, CITY_TZ.sf);
    expect(tueTags).toContain("evening:Tue");

    const tomorrowDay = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][(localParts(START, CITY_TZ.sf).weekday + 1) % 7]!;
    const tmrwTags = availabilityTags("tomorrow afternoon", START, CITY_TZ.sf);
    expect(tmrwTags).toContain(`afternoon:${tomorrowDay}`);

    const weekendExcept = availabilityTags("free on weekends except sun morning", START, CITY_TZ.sf);
    expect(weekendExcept).toContain("morning:Sat");
    expect(weekendExcept).toContain("afternoon:Sat");
    expect(weekendExcept).toContain("evening:Sat");
    expect(weekendExcept).toContain("afternoon:Sun");
    expect(weekendExcept).toContain("evening:Sun");
    expect(weekendExcept).not.toContain("morning:Sun");
    // "after work" is an evening daypart: excepting it removes only that
    // evening, exactly like "except sun morning" removes only that morning.
    const weekendExceptAfterWork = availabilityTags("free on weekends except Sunday after work", START, CITY_TZ.sf);
        expect(weekendExceptAfterWork).toEqual([
            "morning:Sun", "afternoon:Sun", "morning:Sat", "afternoon:Sat", "evening:Sat",
          ]);
        expect(availabilityTags("Sunday mornings work, but not Sunday after work", START, CITY_TZ.sf))
      .toEqual(["morning:Sun"]);

    const evenings = availabilityTags("evenings work", START, CITY_TZ.sf);
    expect(evenings.filter(t => t.startsWith("evening:")).length).toBeGreaterThanOrEqual(5);
    expect(availabilityTags("any morning except Tuesday", START, CITY_TZ.sf))
      .toEqual(["morning:Mon", "morning:Wed", "morning:Thu", "morning:Fri"]);
    expect(availabilityTags("evenings work except Friday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu"]);
    expect(availabilityTags("any morning, not weekdays", START, CITY_TZ.sf)).toEqual([]);
    expect(availabilityTags("any night but Monday", START, CITY_TZ.sf))
      .toEqual(["evening:Tue", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("every evening but Monday", START, CITY_TZ.sf))
      .toEqual(["evening:Tue", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("each evening but Friday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu"]);
    expect(availabilityTags("each morning but Saturday", START, CITY_TZ.sf))
      .toEqual(["morning:Mon", "morning:Tue", "morning:Wed", "morning:Thu", "morning:Fri"]);
    expect(availabilityTags("all evenings but Friday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu"]);
    expect(availabilityTags("free most nights but Tuesday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("any morning but Saturday works", START, CITY_TZ.sf))
      .toEqual(["morning:Mon", "morning:Tue", "morning:Wed", "morning:Thu", "morning:Fri"]);
    expect(availabilityTags("every afternoon but Sunday", START, CITY_TZ.sf))
      .toEqual(["afternoon:Mon", "afternoon:Tue", "afternoon:Wed", "afternoon:Thu", "afternoon:Fri"]);
    expect(availabilityTags("weekdays but Tuesday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("any weekday but Friday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu"]);
    expect(availabilityTags("weeknights but Friday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu"]);
    expect(availabilityTags("weekends but Sunday", START, CITY_TZ.sf))
      .toEqual(["morning:Sat", "afternoon:Sat", "evening:Sat"]);
    expect(availabilityTags("weekday but Tuesday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("weeknight but Friday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu"]);
    expect(availabilityTags("weekend but Sunday", START, CITY_TZ.sf))
      .toEqual(["morning:Sat", "afternoon:Sat", "evening:Sat"]);
    expect(availabilityTags("weekdays but I'm busy", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("Mon-Fri evenings", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("Monday through Friday evenings", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("Tue-Thu mornings", START, CITY_TZ.sf))
      .toEqual(["morning:Tue", "morning:Wed", "morning:Thu"]);
    expect(availabilityTags("Mon.-Fri. evenings", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("Tue. through Thu. mornings", START, CITY_TZ.sf))
      .toEqual(["morning:Tue", "morning:Wed", "morning:Thu"]);
    expect(availabilityTags("Mon.-Fri. evenings but Tuesday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("Mon.-Fri. evenings don't work", START, CITY_TZ.sf)).toEqual([]);
    expect(availabilityTags("Mon.-Fri. mornings don't work", START, CITY_TZ.sf)).toEqual([]);
    expect(availabilityTags("not Mon.-Fri. evenings", START, CITY_TZ.sf)).toEqual([]);
    expect(availabilityTags("Mon-Fri mornings don't work", START, CITY_TZ.sf)).toEqual([]);
    expect(availabilityTags("Mon-Fri evenings but Tuesday", START, CITY_TZ.sf))
      .toEqual(["evening:Mon", "evening:Wed", "evening:Thu", "evening:Fri"]);
    expect(availabilityTags("not Mon-Fri evenings", START, CITY_TZ.sf)).toEqual([]);
    expect(availabilityTags("Mon-Fri evenings don't work", START, CITY_TZ.sf)).toEqual([]);
  });

  test("1-round asymmetric counter-proposal relays partner slot once and never loops", async () => {
    const w = new Mini([
      { id: "ana", name: "Ana", age: 30, area: "Williamsburg", interests: ["coffee", "hiking"] },
      { id: "ben", name: "Ben", age: 31, area: "Williamsburg", interests: ["coffee", "hiking"] },
    ]);
    await w.onboard("ana", "ben");
    const oppId = w.propose(["ana", "ben"], { category: "social", objective: "coffee" });
    expect(await w.runUntil(() => w.probed("ana") || w.probed("ben"))).toBe(true);

    const first = w.probed("ana") ? "ana" : "ben";
    const second = first === "ana" ? "ben" : "ana";
    const firstProbe = w.to(first).at(-1)!;
    const firstSlot = firstProbe.meta.timeOptions?.[0];
    expect(firstSlot).toBeDefined();

    await w.say(first, `${firstSlot!.label} works for me`);
    expect(await w.runUntil(() => w.probed(second))).toBe(true);

    const secondMark = w.mark();
    await w.say(second, "Yes, I'm interested. Neither of those works. How about Sunday 2pm?");
    expect(w.log("counter_proposal_relayed").length).toBe(1);
    const relayedOpp = w.net.exportState().opps.find(o => o.id === oppId)!;
    expect(relayedOpp.counterProposed).toBe(true);
    expect(w.probed(first)).toBe(true);
    expect(w.to(first, secondMark).length).toBeGreaterThan(0);

    await w.say(first, "Yes, I'm interested. Neither works. How about Monday 7pm?");
    expect(w.log("counter_proposal_relayed").length).toBe(1);
    const closedOpp = w.net.exportState().opps.find(o => o.id === oppId)!;
    expect(closedOpp.stage).toBe("closed");
  });

  test("counter-proposal naming today's weekday for tonight relays today, not next week", async () => {
    const w = new Mini([
      { id: "ana", name: "Ana", age: 30, area: "Williamsburg", interests: ["coffee", "hiking"] },
      { id: "ben", name: "Ben", age: 31, area: "Williamsburg", interests: ["coffee", "hiking"] },
    ]);
    await w.onboard("ana", "ben");
    const oppId = w.propose(["ana", "ben"], { category: "social", objective: "coffee" });
    expect(await w.runUntil(() => w.probed("ana") || w.probed("ben"))).toBe(true);

    const first = w.probed("ana") ? "ana" : "ben";
    const second = first === "ana" ? "ben" : "ana";
    const firstSlot = w.to(first).at(-1)!.meta.timeOptions?.[0];
    expect(firstSlot).toBeDefined();

    await w.say(first, `${firstSlot!.label} works for me`);
    expect(await w.runUntil(() => w.probed(second))).toBe(true);

    // The partner answers early the next morning, naming that same weekday for 8pm tonight:
    // 14 hours ahead, past the 12-hour partner lead. Rolling it to next week put the start
    // beyond the 7-day horizon, so the counter-proposal was dropped and the opp closed.
    await w.until(6);
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "long" }).format(w.clock.now());
    const tonight = w.clock.now() + 14 * HOUR;
    await w.say(second, `Yes, I'm interested. Neither of those works. How about ${weekday} 8pm?`);
    expect(w.log("counter_proposal_relayed").length).toBe(1);
    const relayedOpp = w.net.exportState().opps.find(o => o.id === oppId)!;
    expect(relayedOpp.counterProposed).toBe(true);
    expect(relayedOpp.picks?.[second]).toEqual([tonight]);
    expect(w.probed(first)).toBe(true);
  });

  test("booked 3->2 drop queues an opt-in 1:1 pivot, and MeetupCoordinator supports scoped removeMember, venue_full pivot, and T-60m late ETA", async () => {
    const w = new Mini([
      { id: "ana", name: "Ana", age: 30, area: "Williamsburg", interests: ["climbing", "coffee"] },
      { id: "ben", name: "Ben", age: 31, area: "Williamsburg", interests: ["climbing", "coffee"] },
      { id: "cy", name: "Cy", age: 29, area: "Williamsburg", interests: ["climbing", "coffee"] },
    ]);
    await w.onboard("ana", "ben", "cy");
    const groupId = w.propose(["ana", "ben", "cy"], { category: "hobby", objective: "climbing" });
    await w.answerProbes(["ana", "ben", "cy"]);
    expect(w.meetings.length).toBe(1);

    await w.say("cy", "I can't make it anymore");
    const orig = w.net.exportState().opps.find(o => o.id === groupId)!;
    expect(orig.stage).toBe("closed");
    const pivotLogs = w.log("group_two_person_pivot_queued");
    expect(pivotLogs).toHaveLength(1);
    expect(pivotLogs[0]!.detail.participants).toEqual(["ana", "ben"]);

    const venues = new VenueManager();
    const sfList = venues.listVenues("sf");
    const primary = sfList[0]!;
    const backup = sfList[1]!;
    const startMs = Date.UTC(2026, 9, 10, 20, 0);
    const sent: Array<{ to: MemberId; body: string; kind: string }> = [];
    const host: MeetupCoordHost = {
      venues,
      ratesPhotos: false,
      party: (_meetupId, id) => ({
        id,
        firstName: id === "ana" ? "Ana" : id === "ben" ? "Ben" : "Cy",
        age: 30,
        confirmed: true,
        optedOut: false,
      }),
      blocked: () => false,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => void sent.push({ to, body, kind: meta.kind }),
    };

    const coord = new MeetupCoordinator(host);
    coord.registerMeetup({
      meetupId: "m1",
      oppId: "opp1",
      app: "friendship",
      city: "sf",
      startMs,
      participants: ["ana", "ben"],
      confirmed: ["ana", "ben"],
      primaryVenueId: primary.id,
      backupVenueId: backup.id,
      venueName: primary.name,
      venueAddress: primary.address,
      arrivalLandmark: primary.arrivalLandmark,
    });
    coord.registerMeetup({
      meetupId: "m2",
      oppId: "opp2",
      app: "friendship",
      city: "sf",
      startMs: startMs + 3 * HOUR,
      participants: ["ana", "cy"],
      confirmed: ["ana", "cy"],
      primaryVenueId: primary.id,
      backupVenueId: backup.id,
      venueName: primary.name,
      venueAddress: primary.address,
      arrivalLandmark: primary.arrivalLandmark,
    });

    const earlyLate = coord.handleInbound("ana", "running 15 mins late", startMs - 50 * MINUTE, "m1");
    expect(earlyLate.handled).toBe(true);
    expect(earlyLate.state).toBe("late");
    expect(earlyLate.relayedTo).toEqual(["ben"]);
    expect(sent.some(m => m.to === "ben" && /15/.test(m.body))).toBe(true);

    const fullPivot = coord.handleInbound("ana", "this place is completely packed, no tables left", startMs - 5 * MINUTE, "m1");
    expect(fullPivot.handled).toBe(true);
    expect(fullPivot.state).toBe("venue_full");
    expect(fullPivot.pivotedToVenueId).toBe(backup.id);
    expect(venues.getVenue(primary.id)?.status).toBe("active");

    coord.removeMember("ana", "m1");
    const exported = coord.exportState();
    expect(exported.meetups.find(m => m.meetupId === "m1")?.closed).toBe(true);
    const m2 = exported.meetups.find(m => m.meetupId === "m2")!;
    expect(m2.closed).toBe(false);
    expect(m2.confirmed).toEqual(["ana", "cy"]);
  });
});

describe("Pass 3 Wave 2: MCP red-lines, anti-double-ping, reschedule, survey, and SMS commands", () => {
  test("a third person's red lines are not learned as the member's own", () => {
    expect(extractRedLineTags("My brother has a peanut allergy")).toEqual([]);
    expect(extractRedLineTags("My sister is vegan and keeps halal")).toEqual([]);
    expect(extractRedLineTags("He is strictly sober and uses a wheelchair")).toEqual([]);
    expect(extractRedLineTags('My friend said "I have a peanut allergy"')).toEqual([]);
    expect(extractRedLineTags("I have a peanut allergy")).toEqual(["severe_allergen"]);
    expect(extractRedLineTags("My friend and I are vegan")).toEqual(["vegan"]);
    expect(extractRedLineTags("I am vegan and my sister keeps halal")).toEqual(["vegan"]);
    expect(extractRedLineTags("I am vegan and my brother has a peanut allergy")).toEqual(["vegan"]);
    expect(extractRedLineTags("no bars please, wheelchair access needed")).toEqual(
      expect.arrayContaining(["strict_sober", "wheelchair"]));
  });

  test("MCP submit_profile persists red-line facets with zero unsolicited SMS double-ping and outputLeaks catches Pass 3 IDs", async () => {
    const redLines = extractRedLineTags("I keep halal, I'm strictly sober, severe peanut allergy, and I need wheelchair access.");
    expect(redLines).toEqual(expect.arrayContaining(["halal", "strict_sober", "severe_allergen", "wheelchair"]));

    const w = sfWorld([{ id: "mcp1", name: "Sam", age: 30, area: "Mission" }]);
    await w.say("mcp1", "hi!");
    const mark = w.mark();
    await w.net.onInbound({
      id: "mcp-turn-1",
      memberId: "mcp1",
      body: "I enjoy hiking and coffee. I keep halal, I'm strictly sober, have a severe peanut allergy, and need wheelchair access.",
      ts: w.clock.now() + MINUTE,
      channel: "sms",
      source: "mcp",
    });

    expect(w.to("mcp1", mark)).toHaveLength(0);
    expect(w.net.memberRedLines("mcp1")).toEqual(
      expect.arrayContaining(["halal", "strict_sober", "severe_allergen", "wheelchair"])
    );
    const nextQ = w.net.nextOnboardingQuestion("mcp1");
    expect(nextQ?.text.length).toBeGreaterThan(0);

    const snap = w.net.engineInput(w.clock.now());
    const exportedRedLines = snap.facets.filter(
      f => f.memberId === "mcp1" && f.scope === "agent_private" && f.source === "ai_memory"
    );
    expect(exportedRedLines.length).toBeGreaterThanOrEqual(4);

    for (const id of ["vv_9k2m1", "ma_7x8y9", "rsvp_4a5b6", "ep_1c2d3", "plan_9z8y7", "ntf_3e4f5", "ntwa_6g7h8"]) {
      expect(outputLeaks(`Status for ${id}`), id).toContain("internal_id");
    }
    expect(outputLeaks("Match is strictly halal and has a peanut allergy").length).toBeGreaterThan(0);
  });

  test("natural-language reschedule, bare YES/NO interruption survey, and human-friendly SMS commands work alongside canonical forms", async () => {
    const now = fromLocal(2026, 10, 6, 12, CITY_TZ.sf);
    const thu7pm = fromLocal(2026, 10, 8, 19, CITY_TZ.sf);
    const fri7pm = fromLocal(2026, 10, 9, 19, CITY_TZ.sf);

    const resched = parseRescheduleCommand("move Thursday to Friday at 7", CITY_TZ.sf, {
      now,
      bookings: [{ meetingAt: thu7pm }],
    });
    expect(resched).toEqual({ kind: "request", originalAt: thu7pm, proposedAt: fri7pm });

    const bareVote = parseRescheduleCommand("YES", CITY_TZ.sf, {
      now,
      pendingOfferRefs: ["abcdefghijklmnop"],
    });
    expect(bareVote).toEqual({ kind: "vote", accepted: true, ref: "abcdefghijklmnop" });

    const w = new Mini([
      { id: "ana", name: "Ana", age: 30, area: "Williamsburg" },
      { id: "ben", name: "Ben", age: 31, area: "Williamsburg" },
    ]);
    await w.onboard("ana", "ben");
    const oppId = w.propose(["ana", "ben"]);
    await w.run(HOUR);
    const state = w.net.exportState();
    const anaState = state.members.find(m => m.id === "ana")!;
    const benState = state.members.find(m => m.id === "ben")!;
    anaState.interruptionSurvey = { opportunityId: oppId, answeredAt: w.clock.now() - HOUR, sentAt: w.clock.now() };
    benState.interruptionSurvey = { opportunityId: oppId, answeredAt: w.clock.now() - HOUR, sentAt: w.clock.now() };
    delete anaState.awaiting;
    delete benState.awaiting;
    w.net.importState(state);

    const markAna = w.mark();
    await w.say("ana", "YES");
    expect(w.to("ana", markAna).some(m => m.body === "Thanks for the feedback.")).toBe(true);
    await w.say("ben", "NO");
    expect(w.log("interruption_feedback").map(l => l.detail.worthwhile)).toEqual([true, false]);

    const travel = travelPresenceCommand("I'm visiting SF May 10-14", fromLocal(2026, 4, 1, 12, CITY_TZ.sf));
    expect(travel?.city).toBe("sf");
    expect(travel?.dates?.from).toBe("2026-05-10");
    expect(travel?.dates?.to).toBe("2026-05-15");
    const april = fromLocal(2026, 4, 1, 12, CITY_TZ.sf);
    for (const request of [
      "I'm in SF and looking for a tennis partner",
      "I'm in LA this week, who should I meet?",
      "I'm in NYC but want to meet people in SF",
      "I'm in Miami so any beach volleyball folks?",
    ]) expect(travelPresenceCommand(request, april)).toBeUndefined();
    for (const [statement, city] of [
      ["I'm in NYC this weekend", "nyc"],
      ["I'm heading to LA tomorrow and staying till Sunday", "la"],
      ["I'm in SF but only until Friday", "sf"],
      ["I'm in NYC this weekend and next", "nyc"],
      ["I'll be in NYC and LA next week", "nyc"],
    ] as const) expect(travelPresenceCommand(statement, april)).toEqual({ city });
    const datedWithRequest = travelPresenceCommand("I'm visiting SF May 10-14 and want to meet founders", april);
    expect(datedWithRequest?.dates?.from).toBe("2026-05-10");
    expect(datedWithRequest?.dates?.to).toBe("2026-05-15");
    const exactWithRequest = travelPresenceCommand("I'll be in NYC from 2027-05-10 until 2027-05-15 and want to meet founders", april);
    expect(exactWithRequest?.dates?.from).toBe("2027-05-10");
    expect(exactWithRequest?.dates?.to).toBe("2027-05-15");

    expect(participationCommand("quiet hours 10:30pm to 7:30am")).toEqual({ kind: "quiet", hours: [22.5, 7.5] });
    expect(participationCommand("don't text me after 10:30 pm")).toEqual({ kind: "quiet", start: 22.5 });
    expect(participationCommand("don't text me before 7:30 am")).toEqual({ kind: "quiet", end: 7.5 });
    expect(participationCommand("don't text me after 22:30")).toEqual({ kind: "quiet", start: 22.5 });
    expect(participationCommand("don't text me after 10")).toEqual({ kind: "quiet", ask: "whole" });
    expect(participationCommand("don't text me before 7")).toEqual({ kind: "quiet", ask: "whole" });
    expect(participationCommand("don't text me after 22")).toEqual({ kind: "quiet", ask: "whole" });
    expect(participationCommand("stop receiving texts after 10")).toEqual({ kind: "quiet", ask: "whole" });
    expect(participationCommand("no me escribas después de las 10 o antes de las 7")).toEqual({ kind: "quiet", ask: "whole" });
    expect(participationCommand("don't text me after 10 and don't text me before 7")).toEqual({ kind: "quiet", ask: "whole" });
    expect(participationCommand("don't text me after midnight")).toEqual({ kind: "quiet", start: 0 });
    expect(participationCommand("don't text me before noon")).toEqual({ kind: "quiet", end: 12 });
    expect(participationCommand("don't text me after 12 midnight")).toEqual({ kind: "quiet", start: 0 });
    expect(participationCommand("don't text me before 12 noon")).toEqual({ kind: "quiet", end: 12 });
    expect(participationCommand("don't text me after 10 pm or before noon")).toEqual({ kind: "quiet", start: 22, end: 12 });
    expect(participationCommand("quiet hours 10 pm to midnight")).toEqual({ kind: "quiet", hours: [22, 0] });
    expect(participationCommand("quiet hours midnight to 8 am")).toEqual({ kind: "quiet", hours: [0, 8] });
    expect(participationCommand("quiet hours 10 pm to 12 midnight")).toEqual({ kind: "quiet", hours: [22, 0] });
    expect(optOutPhrase("don't text me after midnight")).toBe(false);
    expect(optOutPhrase("don't text me after 12 midnight")).toBe(false);
    expect(optOutPhrase("don't text me before noon")).toBe(false);
    expect(participationCommand("don't text me after 10?")).toBeUndefined();
    expect(participationCommand("she said don't text me after 10")).toBeUndefined();
    expect(participationCommand("pause me for a week")).toEqual({ kind: "mode", pause: true, durationDays: 7 });
    expect(participationCommand("pause for five days")).toEqual({ kind: "mode", pause: true, durationDays: 5 });
    expect(participationCommand("take a break for six weeks")).toEqual({ kind: "mode", pause: true, durationDays: 42 });
    expect(participationCommand("pause matching for ten days")).toEqual({ kind: "mode", pause: true, durationDays: 10 });
    expect(participationCommand("pause for twelve weeks")).toEqual({ kind: "mode", pause: true, durationDays: 84 });
    expect(participationCommand("pause for twelve months")).toEqual({ kind: "mode", pause: true, durationDays: 360 });
    expect(participationCommand("pause for 99 days")).toEqual({ kind: "mode", pause: true, durationDays: 99 });
    expect(participationCommand("pause for 0 days")).toBeUndefined();
    expect(participationCommand("resume")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("resume me")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("can you look at my resume?")).toBeUndefined();
    expect(participationCommand("she said resume")).toBeUndefined();
    expect(participationCommand("pause my texts until Monday")).toEqual({ kind: "mode", pause: true, untilWeekday: 0 });
    expect(participationCommand("pause matching until Friday")).toEqual({ kind: "mode", pause: true, untilWeekday: 4 });
    expect(participationCommand("take a break until tomorrow")).toEqual({ kind: "mode", pause: true, untilTomorrow: true });
    expect(participationCommand("she said pause my texts until Monday")).toBeUndefined();
    expect(participationCommand("pause my texts until Monday?")).toBeUndefined();
    expect(participationCommand("no more work stuff")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("No more dating suggestions, thank you.")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("No more friends suggestions.")).toEqual({ kind: "category", category: "social", enable: false });
    expect(participationCommand("Turn on friendship suggestions")).toEqual({ kind: "category", category: "social", enable: true });
    expect(participationCommand("turn off hobby suggestions please")).toEqual({ kind: "category", category: "hobby", enable: false });
    expect(participationCommand("turn off event suggestions")).toEqual({ kind: "category", category: "events", enable: false });
    expect(participationCommand("turn on event suggestions")).toEqual({ kind: "category", category: "events", enable: true });
    expect(participationCommand("no more event suggestions")).toEqual({ kind: "category", category: "events", enable: false });
    expect(participationCommand("Quiet hours 10 pm to 8 am please")).toEqual({ kind: "quiet", hours: [22, 8] });
    expect(participationCommand("take a break for two weeks, thanks")).toEqual({ kind: "mode", pause: true, durationDays: 14 });
    expect(participationCommand("Pause matching, thanks so much")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("turn off hobby suggestions, thank you very much")).toEqual({ kind: "category", category: "hobby", enable: false });
    expect(participationCommand("Resume matching, thanks a lot!")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("thanks so much")).toBeUndefined();
    expect(participationCommand("no thanks")).toBeUndefined();
    expect(participationCommand("thank you")).toBeUndefined();
    expect(participationCommand("she said pause matching, thanks")).toBeUndefined();
    expect(participationCommand("can you look at my resume please")).toBeUndefined();
    expect(participationCommand("pause matching please?")).toBeUndefined();

    expect(memberFactCommand("what do you know about me")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("edit fact 2 to coffee in Mission")).toEqual({
      kind: "correct",
      ref: "2",
      value: "coffee in Mission",
    });
    expect(memberFactCommand("set fact scope #1 to private")).toEqual({
      kind: "scope",
      ref: "1",
      scope: "agent_private",
    });
    expect(memberFactCommand("delete fact 3")).toEqual({ kind: "remove", ref: "3" });
    expect(memberFactCommand("Show my facts.")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("show my facts page 2!")).toEqual({ kind: "list", page: 2 });
    expect(memberFactCommand("What do you know about me.")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("Remove fact 3.")).toEqual({ kind: "remove", ref: "3" });
    expect(memberFactCommand("Set fact scope #1 to matching.")).toEqual({ kind: "scope", ref: "1", scope: "matchable" });
    expect(memberFactCommand(`Confirm fact edit pfc_${"a".repeat(32)}.`)).toEqual({ kind: "confirm", draft: `pfc_${"a".repeat(32)}` });
    expect(memberFactCommand(`Cancel fact edit pfc_${"b".repeat(32)}!`)).toEqual({ kind: "cancel", draft: `pfc_${"b".repeat(32)}` });
    expect(memberFactCommand("Correct fact 2 to I love hiking.")).toEqual({ kind: "correct", ref: "2", value: "I love hiking." });
    expect(memberFactCommand("remove fact 3..")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("show my facts, please")).toEqual({ kind: "invalid" });

    expect(profileReadRequest("check my profile")).toBeDefined();
    expect(profileReadRequest("Show me my current profile exactly as it is saved. Do not change anything.")?.decision.intent).toBe("OwnRead");
    expect(profileReadRequest("Show me his profile exactly as it's saved.")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("Show my Network profile exactly as it is saved, and change my name.")).toBeUndefined();
    expect(profileReadRequest("what's on my profile")).toBeDefined();
    expect(profileReadRequest("show my Friends profile, do not change anything")?.decision.intent).toBe("NamedRead");
    expect(profileReadRequest("show my Friends profile and do not change anything")?.decision.intent).toBe("NamedRead");
    expect(profileReadRequest("show my Friends profile, change my job")).toBeUndefined();
    expect(profileReadRequest("show me the profile you saved")?.decision.intent).toBe("OwnRead");
    expect(profileReadRequest("show me the profile you have saved")?.decision.intent).toBe("OwnRead");
    expect(profileReadRequest("show me the friends profile you saved")?.decision.intent).toBe("NamedRead");
    expect(profileReadRequest("show me his profile")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("let me see my profile")?.decision.intent).toBe("OwnRead");
    expect(profileReadRequest("i want to see my profile")?.decision.intent).toBe("OwnRead");
    expect(profileReadRequest("i'd like to see my profile")?.decision.intent).toBe("OwnRead");
    expect(profileReadRequest("i would like to read my profile")?.decision.intent).toBe("OwnRead");
    expect(profileReadRequest("please let me see my profile")?.decision.intent).toBe("OwnRead");
    expect(profileReadRequest("please i want to see my profile")?.decision.intent).toBe("OwnRead");
    expect(profileReadRequest("let me check my Friends profile")?.decision.intent).toBe("NamedRead");
    expect(profileReadRequest("let me see his profile")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("show my friend's profile")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("show my partner's profile")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("what does my brother's profile say")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("let me see my best friend's profile")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("show my friends' profile")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("show my friend's Friends profile")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("show my friends' Friends profile")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("let me see my best friend's saved Friends profile")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("show Alice's Friends profile")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("i want to change my profile")).toBeUndefined();
    expect(profileReadRequest("i want to see a movie")).toBeUndefined();
    expect(profileReadRequest("did you say let me see my profile")).toBeUndefined();
    expect(profileReadRequest("i want to see my profile and change my job")).toBeUndefined();
    const longProfile = savedProfileText(
      APPS.friendship,
      {
        app: "friendship",
        personId: "p1",
        memberId: "m1",
        state: "active",
        review: null,
        firstName: "Maya",
        profile: {
          homeCity: "sf",
          neighborhood: "Mission",
          about: "Enjoys long weekend trail runs and pour-over coffee. ".repeat(60),
          interests: ["coffee", "hiking", "pottery", "books", "running", "cooking", "chess"],
        },
        joinedAt: now,
        leftAt: null,
      },
      31
    );
    expect(longProfile.length).toBeLessThanOrEqual(1600);
    expect(longProfile).not.toContain("too long for one text");
    expect(longProfile).toContain("Here's your friends profile (summary):");
    expect(longProfile).toContain("Reply anytime to update it.");

    const ntwrkProfile = savedProfileText(
      APPS.ntwrk,
      {
        app: "ntwrk",
        personId: "p1",
        memberId: "m1",
        state: "active",
        review: null,
        firstName: "Carson",
        profile: { homeCity: "sf", about: "Building agents and running trails." },
        joinedAt: now,
        leftAt: null,
      },
      21,
      { activeLanes: ["Love", "Friendship"] },
    );
    expect(ntwrkProfile).toContain("Here's your Network profile:");
    expect(ntwrkProfile).not.toContain("Here is your saved");
    expect(ntwrkProfile).not.toContain("The Network profile");
    expect(ntwrkProfile).toContain("Reply anytime to update it.");

    const solo = soloConciergeRequest("anything fun tonight in Mission", "sf");
    expect(solo).toMatchObject({ period: "tonight", area: "Mission District", mentioned: true });
  });

  test("already-onboarded teenAdmitted 17yo on friends opens social people_request cleanly while initial teen onboarding completes without solo venue spam", async () => {
    const w = new Mini([], {
      app: "friendship",
      city: "la",
      maxNewPerDay: 0,
      plans: false,
      engine: { cities: ["la"] },
      inlineJudge: simulatedReviewJudge({ exceptions: false }),
    });
    const startMs = w.clock.now();
    const addMember = (id: MemberId, name: string, age: number, birthKey: number, interests: string[]) => {
      w.members.push({
        id,
        name,
        homeCity: "la",
        state: "normal",
        joinedAt: startMs,
        age,
        birthExact: true, ageCheckPassed: true,
        birthKey,
        ageConflict: false,
        teenBarred: false,
        unansweredProactive: 0,
        prefs: {
          categoriesOptIn: ["social", "hobby", "events"],
          quietHours: [22, 8],
          romanceOptIn: false,
          formats: ["one_to_one", "small_group"],
          maxTravelMinutes: 45,
          onlyWhenAsked: false,
        },
      });
      w.presence.push({ memberId: id, city: "la", type: "home", areas: ["Silver Lake"] });
      for (const tag of interests) {
        w.facets.push({
          id: `${id}:interest:${tag}`,
          memberId: id,
          kind: "interest",
          value: tag,
          tags: [tag],
          scope: "shareable",
          provenance: "said",
          confidence: 0.95,
          validFrom: startMs - DAY,
          source: "chat",
          observedAt: startMs - DAY,
          inferred: false,
          confirmedByMember: true,
        });
      }
    };
    addMember("teen17", "Devon Brooks", 17, 20081214, ["film", "coffee"]);
    addMember("peer18", "Jordan Lee", 18, 20080215, ["film", "coffee"]);

    // Initial teen onboarding completes cleanly without solo venue spam
    await w.say("teen17", "hi!");
    const m1 = w.mark();
    await w.say("teen17", "Meeting new friends.");
    expect(w.to("teen17", m1).map(m => m.body)).toContain(
      "Thanks, that helps. When are you usually free, and which neighborhood are you around most?",
    );
    const m2 = w.mark();
    await w.say("teen17", "Weekends and evenings.");
    expect(w.to("teen17", m2).map(m => m.body)).toContain(
      "Last one for now: do you prefer one-on-one or small groups?",
    );
    const m3 = w.mark();
    await w.say("teen17", "Small groups are great.");
    expect(w.to("teen17", m3).map(m => m.body)).toContain(
      "Got it, thanks. I'll only text when something looks worth it.",
    );

    // Onboard peer18 on friendship as well
    for (const msg of ["hi!", "Meeting new friends.", "Weekends and evenings.", "Small groups are great."]) {
      await w.say("peer18", msg);
    }

    // Active onboarded teenAdmitted 17yo sending a social people_request MUST reach openRequest (NOT loop back into availability!)
    const mReq = w.mark();
    await w.say("teen17", "I want to meet new friends who are into indie films!");
    const reqReplies = w.to("teen17", mReq).map(m => m.body);
    expect(reqReplies).not.toContain(
      "Thanks, that helps. When are you usually free, and which neighborhood are you around most?",
    );
    const state = w.net.exportState();
    const teenReqs = state.requests.filter(r => r.memberId === "teen17" && r.kind === "people");
    expect(teenReqs.length).toBeGreaterThanOrEqual(1);
    const teenOpp = state.opps.find(
      o => o.origin === "request" && o.participants.includes("teen17") && o.participants.includes("peer18"),
    );
    expect(teenOpp).toBeDefined();
  });
});
