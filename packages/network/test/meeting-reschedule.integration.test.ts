import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { publicAppId, DAY, HOUR, MINUTE, SimClock, fromLocal, seedVenuesForCity } from "@thenetwork/core";
import { calendarPreloadPath, calendarSource } from "../../core/src/generated/calendarFreeBusy.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import type { CalendarPreloadRequest } from "../../core/src/svc/calendar-scheduling.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { PLAN_VENUES, planVenuesForCity } from "../src/plans.ts";
import { describeBookingStart, localBookingStart, parseNaturalReschedule, parseRescheduleCommand, rescheduleNoticeCurrent, rescheduleOfferKey, rescheduleUpdateKey } from "../src/rescheduling.ts";
import { Mini, START } from "./mini.ts";

const ids = ["a", "b", "c"];
const originalAt = Date.UTC(2026, 9, 10, 17);
const proposedAt = Date.UTC(2026, 9, 11, 18);
const request = `RESCHEDULE ${localBookingStart(originalAt)} TO ${localBookingStart(proposedAt)}`;

async function bookedFixture() {
  const w = new Mini(ids.map(id => ({
    id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"],
    skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }],
  })), { plans: false });
  await w.onboard(...ids);
  const id = w.propose(ids);
  await w.answerProbes(ids);
  expect(w.meetings).toHaveLength(1);
  const state = w.net.exportState();
  const o = state.opps.find(item => item.id === id)!;
  expect(o.stage).toBe("scheduled");
  const venue = PLAN_VENUES.find(place => place.id === "mccarren-park")!;
  Object.assign(o, { meetingAt: originalAt, venue: venue.name, venueArea: venue.area });
  w.net.importState(state);
  const booking = () => w.net.exportState().opps.find(item => item.id === id)!;
  const vote = (member: string) => {
    const line = w.to(member).find(message => message.body.includes("Reply RESCHEDULE YES"))?.body;
    expect(line, JSON.stringify({ member, messages: w.to(member), guard: w.log("guard_blocked"), refusals: w.log("send_refused") })).toBeDefined();
    expect(line!).toContain(describeBookingStart(proposedAt));
    return /RESCHEDULE YES [a-p]{16}/.exec(line!)![0];
  };
  return { w, id, booking, vote };
}

test("only each participant's own answer to the exact offer commits a changed time across restart", async () => {
  const { w, id, booking, vote } = await bookedFixture();
  await w.say("a", request);
  await w.run(HOUR);
  const yes = Object.fromEntries(ids.map(member => [member, vote(member)]));
  expect(new Set(Object.values(yes)).size).toBe(3);
  expect(booking()).toMatchObject({ meetingAt: originalAt, reschedule: { accepted: [], roster: ids } });
  const draft = booking().reschedule!;
  const oldOfferKey = rescheduleOfferKey(draft, "c");
  expect(rescheduleNoticeCurrent({ ...booking(), current: true }, ids, "c", oldOfferKey, w.clock.now(), true)).toBe(true);
  expect(w.net.rescheduleReplyCurrent("c", oldOfferKey)).toBe(true);
  expect(w.net.rescheduleReplyCurrent("b", oldOfferKey)).toBe(false);

  await w.say("b", yes.a!);
  await w.net.onInbound({ id: "profile-reschedule", memberId: "a", body: yes.a!, ts: w.clock.now(), channel: "sms", source: "mcp" });
  expect(booking().reschedule?.accepted).toEqual([]);
  await w.say("a", yes.a!);
  await w.say("a", yes.a!);
  await w.say("b", yes.b!);
  expect(booking()).toMatchObject({ meetingAt: originalAt, reschedule: { accepted: ["a", "b"] } });

  w.restart();
  await w.say("c", yes.c!);
  const committed = booking();
  expect(committed).toMatchObject({ meetingAt: proposedAt, scheduleRevision: 1, confirmed: ids });
  expect(committed.reschedule).toBeUndefined();
  expect(rescheduleNoticeCurrent({ ...committed, current: true }, ids, "c", oldOfferKey, w.clock.now(), true)).toBe(false);
  expect(w.net.rescheduleReplyCurrent("c", oldOfferKey)).toBe(false);
  expect(rescheduleNoticeCurrent({ ...committed, current: true }, ids, "c", rescheduleUpdateKey(id, 1, "c"), w.clock.now(), true)).toBe(true);
  expect(rescheduleNoticeCurrent({ ...committed, current: true }, ids, "c", rescheduleUpdateKey(id, 0, "c"), w.clock.now(), true)).toBe(false);
  expect(w.meetings.at(-1)).toMatchObject({ proposalId: id, at: proposedAt, previousAt: originalAt });
  await w.say("c", yes.c!);
  expect(w.log("meeting_rescheduled")).toHaveLength(1);
});

test("the reschedule example in the format reply starts an offer instead of repeating the format reply", async () => {
  const { w, booking, vote } = await bookedFixture();
  await w.say("a", "reschedule to Sunday 2pm");
  await w.run(HOUR);
  expect(w.to("a").some(message => message.body.includes("I've asked the others about moving to"))).toBe(true);
  expect(booking()).toMatchObject({ meetingAt: originalAt, reschedule: { proposedAt, accepted: ["a"], roster: ids } });
  await w.say("b", vote("b"));
  await w.say("c", vote("c"));
  expect(booking()).toMatchObject({ meetingAt: proposedAt, scheduleRevision: 1, confirmed: ids });
  expect(booking().reschedule).toBeUndefined();
});

