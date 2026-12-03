import { expect, test, vi } from "vitest";
import { DAY, HOUR, MINUTE, SimClock, seedVenuesForCity, type VenueRecord } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { formatSilentPartnerVenueSwap } from "../src/copy.ts";
import { Mini, type Spec } from "./mini.ts";

test.skipIf(!pgAvailable).each([
  { outcome: "changes the booked place and sends only a neutral peer notice", replace: true, text: "Can we go somewhere else? I am strictly sober and only eat halal food." },
  { outcome: "changes the booked place after a direct meeting question", replace: true, text: "Could we meet somewhere else? I am strictly sober and only eat halal food." },
  { outcome: "remembers the rejected venue after asking for a place or pause", replace: false, text: "Can we go somewhere else? This place is too expensive." },
  { outcome: "swaps an unlisted booking only to a free venue and does not repeat either place", replace: true, recheck: "unlisted", text: "Can we go somewhere else? This place is too expensive." },
  { outcome: "skips a quarantined candidate on a second signed objection", replace: true, recheck: "quarantine", text: "Could we meet somewhere else? I am strictly sober and only eat halal food." },
  { outcome: "pauses on the third signed objection", replace: true, recheck: "limit", text: "Can we go somewhere else? I am strictly sober and only eat halal food." },
  { outcome: "can retry the second signed objection after a failed catalog read", replace: true, recheck: "outage", text: "Could we meet somewhere else? I am strictly sober and only eat halal food." },
  { outcome: "uses the current food hall allergy flag for a newly disclosed allergy", replace: true, recheck: "new_allergy", text: "Could we meet somewhere else? I am strictly sober and only eat halal food." },
  { outcome: "uses the current food hall allergy flag for an already recorded allergy", replace: true, recheck: "existing_allergy", text: "Could we meet somewhere else? I am strictly sober and only eat halal food. I have a severe peanut allergy." },
])("a private venue objection $outcome", async ({ replace, recheck, text }) => {
  const url = await migratedDb("venue_private_swap");
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const app = APPS.friends;
  const key = "synthetic-private-venue-swap-turn-key";
  const from = "+12125550895";
  const peer = "+12125550896";
  const sends: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550894", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      sends.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: "friends:nyc", matchingEnabled: false }],
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: key }, network: { plans: false, growth: false } });
  let http: HttpServer | undefined;
  try {
    await service.start();
    http = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
    const rt = service.runtimes.get("friends:nyc")!;
    const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
    const members: Spec[] = [];
    for (const { name, phone } of [{ name: "Ari", phone: from }, { name: "Bren", phone: peer }]) {
      const joined = await service.accounts.join(app, { e164: phone, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error("Fixture join was refused");
      const id = joined.membership.memberId;
      for (const check of ["age", "liveness"] as const) {
        expect(await service.verify(staff, rt, id, check, "pass", "fixture verification")).toEqual({ ok: true });
      }
      members.push({ id, name, age: 30, area: "Williamsburg", interests: ["coffee"], wants: [{ objective: "meet someone for coffee", category: "hobby" }] });
      await adapter.engaged(phone);
    }
    const ids = members.map(member => member.id);
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(clock.now());
    fixture.verify(...ids);
    await fixture.onboard(...ids);
    const oppId = fixture.propose(ids);
    await fixture.answerProbes(ids);
    const state = fixture.net.exportState();
    const booking = state.opps.find(opp => opp.id === oppId);
    if (!booking || booking.stage !== "scheduled" || booking.meetingAt === undefined) throw new Error("Fixture pair is not booked");
    const meetingAt = booking.meetingAt;
    clock.set(meetingAt - 30 * MINUTE);
    const allergyRecheck = recheck === "new_allergy" || recheck === "existing_allergy";
    const unlisted = recheck === "unlisted";
    const atLimit = recheck === "limit";
    const template: VenueRecord = {
      ...seedVenuesForCity("nyc")[0]!, id: "fixture-garden-cafe", name: "Garden Cafe", neighborhood: "Williamsburg",
      address: "100 Test Avenue", lat: 40.7143, lng: -73.9573, category: allergyRecheck ? "food_hall" : "coffee_shop", priceTier: 1, ageMin: 0,
      allAges: true, ...(atLimit ? { noiseLevel: "quiet" as const } : {}), isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, halalFriendly: true,
      severeAllergenSafe: allergyRecheck,
      lastVerifiedAt: clock.now(), hours: Array.from({ length: 7 }, (_, weekday) => ({ weekday, openMin: 0, closeMin: 1440 })),
    };
    const original = unlisted
      ? { ...template, id: "columbus-park", name: "Columbus Park", neighborhood: "Chinatown" }
      : await rt.meetup.upsertVenue(replace
      ? { ...template, id: "fixture-cocktail-room", name: "Cocktail Room", category: "cocktail_bar",
        allAges: false, ageMin: 21, isBarOnly: true, isAlcoholCentric: true, alcoholOptional: false, halalFriendly: false }
      : { ...template, id: "fixture-original-cafe", name: "Original Cafe", priceTier: 0 });
    await rt.meetup.upsertVenue({ ...template, id: "fixture-corner-cafe", name: "Corner Cafe", halalFriendly: false });
    const replacement = await rt.meetup.upsertVenue(unlisted ? { ...template, priceTier: 0 } : atLimit ? { ...template, wheelchairAccessible: false } : template);
    const checkLater = recheck && !unlisted;
    const second = checkLater ? await rt.meetup.upsertVenue({ ...template, id: "fixture-next-cafe", name: "Next Cafe", ...(atLimit ? { wheelchairAccessible: true } : {}) }) : undefined;
    const third = checkLater ? await rt.meetup.upsertVenue({ ...template, id: "fixture-spare-cafe", name: "Spare Cafe", ...(atLimit ? { wheelchairAccessible: true } : {}) }) : undefined;
    booking.venueId = original.id;
    booking.venue = original.name;
    booking.venueArea = original.neighborhood;
    booking.venueSuggestion = undefined;
    await rt.unitOfWork(net => {
      net.importState({ ...net.exportState(), members: state.members, opps: state.opps });
    });
    expect((await rt.pg.load())?.opps.find(opp => opp.id === oppId)?.venueId).toBe(original.id);
    const futurePick = () => rt.unitOfWork(net => net.proposeTopOneVenueFor(ids, meetingAt + DAY, {
      city: "nyc", venues: [original],
    }).current?.venue.id);
    if (!replace) expect(await futurePick()).toBe(original.id);

    const origin = http.url;
    async function signedObjection(messageId: string, text: string) {
      const body = JSON.stringify({ messageId, channel: "blooio", from, to: null, transport: "imessage", receivedAt: clock.now(), app: app.id, text } satisfies TurnRequest);
      const headers = await svcSign(key, { method: "POST", path: TURN_PATH, body, id: messageId, nowS: Math.floor(clock.now() / 1000) });
      const response = await fetch(new URL(TURN_PATH, origin), { method: "POST", headers, body });
      expect(response.status).toBe(200);
      return response.json();
    }
    const sentBefore = sends.length;
    const firstReply = await signedObjection("synthetic-private-venue-objection", text);
    expect(firstReply).toMatchObject({
      outcome: "handled",
      replies: [expect.stringContaining(replace ? replacement.name : "name a public spot you like nearby, or try again next week")],
    });
    await rt.deliver();

    const saved = await rt.pg.load();
    if (!replace) {
      expect(saved?.opps.find(opp => opp.id === oppId)).toMatchObject({ stage: "scheduled", meetingAt, venueId: original.id });
      expect(sends.slice(sentBefore).filter(send => send.to === peer)).toEqual([]);
      expect(await futurePick()).toBeUndefined();
      return;
    }
    expect(saved?.opps.find(opp => opp.id === oppId)).toMatchObject({ stage: "scheduled", meetingAt, venueId: replacement.id, venue: replacement.name });
    expect(saved?.meetups?.meetups.find(meetup => meetup.meetupId === oppId)?.activeVenueId).toBe(replacement.id);
    if (unlisted) {
      expect(saved?.opps.find(opp => opp.id === oppId)?.venueSuggestion?.rejectedIds).toContain(original.id);
      expect(await signedObjection("synthetic-private-venue-objection", text)).toEqual(firstReply);
      await rt.deliver();
      const beforeSecond = sends.length;
      clock.advance(MINUTE);
      expect(await signedObjection("synthetic-unlisted-no-alternative", text)).toMatchObject({
        outcome: "handled",
        replies: [expect.stringContaining("name a public spot you like nearby, or try again next week")],
      });
      await rt.deliver();
      expect(sends.slice(beforeSecond).filter(send => send.to === peer)).toEqual([]);
      expect(sends.slice(sentBefore).filter(send => send.to === peer)).toHaveLength(1);
      expect((await rt.pg.load())?.opps.find(opp => opp.id === oppId)).toMatchObject({
        stage: "scheduled", meetingAt, venueId: replacement.id,
        venueSuggestion: { rejectedIds: expect.arrayContaining([original.id, replacement.id]) },
      });
      return;
    }
    expect(saved?.members.find(member => member.id === ids[0])?.learned.redLines).toEqual(expect.arrayContaining(["strict_sober", "halal"]));
    expect(saved?.members.find(member => member.id === ids[1])?.learned.redLines).toBeUndefined();
    expect(sends.slice(sentBefore).filter(send => send.to === peer).map(send => send.text)).toEqual([
      "Quick tweak for Saturday 10 AM: let's do Garden Cafe (Williamsburg) instead. Still works for you?",
    ]);
    if (second && third) {
      const suggestion = saved?.opps.find(opp => opp.id === oppId)?.venueSuggestion;
      expect(suggestion?.backup?.venue.id).toBe(second.id);
      const followup = recheck === "new_allergy"
        ? "Can we go somewhere else? I have a severe peanut allergy."
        : atLimit ? "Can we go somewhere else? I need wheelchair access."
          : "Can we go somewhere else? It is too crowded there.";
      if (recheck === "quarantine") {
        expect((await rt.meetup.updateVenueStatus(second.id, "suspect_closed"))?.venue.status).toBe("suspect_closed");
      } else if (allergyRecheck) {
        expect(suggestion?.candidates.find(candidate => candidate.venue.id === second.id)?.venue.severeAllergenSafe).toBe(true);
        expect(saved?.members.find(member => member.id === ids[0])?.learned.redLines?.includes("severe_allergen"))
          .toBe(recheck === "existing_allergy");
        expect(await rt.meetup.upsertVenue({ ...second, severeAllergenSafe: false }))
          .toMatchObject({ status: "active", severeAllergenSafe: false });
      } else if (recheck === "outage") {
        const unavailable = vi.spyOn(rt.meetup, "venueCatalogSnapshot").mockRejectedValue(new Error("Synthetic catalog read failure"));
        clock.advance(MINUTE);
        const beforeOutage = sends.length;
        try {
          expect(await signedObjection("synthetic-private-venue-objection-during-outage", followup)).toMatchObject({
            outcome: "handled", replies: [expect.stringContaining("name a public spot you like nearby, or try again next week")],
          });
        } finally { unavailable.mockRestore(); }
        expect(sends.slice(beforeOutage).filter(send => send.to === peer)).toEqual([]);
        const unchanged = await rt.pg.load();
        expect(unchanged?.opps.find(opp => opp.id === oppId)).toMatchObject({ stage: "scheduled", meetingAt, venueId: replacement.id });
        expect(unchanged?.opps.find(opp => opp.id === oppId)?.venueSuggestion).toEqual(suggestion);
        expect(unchanged?.meetups?.meetups.find(meetup => meetup.meetupId === oppId)?.activeVenueId).toBe(replacement.id);
        expect(unchanged?.venues?.rejected.find(([memberId]) => memberId === ids[0])?.[1]).toContain(replacement.id);
      }
      const expected = recheck === "quarantine" || allergyRecheck ? third : second;
      clock.advance(MINUTE);
      const beforeSecond = sends.length;
      expect(await signedObjection("synthetic-private-venue-objection-after-recheck", followup))
        .toMatchObject({ outcome: "handled", replies: [expect.stringContaining(expected.name)] });
      await rt.deliver();
      const rebooked = await rt.pg.load();
      expect(rebooked?.opps.find(opp => opp.id === oppId)).toMatchObject({ stage: "scheduled", meetingAt, venueId: expected.id });
      expect(rebooked?.meetups?.meetups.find(meetup => meetup.meetupId === oppId)?.activeVenueId).toBe(expected.id);
      expect(sends.slice(beforeSecond).filter(send => send.to === peer).map(send => send.text)).toEqual([
        "Quick tweak for Saturday 10 AM: let's do " + expected.name + " (Williamsburg) instead. Still works for you?",
      ]);
      if (!atLimit) return;

      expect(rebooked?.opps.find(opp => opp.id === oppId)?.venueSuggestion?.pivotsUsed).toBe(2);
      expect(rebooked?.members.find(member => member.id === ids[0])?.learned.redLines)
        .toEqual(expect.arrayContaining(["strict_sober", "halal", "wheelchair"]));
      expect(rebooked?.opps.find(opp => opp.id === oppId)?.venueSuggestion?.candidates
        .some(candidate => candidate.venue.id === third.id)).toBe(true);

      clock.advance(MINUTE);
      const beforeThird = sends.length;
      const thirdId = "synthetic-private-venue-objection-at-limit";
      const thirdText = "This place is too loud. Can we go somewhere quiet instead?";
      const paused = await signedObjection(thirdId, thirdText);
      expect(paused).toMatchObject({ outcome: "handled", replies: [
        expect.stringContaining("name a public spot you like nearby, or try again next week"),
      ] });
      await rt.deliver();
      const afterThird = await rt.pg.load();
      expect(afterThird?.opps.find(opp => opp.id === oppId)).toMatchObject({
        stage: "scheduled", meetingAt, venueId: expected.id,
        venueSuggestion: {
          pivotsUsed: 3, action: "ask_user_spot_or_pause",
          rejectedIds: expect.arrayContaining([original.id, replacement.id, expected.id]),
        },
      });
      expect(afterThird?.opps.find(opp => opp.id === oppId)?.venueSuggestion?.candidates
        .some(candidate => candidate.venue.id === third.id)).toBe(true);
      expect(afterThird?.meetups?.meetups.find(meetup => meetup.meetupId === oppId)?.activeVenueId).toBe(expected.id);
      expect(afterThird?.members.find(member => member.id === ids[0])?.learned.redLines)
        .toEqual(expect.arrayContaining(["strict_sober", "halal", "wheelchair", "low_noise"]));
      expect(afterThird?.members.find(member => member.id === ids[1])?.learned.redLines).toBeUndefined();
      expect(sends.slice(beforeThird).filter(send => send.to === peer)).toEqual([]);
      expect(await signedObjection(thirdId, thirdText)).toEqual(paused);
      await rt.deliver();
      expect(sends.slice(sentBefore).filter(send => send.to === peer)).toHaveLength(2);
    }
  } finally {
    await http?.stop(true);
    await service.close();
    await dropDb(url);
  }
});