test("conditional and question reschedule texts keep the format reply instead of starting an offer", async () => {
  const { w, booking } = await bookedFixture();
  await w.say("a", "reschedule to Sunday 2pm if it rains");
  await w.run(HOUR);
  expect(booking().reschedule).toBeUndefined();
  expect(booking().meetingAt).toBe(originalAt);
  expect(w.to("a").some(message => message.body.includes("Tell me which day and time"))).toBe(true);
  await w.say("a", "reschedule to Sunday 2pm?");
  await w.run(HOUR);
  expect(booking().reschedule).toBeUndefined();
  expect(booking().meetingAt).toBe(originalAt);
});

test("a reschedule offer stops being current when a participant books near the proposed time", async () => {
  const { w, id, booking } = await bookedFixture();
  await w.say("a", request);
  await w.run(HOUR);
  const draft = booking().reschedule!;
  const offerKey = rescheduleOfferKey(draft, "c");
  expect(w.net.rescheduleReplyCurrent("c", offerKey)).toBe(true);

  const state = w.net.exportState();
  const conflict = structuredClone(state.opps.find(item => item.id === id)!);
  conflict.id = "booked-near-proposed";
  conflict.meetingAt = proposedAt + HOUR;
  conflict.reschedule = undefined;
  state.opps.push(conflict);
  w.net.importState(state);

  expect(w.net.rescheduleReplyCurrent("c", offerKey)).toBe(false);
});

test("decline and expiry keep the original booking and invalidate queued offers", async () => {
  const { w, booking, vote } = await bookedFixture();
  await w.say("a", request);
  await w.run(HOUR);
  const originalVote = vote("b");
  await w.say("b", originalVote);
  expect(booking().reschedule?.accepted).toEqual(["b"]);
  await w.say("b", originalVote.replace(" YES ", " NO "));
  expect(booking().reschedule).toBeUndefined();
  await w.say("b", originalVote);
  expect(booking().meetingAt).toBe(originalAt);
  await w.say("a", request);
  const draft = booking().reschedule!;
  const expired = { ...booking(), current: true };
  expect(rescheduleNoticeCurrent(expired, ids, "a", rescheduleOfferKey(draft, "a"), draft.expiresAt, true)).toBe(false);
  w.clock.set(draft.expiresAt);
  await w.net.tick(w.clock.now());
  expect(booking()).toMatchObject({ meetingAt: originalAt, stage: "scheduled" });
  expect(booking().reschedule).toBeUndefined();
  expect(w.log("meeting_rescheduled")).toEqual([]);
});

test.each(["no", "yes"] as const)("a newer day-of check-in %s answers the check-in, not an older open reschedule offer", async answer => {
  const { w, id, booking, vote } = await bookedFixture();
  w.clock.set(originalAt - 4 * HOUR);
  await w.say("a", request);
  await w.net.tick(w.clock.now());
  const explicitYes = vote("b");
  expect(booking().reschedule?.accepted).toEqual([]);

  w.clock.set(originalAt - 3 * HOUR);
  await w.net.tick(w.clock.now());
  expect(w.net.memberList().find(m => m.id === "b")?.awaiting).toMatchObject({
    kind: "booked", oppId: id, bookedCheckIn: { meetingAt: originalAt, revision: 0 },
  });

  await w.say("b", answer);
  if (answer === "no") {
    expect(booking().stage).toBe("closed");
  } else {
    expect(booking()).toMatchObject({ stage: "scheduled", meetingAt: originalAt, reschedule: { accepted: [] } });
    await w.say("b", explicitYes);
    expect(booking().reschedule?.accepted).toEqual(["b"]);
  }
});

test.each(["no", "yes"] as const)("a bare %s to a newer reschedule offer after a day-of check-in answers the offer and keeps the booking on no", async answer => {
  const { w, id, booking, vote } = await bookedFixture();
  w.clock.set(originalAt - 3 * HOUR);
  await w.net.tick(w.clock.now());
  expect(w.net.memberList().find(m => m.id === "b")?.awaiting).toMatchObject({
    kind: "booked", oppId: id, bookedCheckIn: { meetingAt: originalAt, revision: 0 },
  });

  w.clock.set(originalAt - 2 * HOUR);
  await w.say("a", request);
  await w.run(HOUR);
  vote("b");
  expect(booking().reschedule?.accepted).toEqual([]);

  await w.say("b", answer);
  if (answer === "no") {
    expect(booking()).toMatchObject({ stage: "scheduled", meetingAt: originalAt });
    expect(booking().reschedule).toBeUndefined();
  } else {
    expect(booking()).toMatchObject({ stage: "scheduled", meetingAt: originalAt, reschedule: { accepted: ["b"] } });
  }
});

test.each(["no", "yes"] as const)("a bare reschedule %s answers the offer while only the booking notice waits", async answer => {
  const { w, id, booking, vote } = await bookedFixture();
  expect(w.net.memberList().find(m => m.id === "b")?.awaiting).toMatchObject({ kind: "booked", oppId: id });
  expect(w.net.memberList().find(m => m.id === "b")?.awaiting?.bookedCheckIn).toBeUndefined();

  await w.say("a", request);
  await w.run(HOUR);
  vote("b");

  await w.say("b", answer);
  if (answer === "no") {
    expect(booking()).toMatchObject({ stage: "scheduled", meetingAt: originalAt });
    expect(booking().reschedule).toBeUndefined();
  } else {
    expect(booking()).toMatchObject({ stage: "scheduled", meetingAt: originalAt, reschedule: { accepted: ["b"] } });
  }
});

test("a bare crew answer does not vote on an open reschedule offer", async () => {
  const { w, id, booking, vote } = await bookedFixture();
  await w.say("a", request);
  await w.run(HOUR);
  const explicitYes = vote("b");
  const state = w.net.exportState();
  const crewId = "crew-reschedule-fixture";
  const at = w.clock.now();
  state.plans!.crewOffers.push({
    crew: {
      id: crewId, activityId: "climbing", venueId: "mccarren-park", city: "nyc", members: ids,
      cadenceDays: 7, hostRotation: ids, sessions: [], handedOff: false, slot: { start: originalAt },
    },
    planId: id, at, offered: ids, yes: [], no: [],
  });
  state.members.find(m => m.id === "b")!.awaiting = { kind: "crew", crewId, at };
  w.net.importState(state);

  await w.say("b", "no");
  expect(booking()).toMatchObject({ stage: "scheduled", meetingAt: originalAt, reschedule: { accepted: [] } });
  expect(w.net.exportState().plans!.crewOffers.find(offer => offer.crew.id === crewId)?.no).toEqual(["b"]);
  await w.say("b", explicitYes);
  expect(booking().reschedule?.accepted).toEqual(["b"]);
});

test("committed reschedule moves the arrival pre-brief, arrival relay, and no-show window to the new time", async () => {
  const pair = ["a", "b"];
  const w = new Mini(pair.map(id => ({
    id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint", quietHours: [22, 8], interests: ["climbing", "hiking"],
    skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }],
  })), { plans: false, arrivalBriefs: true });
  await w.onboard(...pair);
  const id = w.propose(pair);
  await w.answerProbes(pair);
  const initialAt = w.net.exportState().opps.find(item => item.id === id)!.meetingAt!;
  const nextAt = initialAt + 24 * HOUR;
  await w.say("a", `RESCHEDULE ${localBookingStart(initialAt)} TO ${localBookingStart(nextAt)}`);
  await w.run(HOUR);
  const code = (member: string) => /RESCHEDULE YES [a-p]{16}/.exec(
    w.to(member).find(message => message.body.includes("Reply RESCHEDULE YES"))!.body,
  )![0];
  const yesA = code("a"), yesB = code("b");
  await w.say("a", yesA);
  w.restart();
  await w.say("b", yesB);
  expect(w.net.exportState().opps.find(item => item.id === id)?.meetingAt).toBe(nextAt);

  const beforeOldWindow = w.sent.length;
  w.clock.set(initialAt - 70 * MINUTE);
  await w.net.tick(w.clock.now());
  const oldBriefs = w.sent.slice(beforeOldWindow).filter(s => s.meta.proposalId === id && /Heads up for/i.test(s.body));

  w.clock.set(initialAt - 10 * MINUTE);
  const bBeforeOldArrival = w.to("b").length;
  await w.say("a", "Just got here!");
  const oldArrivalRelays = w.to("b").slice(bBeforeOldArrival).map(m => m.body);

  w.clock.set(initialAt + 50 * MINUTE);
  await w.net.tick(w.clock.now());
  const oldNoShows = w.log("provisional_no_show").map(l => l.detail.memberId);
  const bStrikesAfterOldSlot = w.net.exportState().members.find(m => m.id === "b")?.strikes ?? 0;

  const beforeNewBrief = w.sent.length;
  w.clock.set(nextAt - 70 * MINUTE);
  await w.net.tick(w.clock.now());
  const newBriefs = w.sent.slice(beforeNewBrief).filter(s => s.meta.proposalId === id && /Heads up for/i.test(s.body));

  await w.say("b", "Sounds good!");
  w.clock.set(nextAt - 10 * MINUTE);
  const bBeforeNewArrival = w.to("b").length;
  await w.say("a", "Just got here!");
  const newArrivalRelayed = w.to("b").slice(bBeforeNewArrival).some(m => /Anton just arrived/i.test(m.body));

  expect({
    oldBriefRecipients: oldBriefs.map(s => s.to).sort(),
    oldArrivalRelays,
    oldNoShows,
    bStrikesAfterOldSlot,
    newBriefRecipients: newBriefs.map(s => s.to).sort(),
    newArrivalRelayed,
  }).toEqual({
    oldBriefRecipients: [],
    oldArrivalRelays: [],
    oldNoShows: [],
    bStrikesAfterOldSlot: 0,
    newBriefRecipients: ["a", "b"],
    newArrivalRelayed: true,
  });
});