test.skipIf(!pgAvailable).each(["current", "peer dropped", "venue swapped again", "prefixed current", "prefixed peer dropped", "prefixed venue swapped again"] as const)(
  "a queued venue-swap notice rechecks the seat and the venue (%s)", async scenario => {
    const url = await migratedDb("venue_swap_notice_claim");
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS.friends;
    const appRuntime = "friends:nyc";
    const people = [
      { name: "Ari", e164: "+12125550891" },
      { name: "Bren", e164: "+12125550892" },
      { name: "Cory", e164: "+12125550893" },
    ];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550890", clock, log: () => {}, provider: {
      kind: "sim", send: async request => {
        calls.push(request);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    } });
    const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: appRuntime }],
      env: { PLATFORM_ENV: "dev" }, network: { plans: false, growth: false } });
    try {
      await service.start();
      const rt = service.runtimes.get(appRuntime)!;
      const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
      const members: Spec[] = [];
      for (const { name, e164 } of people) {
        const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error("Fixture join was refused");
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        members.push({ id: joined.membership.memberId, name, age: 30, area: "Greenpoint", interests: ["climbing"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] });
        await adapter.engaged(e164);
      }
      const ids = members.map(m => m.id) as [string, string, string];
      const peer = ids[2];
      const now = clock.now();
      const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
      fixture.clock.set(now);
      fixture.verify(...ids);
      await fixture.onboard(...ids);
      const oppId = fixture.propose([ids[0], ids[1]]);
      await fixture.answerProbes([ids[0], ids[1]]);
      const saved = fixture.net.exportState();
      const opp = saved.opps.find(o => o.id === oppId)!;
      expect(opp.stage).toBe("scheduled");
      opp.kind = "group";
      opp.participants = [...ids];
      opp.status = ids.map((id): [string, "yes"] => [id, "yes"]);
      opp.bookedTold = [...ids];
      opp.contacted = [...ids];
      opp.venue = "Venue B";
      opp.venueArea = "Area B";
      opp.venueId = "venue-b";
      const noticeId = "venue-swap-notice-fixture";
      const prefix = scenario === "prefixed peer dropped" ? "That plan didn't come together this time. " : scenario.startsWith("prefixed") ? "Got it, thanks. " : "";
      const body = prefix + formatSilentPartnerVenueSwap("Saturday at 11am", "Venue B", { area: "Area B" });
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps });
        rt.unit.sends.push({ id: noticeId, memberId: peer, to: people[2]!.e164, body, kind: "transactional",
          type: "scheduling", oppId, proactive: false, system: false, ts: now });
      });
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");
      clock.advance(HOUR);
      await rt.unitOfWork(net => {
        const current = net.exportState();
        const booked = current.opps.find(o => o.id === oppId)!;
        if (scenario.endsWith("peer dropped")) {
          booked.status = booked.status.map(([id, status]): [string, typeof status] => [id, id === peer ? "dropped" : status]);
        }
        if (scenario.endsWith("venue swapped again")) {
          booked.venue = "Venue C";
          booked.venueArea = "Area C";
          booked.venueId = "venue-c";
        }
        net.importState(current);
      });
      await adapter.queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      await rt.deliver();
      const sent = scenario.endsWith("current");
      expect(await adapter.queue.statusOf(noticeId)).toBe(sent ? "sent" : "suppressed_ineligible");
      expect(calls.filter(call => call.idempotencyKey === `tn:${noticeId}`)).toHaveLength(sent ? 1 : 0);
    } finally {
      await service.close();
      await dropDb(url);
    }
  },
);