test("a member outside New York reschedules with the starts their booking message shows", async () => {
  const w = new Mini([], { city: "sf", engine: { cities: ["sf"] }, plans: false });
  for (const [id, name, area] of [["s1", "Ana Diaz", "Mission"], ["s2", "Ben Ito", "Hayes Valley"]] as const) {
    w.members.push({
      id, name, homeCity: "sf", state: "normal", joinedAt: w.clock.now(), age: 30, unansweredProactive: 0,
      prefs: { categoriesOptIn: ["social", "hobby"], quietHours: [23, 7], romanceOptIn: false, formats: ["one_to_one", "small_group"], maxTravelMinutes: 45, onlyWhenAsked: false },
    });
    w.presence.push({ memberId: id, city: "sf", type: "home", areas: [area] });
    for (const tag of ["climbing", "hiking"]) w.facets.push({ id: `${id}:interest:${tag}`, memberId: id, kind: "interest", value: tag, tags: [tag], scope: "matchable", provenance: "said", confidence: 0.9, validFrom: w.clock.now(), source: "chat", observedAt: w.clock.now(), inferred: false, confirmedByMember: true });
    w.intents.push({ id: `${id}:want:0`, memberId: id, objective: "find climbing partners", category: "hobby", horizonDays: 60, status: "active", createdAt: w.clock.now() });
  }
  await w.onboard("s1", "s2");
  const id = w.propose(["s1", "s2"]);
  await w.answerProbes(["s1", "s2"]);
  expect(w.meetings).toHaveLength(1);
  const state = w.net.exportState();
  const o = state.opps.find(item => item.id === id)!;
  expect(o.stage).toBe("scheduled");
  const venue = planVenuesForCity("sf")[0]!;
  Object.assign(o, { meetingAt: originalAt, venue: venue.name, venueArea: venue.area });
  w.net.importState(state);
  const booking = () => w.net.exportState().opps.find(item => item.id === id)!;

  await w.say("s1", request);
  expect(booking().reschedule).toBeUndefined();
  const cityRequest = `RESCHEDULE ${localBookingStart(originalAt, "America/Los_Angeles")} TO ${localBookingStart(proposedAt, "America/Los_Angeles")}`;
  await w.say("s1", cityRequest);
  expect(booking().reschedule, JSON.stringify({ replies: w.to("s1").map(s => s.body), refusals: w.log("send_refused") })).toMatchObject({ originalAt, proposedAt });
  const offer = w.to("s2").find(message => message.body.includes("Reply RESCHEDULE YES"))?.body;
  expect(offer).toContain(describeBookingStart(proposedAt, "America/Los_Angeles"));
  expect(offer).not.toContain("New York");
});

test.skipIf(!pgAvailable).each([false, true])(
  "a queued reschedule offer is suppressed at claim time when a participant books near the proposed time (conflict=%s)",
  async hasConflict => {
    const url = await migratedDb("network_reschedule_booked_near_claim");
    const clock = new SimClock(START);
    const app = APPS.friendship;
    const phones = ["+12125550781", "+12125550782"] as const;
    const calls: string[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550780", clock, log: () => {}, provider: {
      kind: "sim", send: async req => {
        calls.push(req.idempotencyKey);
        return { providerMessageId: `sim:${req.idempotencyKey}`, status: "sent" };
      },
    } });
    const service = new NetworkService({ url, clock, photoStorage: null, log: () => {}, notify: false, adapter,
      networks: [{ id: "friendship:nyc" }], env: { PLATFORM_ENV: "dev" }, network: { plans: false, growth: false } });
    try {
      await service.start();
      const rt = service.runtimes.get("friendship:nyc")!;
      const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
      const members: { id: string; name: string; e164: string }[] = [];
      for (const [name, e164] of [["Ari", phones[0]], ["Bren", phones[1]]] as const) {
        const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error("Fixture join was refused");
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        members.push({ id: joined.membership.memberId, name, e164 });
        await adapter.engaged(e164);
      }
      const [first, second] = members as [typeof members[0], typeof members[0]];
      const w = new Mini(members.map(({ id, name }) => ({
        id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"],
        skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }],
      })), { app: app.id, plans: false });
      w.verify(first.id, second.id);
      await w.onboard(first.id, second.id);
      const oppId = w.propose([first.id, second.id]);
      await w.answerProbes([first.id, second.id]);
      const seeded = w.net.exportState();
      const booked = seeded.opps.find(item => item.id === oppId)!;
      const venue = PLAN_VENUES.find(place => place.id === "mccarren-park")!;
      Object.assign(booked, { meetingAt: originalAt, venue: venue.name, venueArea: venue.area });
      w.net.importState(seeded);
      await w.say(first.id, request);
      const afterReq = w.net.exportState();
      const withDraft = afterReq.opps.find(item => item.id === oppId)!;
      const draft = withDraft.reschedule!;
      expect(draft).toMatchObject({ originalAt, proposedAt });
      const offerKey = rescheduleOfferKey(draft, second.id);
      const offerBody = w.to(second.id).find(m => m.body.includes("Reply RESCHEDULE YES"))!.body;
      clock.set(w.clock.now());

      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: afterReq.members, opps: afterReq.opps });
        rt.unit.sends.push({
          id: offerKey, memberId: second.id, to: second.e164, body: offerBody,
          kind: "transactional", type: "reschedule_offer", oppId, proactive: false, system: false, ts: clock.now(),
        });
      });
      expect(await adapter.queue.statusOf(offerKey)).toBe("retry_scheduled");

      clock.advance(HOUR);
      if (hasConflict) {
        await rt.unitOfWork(net => {
          const current = net.exportState();
          const conflict = structuredClone(current.opps.find(item => item.id === oppId)!);
          conflict.id = "booked-near-proposed-queue";
          conflict.meetingAt = proposedAt + HOUR;
          conflict.reschedule = undefined;
          current.opps.push(conflict);
          net.importState(current);
        });
      }
      await adapter.queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      await rt.deliver();

      expect(calls.filter(key => key === `tn:${offerKey}`)).toHaveLength(hasConflict ? 0 : 1);
      expect(await adapter.queue.statusOf(offerKey)).toBe(hasConflict ? "suppressed_ineligible" : "sent");
    } finally {
      await service.close();
      await dropDb(url);
    }
  },
  120_000,
);

test.skipIf(!pgAvailable).each([
  { name: "a service turn in a San Francisco runtime parses reschedule starts in Pacific time for calendar preloads", kind: "strict" },
  { name: "signed named weekdays select the intended booking and require the other member's exact answer", kind: "named" },
  { name: "a signed reschedule delayed past local midnight selects the booking from the receipt date (spec/meetingReschedule.md)", kind: "delayed" },
] as const)("$name", async ({ kind }) => {
  const named = kind !== "strict";
  const delayed = kind === "delayed";
  const url = await migratedDb("network_reschedule_sf_service");
  const clock = new SimClock(START);
  const app = APPS.friendship;
  const turnSecret = "synthetic-sf-reschedule-turn-secret";
  const calendarSecret = "synthetic-sf-reschedule-calendar-secret";
  const safetyToken = "synthetic-sf-reschedule-safety-token";
  const connectionId = "22222222-2222-4222-8222-222222222222";
  const phones = ["+14155550181", "+14155550182", "+14155550184"] as const;
  const tz = "America/Los_Angeles";
  const original = named ? fromLocal(2026, 10, 8, 18, tz) : originalAt;
  const proposed = named ? fromLocal(2026, 10, delayed ? 10 : 9, 19, tz) : proposedAt;
  const reads: CalendarPreloadRequest[] = [];
  let deliveries = 0;
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, notify: false,
    tokens: `safety@friendship:${safetyToken}`,
    env: {
      PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: turnSecret,
      NETWORK_CALENDAR_FREE_BUSY_SECRET: calendarSecret,
      NETWORK_CLOUD_DELIVERY_ORIGIN: "https://calendar.invalid",
    },
    networks: [{ id: "friendship:sf", matchingEnabled: false }],
    ...(named ? { adapter: (_net, runtime) => new BlooioAdapter({ app: runtime.app.id, city: runtime.city, clock,
      from: "+14155550183", env: {}, log: () => {}, provider: { kind: "sim", send: async () => ({
        providerMessageId: `sf-reschedule-${++deliveries}`, status: "queued" as const,
      }) },
    }) } : {}),
    calendarFreeBusyFetch: async (destination, init) => {
      const req = new Request(destination, init);
      expect(req.url).toBe(`https://calendar.invalid${calendarPreloadPath}`);
      const raw = await req.text();
      const parsed = JSON.parse(raw) as CalendarPreloadRequest;
      reads.push(parsed);
      const now = clock.now();
      const source = { app: parsed.app, memberId: parsed.memberId, purpose: parsed.purpose, provider: calendarSource, connectionId };
      const body = JSON.stringify({
        app: parsed.app, personId: parsed.personId, memberId: parsed.memberId, purpose: parsed.purpose,
        requestSha256: createHash("sha256").update(raw).digest("hex"), issuedAt: now, expiresAt: now + 29_000,
        grant: { ...source, active: true, grantedAt: START, expiresAt: now + 5 * MINUTE },
        observation: { ...source, observedAt: now, coverage: parsed.coverage, busy: [] },
      });
      const headers = await svcSign(calendarSecret, { method: "POST", path: calendarPreloadPath, id: `calendar-read:${parsed.nonce}:proof`, body, nowS: Math.floor(now / 1000) });
      return new Response(body, { headers });
    },
  });
  let listener: HttpServer | undefined;
  const turn = async (id: string, text: string, from: string, receivedAt = clock.now()) => {
    const input: TurnRequest = { app: publicAppId(app.id), from, messageId: id, text, channel: "blooio", transport: "imessage", receivedAt, to: null };
    const body = JSON.stringify(input);
    const auth = await svcSign(turnSecret, { method: "POST", path: TURN_PATH, id, body, nowS: Math.floor(clock.now() / 1000) });
    if (listener) return fetch(new URL(TURN_PATH, listener.url), { method: "POST", headers: { "Content-Type": "application/json", ...auth }, body });
    return service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers: { "Content-Type": "application/json", ...auth }, body }));
  };

  try {
    await service.start();
    if (named) listener = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
    const members: { id: string; name: string; area: string }[] = [];
    for (const [i, e164] of (delayed ? phones : phones.slice(0, 2)).entries()) {
      const name = ["Ana Diaz", "Ben Ito", "Cora Chen"][i]!;
      const area = ["Mission", "Hayes Valley", "Mission"][i]!;
      const joined = await service.accounts.join(app, { e164, personId: null }, {
        firstName: name.split(" ")[0]!, age: 30, homeCity: "sf", consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${name}`);
      const id = joined.membership.memberId;
      for (const check of ["age", "liveness"]) {
        const verified = await service.fetch(new Request(`http://localhost/apps/friendship/members/${encodeURIComponent(id)}/verify`, {
          method: "POST",
          headers: { authorization: `Bearer ${safetyToken}`, "content-type": "application/json" },
          body: JSON.stringify({ check, result: "pass", note: "Adult SF reschedule fixture" }),
        }));
        expect(await verified.json()).toEqual({ ok: true });
      }
      members.push({ id, name, area });
    }
    const [first, second, other] = members as [typeof members[number], typeof members[number], typeof members[number]?];
    const world = new Mini([], { app: app.id, city: "sf", engine: { cities: ["sf"] }, growth: false, plans: false });
    for (const m of members) {
      world.members.push({
        id: m.id, name: m.name, homeCity: "sf", state: "normal", joinedAt: world.clock.now(), age: 30, unansweredProactive: 0,
        prefs: { categoriesOptIn: ["social", "hobby"], quietHours: [23, 7], romanceOptIn: false, formats: ["one_to_one", "small_group"], maxTravelMinutes: 45, onlyWhenAsked: false },
      });
      world.presence.push({ memberId: m.id, city: "sf", type: "home", areas: [m.area] });
      for (const tag of ["climbing", "hiking"]) world.facets.push({ id: `${m.id}:interest:${tag}`, memberId: m.id, kind: "interest", value: tag, tags: [tag], scope: "matchable", provenance: "said", confidence: 0.9, validFrom: world.clock.now(), source: "chat", observedAt: world.clock.now(), inferred: false, confirmedByMember: true });
      world.intents.push({ id: `${m.id}:want:0`, memberId: m.id, objective: "find climbing partners", category: "hobby", horizonDays: 60, status: "active", createdAt: world.clock.now() });
    }
    world.verify(...members.map(member => member.id));
    await world.onboard(...members.map(member => member.id));
    const oppId = world.propose([first.id, second.id]);
    await world.answerProbes([first.id, second.id]);
    const fixture = world.net.exportState();
    const booked = fixture.opps.find(item => item.id === oppId)!;
    const venue = planVenuesForCity("sf")[0]!;
    clock.set(world.clock.now());
    const rt = service.runtimes.get("friendship:sf")!;
    Object.assign(booked, { meetingAt: original, venue: venue.name, venueArea: venue.area });
    if (named) {
      const catalog = await rt.meetup.upsertVenue({ ...seedVenuesForCity("sf")[0]!,
        id: "named-reschedule-fixture-cafe", name: "Named Reschedule Fixture Cafe",
        hours: Array.from({ length: 7 }, (_, weekday) => ({ weekday, openMin: 0, closeMin: 1440 })),
      });
      Object.assign(booked, { venueId: catalog.id, venue: catalog.name, venueArea: catalog.neighborhood });
    }
    const unrelated = { ...booked, id: "unrelated-sf-booking", meetingAt: original + (delayed ? DAY : 2 * DAY) };
    if (other) {
      unrelated.participants = [second.id, other.id];
      unrelated.status = [[second.id, "yes"], [other.id, "yes"]];
      unrelated.confirmed = unrelated.participants;
    }
    await rt.unitOfWork(n => n.importState({ ...n.exportState(), members: fixture.members, opps: [booked, unrelated] }));

    expect((await turn("sf-calendar-enable", "CALENDAR", phones[0])).status).toBe(200);
    if (delayed) expect((await turn("sf-other-calendar-enable", "CALENDAR", phones[2])).status).toBe(200);
    reads.length = 0;
    if (delayed) {
      const midnight = fromLocal(2026, 10, 8, 0, tz);
      const receivedAt = midnight - 2 * MINUTE;
      clock.set(midnight + 2 * MINUTE);
      expect((await turn("sf-relative-reschedule-delayed", "move tomorrow to Saturday at 7", phones[1], receivedAt)).status).toBe(200);
      const drafts = (await rt.pg.load())?.opps.flatMap(opp => opp.reschedule ? [{
        id: opp.id, originalAt: opp.reschedule.originalAt, proposedAt: opp.reschedule.proposedAt,
      }] : []);
      expect(drafts).toEqual([{ id: oppId, originalAt: original, proposedAt: proposed }]);
      expect(reads.map(read => read.memberId)).toEqual([first.id]);

      reads.length = 0;
      expect((await turn("sf-relative-reschedule-past", "move Friday to today at 11:59pm", phones[1], receivedAt)).status).toBe(200);
      expect((await rt.pg.load())?.opps.find(item => item.id === unrelated.id)?.reschedule).toBeUndefined();
      expect(reads).toEqual([]);
      return;
    }
    if (named) {
      const booking = async () => (await rt.pg.load())?.opps.find(item => item.id === oppId);
      expect((await turn("sf-reschedule-wrong-weekday", "move our meeting from Wednesday to Friday at 7", phones[1])).status).toBe(200);
      expect((await booking())?.reschedule).toBeUndefined();
      expect(reads).toEqual([]);

      const offer = async (messageId: string) => {
        expect((await turn(messageId, "move Thursday to Friday at 7", phones[1])).status).toBe(200);
        const draft = (await booking())?.reschedule;
        expect(draft).toMatchObject({ originalAt: original, proposedAt: proposed, accepted: [second.id] });
        if (!draft) throw new Error("Expected a signed reschedule offer");
        const key = rescheduleOfferKey(draft, first.id);
        expect(await rt.scoped(tx => tx`select status from platform.outbound where app_id='friendship' and member_id=${first.id} and id=${key}`))
          .toEqual([{ status: "accepted" }]);
      };

      await offer("sf-reschedule-named");
      expect(reads.map(r => r.memberId)).toEqual([first.id]);
      expect(await booking()).toMatchObject({ meetingAt: original });
      clock.advance(MINUTE);
      expect((await turn("sf-reschedule-named-no", "no", phones[0])).status).toBe(200);
      expect((await booking())?.reschedule).toBeUndefined();
      expect(await booking()).toMatchObject({ meetingAt: original });

      clock.advance(MINUTE);
      await offer("sf-reschedule-named-again");
      clock.advance(MINUTE);
      expect((await turn("sf-reschedule-named-yes", "yes", phones[0])).status).toBe(200);
      expect(await booking()).toMatchObject({ meetingAt: proposed, scheduleRevision: 1, venueId: booked.venueId });
      expect((await booking())?.reschedule).toBeUndefined();
      expect((await rt.pg.load())?.opps.find(item => item.id === unrelated.id)?.meetingAt).toBe(unrelated.meetingAt);
      return;
    }
    expect((await turn("sf-reschedule-ny-tz", request, phones[1])).status).toBe(200);
    expect(reads).toEqual([]);

    const sfRequest = `RESCHEDULE ${localBookingStart(originalAt, "America/Los_Angeles")} TO ${localBookingStart(proposedAt, "America/Los_Angeles")}`;
    expect((await turn("sf-reschedule-pacific-tz", sfRequest, phones[1])).status).toBe(200);
    expect(reads.map(r => r.memberId)).toEqual([first.id]);
    expect((await rt.pg.load())?.opps.find(item => item.id === oppId)?.reschedule).toMatchObject({ originalAt, proposedAt });
  } finally {
    await listener?.stop(true);
    await service.close();
    await dropDb(url);
  }
}, 120_000);

test("a weekday-named reschedule lands on the named day, not one day later", () => {
  const nowMs = Date.UTC(2026, 9, 5, 16);
  const originalAt = Date.UTC(2026, 9, 7, 22);
  expect(parseNaturalReschedule("move it to Friday", { nowMs, tz: "America/New_York", originalAt }))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 9, 22) });
});
test("naming today's weekday reschedules to next week, not tomorrow", () => {
  const nowMs = Date.UTC(2026, 9, 5, 16);
  const originalAt = Date.UTC(2026, 9, 7, 22);
  expect(parseNaturalReschedule("move it to Monday", { nowMs, tz: "America/New_York", originalAt }))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 12, 22) });
});

test("a bare hour after the day is read as a 12-hour time, not dropped", () => {
  const nowMs = Date.UTC(2026, 9, 5, 16);
  const originalAt = Date.UTC(2026, 9, 7, 22);
  expect(parseNaturalReschedule("move it to Saturday at 7", { nowMs, tz: "America/New_York", originalAt }))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 10, 23) });
  expect(parseNaturalReschedule("move it to Saturday at 9", { nowMs, tz: "America/New_York", originalAt }))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 11, 1) });
  expect(parseNaturalReschedule("move it to Saturday at 11", { nowMs, tz: "America/New_York", originalAt }))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 10, 15) });
  expect(parseNaturalReschedule("move it to Friday 7", { nowMs, tz: "America/New_York", originalAt }))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 9, 23) });
  expect(parseNaturalReschedule("move it to Saturday 7:30", { nowMs, tz: "America/New_York", originalAt }))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 10, 23, 30) });
  expect(parseNaturalReschedule("move it to Friday 6:45", { nowMs, tz: "America/New_York", originalAt }))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 9, 22, 45) });
  const morningOriginal = Date.UTC(2026, 9, 7, 14);
  expect(parseNaturalReschedule("move it to Saturday at 8", { nowMs, tz: "America/New_York", originalAt: morningOriginal }))
    .toEqual({ kind: "request", originalAt: morningOriginal, proposedAt: Date.UTC(2026, 9, 10, 12) });
  expect(parseNaturalReschedule("move it to Saturday at 7 or 8", { nowMs, tz: "America/New_York", originalAt }))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 10, 22) });
});

test("reschedule votes accept a single trailing period or exclamation mark but reject questions", () => {
  const ref = "abcdefghijklmnop";
  expect(parseRescheduleCommand(`RESCHEDULE YES ${ref}.`)).toEqual({ kind: "vote", accepted: true, ref });
  expect(parseRescheduleCommand(`RESCHEDULE NO ${ref}!`)).toEqual({ kind: "vote", accepted: false, ref });
  expect(parseRescheduleCommand(`RESCHEDULE YES ${ref}`)).toEqual({ kind: "vote", accepted: true, ref });
  expect(parseRescheduleCommand(`RESCHEDULE YES ${ref}?`)?.kind).not.toBe("vote");
});

test("explicit reschedule requests accept a single trailing period or exclamation mark but reject questions", () => {
  const expected = { kind: "request", originalAt, proposedAt };
  expect(parseRescheduleCommand(request)).toEqual(expected);
  expect(parseRescheduleCommand(`${request}.`)).toEqual(expected);
  expect(parseRescheduleCommand(`${request}!`)).toEqual(expected);
  expect(parseRescheduleCommand(`${request}?`)?.kind).not.toBe("request");
  expect(parseRescheduleCommand(`${request}..`)?.kind).not.toBe("request");
  expect(parseRescheduleCommand(`${request} please`)?.kind).not.toBe("request");
});

test.each(["no", "yes"] as const)("a bare %s signed before a reschedule offer expires, handled after expiry, never cancels the booking", async answer => {
  const { w, booking } = await bookedFixture();
  await w.say("a", request);
  await w.run(HOUR);
  const draft = booking().reschedule!;
  expect(draft.offered).toContain("b");
  // The answer is signed one second before expiry but only handled after it:
  // expiry leaves the original booking in place (spec/meetingReschedule.md),
  // so the bare answer must not fall through to the booked-seat drop.
  w.clock.set(draft.expiresAt + 1000);
  await w.net.tick(w.clock.now());
  expect(booking().reschedule).toBeUndefined();
  const signedAt = draft.expiresAt - 1000;
  const mark = w.mark();
  await w.net.onInbound({ id: "late-handled-vote", memberId: "b", body: answer, ts: signedAt, signedReceivedAt: signedAt, channel: "sms" });
  expect(booking()).toMatchObject({ stage: "scheduled", meetingAt: originalAt });
  expect(booking().status).toContainEqual(["b", "yes"]);
  expect(w.log("meeting_rescheduled")).toEqual([]);
  const replies = w.to("b", mark).map(message => message.body);
  if (answer === "no") {
    expect(replies).toContain("Thanks. I closed that time change request.");
  } else {
    expect(replies.some(body => body.includes("original booking time still stands"))).toBe(true);
  }
});

test("a bare no signed exactly at reschedule expiry is not a timely offer answer", async () => {
  const { w, booking } = await bookedFixture();
  await w.say("a", request);
  await w.run(HOUR);
  const draft = booking().reschedule!;
  w.clock.set(draft.expiresAt + 1000);
  await w.net.tick(w.clock.now());
  const mark = w.mark();
  await w.net.onInbound({ id: "at-expiry-vote", memberId: "b", body: "no", ts: draft.expiresAt, signedReceivedAt: draft.expiresAt, channel: "sms" });
  expect(w.to("b", mark).map(message => message.body)).not.toContain("Thanks. I closed that time change request.");
  expect(booking().status).not.toContainEqual(["b", "yes"]);
});

test("an expired reschedule tombstone ages out instead of answering days later", async () => {
  const { w, booking } = await bookedFixture();
  await w.say("a", request);
  await w.run(HOUR);
  const draft = booking().reschedule!;
  w.clock.set(draft.expiresAt + DAY + 1000);
  await w.net.tick(w.clock.now());
  expect(booking().rescheduleExpired).toBeUndefined();
  const signedAt = draft.expiresAt - 1000;
  const mark = w.mark();
  await w.net.onInbound({ id: "aged-tombstone-vote", memberId: "b", body: "no", ts: signedAt, signedReceivedAt: signedAt, channel: "sms" });
  expect(w.to("b", mark).map(message => message.body)).not.toContain("Thanks. I closed that time change request.");
});

test("a roster change at expiry does not reopen the bare-no booking cancellation", async () => {
  const { w, id, booking } = await bookedFixture();
  await w.say("a", request);
  await w.run(HOUR);
  const draft = booking().reschedule!;
  expect(draft.offered).toContain("b");
  const state = w.net.exportState();
  const opp = state.opps.find(item => item.id === id)!;
  opp.status = opp.status.map(([member, status]) => [member, member === "c" ? "dropped" : status] as typeof opp.status[number]);
  w.net.importState(state);
  w.clock.set(draft.expiresAt + 1000);
  await w.net.tick(w.clock.now());
  const signedAt = draft.expiresAt - 1000;
  const mark = w.mark();
  await w.net.onInbound({ id: "roster-changed-vote", memberId: "b", body: "no", ts: signedAt, signedReceivedAt: signedAt, channel: "sms" });
  expect(booking()).toMatchObject({ stage: "scheduled", meetingAt: originalAt });
  expect(booking().status).toContainEqual(["a", "yes"]);
  expect(booking().status).toContainEqual(["b", "yes"]);
  expect(w.to("b", mark).map(message => message.body)).toContain("Thanks. I closed that time change request.");
});
