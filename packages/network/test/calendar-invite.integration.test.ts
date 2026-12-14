import { expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_SEED_VENUES, DAY, HOUR, MINUTE, SimClock, seedVenuesForCity } from "@thenetwork/core";
import { createBackend, loadConfig } from "../../../deploy/backend/backend.ts";
import { serveSite } from "../../../scripts/sites-dev.ts";
import { site } from "../../../sites/sites.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { bookedCancellationPrefix } from "../../core/src/generated/outboundAdmission.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { simulatedServiceJudge, SIM_REVIEW_JUDGE } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { bookedReminderKey } from "../src/network.ts";
import { PLAN_VENUES } from "../src/plans.ts";
import { localBookingStart, rescheduleUpdateKey, venueSwapUpdateKey } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

const provisionalAbsenceCountsOnce = "a signed self-report confirms the same provisional absence without a second strike";
const reportedAbsenceCountsOnce = "a signed self-report records a first absence with no arrival report";
const catalogVenueFeedback = "a signed feedback reply updates the prior for an existing catalog venue outside the seed set";
const calendarJourney = "a signed calendar request downloads the current booking with no participant details";
const calendarRevealExpiry = "a signed booking link expires four hours after the meeting at the public edge";
const expiredBookingNotice = "an original booking notice cannot send or replay once the meeting starts";
const curatedVenueBooking = "an official venue booking link follows the accepted meeting on both delivery paths";
const staleCuratedVenueBooking = "a booking link for a changed venue is suppressed at claim and signed replay";
const staleVenueSwap = "a venue change cannot send or replay after the time changes at the same venue";
const silentBookingConfirmation = "silent confirmation waits 48 hours from receipt and skips a held booking";
const explicitBookingConfirmation = "explicit confirmation requires the signed booking receipt before the answer";
const revisedBookingConfirmation = "a received original booking cannot confirm a revised venue still in the queue";
const museumLink = "https://secure.brooklynmuseum.org/";
const cancelAfterNotice = "a cancellation reaches a booked participant who received the details";
const cancelBeforeNotice = "a cancellation stays private from a booked participant whose details never sent";
const cancelWaitingForNotice = "a cancellation waits for a pending signed receipt of booking details";
const cancelAfterExpiredProviderNotice = "a cancellation is refused at once when the provider booking notice expired unknown";
const feedbackReception = "post-meeting feedback reaches only a participant who received the booking";
const feedbackWaitingForNotice = "post-meeting feedback waits for a pending signed receipt of booking details";
const attendanceRequiresBooking = "attendance records require receipt of the participant's booking";
const independentMeetingValue = "verified meeting value requires a distinct attendee's factual reply";
const sentimentIsNotMeetingProof = "two positive ratings without attendance confirmation do not establish verified value";
const heldBeforeAbsenceSave = "a phone hold during an absence save preserves unprojected local reliability";
const negativeSeedVenue = "LT-CORE-20 applies signed negative feedback to a seeded venue prior";
const bilateralRepeat = "LT-CORE-20 books a distinct venue after bilateral signed feedback and review";
const unilateralRepeat = "LT-CORE-20 does not queue a repeat from only one signed consent";

test.skipIf(!pgAvailable).each([
  calendarJourney, calendarRevealExpiry, expiredBookingNotice, curatedVenueBooking, staleCuratedVenueBooking, cancelAfterNotice, cancelBeforeNotice, cancelWaitingForNotice, cancelAfterExpiredProviderNotice, feedbackReception, feedbackWaitingForNotice,
  attendanceRequiresBooking, independentMeetingValue, sentimentIsNotMeetingProof, staleVenueSwap,
  silentBookingConfirmation, explicitBookingConfirmation, revisedBookingConfirmation,
] as const)("%s", async scenario => {
  await runCalendarScenario(scenario);
}, 120_000);

for (const scenario of [provisionalAbsenceCountsOnce, reportedAbsenceCountsOnce, catalogVenueFeedback, negativeSeedVenue, bilateralRepeat, unilateralRepeat]) {
  test.skipIf(!pgAvailable)(scenario, ({ onTestFinished }) => runCalendarScenario(scenario, onTestFinished), 120_000);
}

for (const wording of [
  { name: "records an explicit request", text: "It was great. I would love to meet them again.", consent: true },
  { name: "uses the delivered prompt after an independent positive description", text: "I had a good time. I would love to meet them again.", consent: true },
  { name: "uses the delivered prompt after comma-joined feedback", text: "I had a good time, I would love to meet them again.", consent: true },
  { name: "leaves a question on its earlier route", text: "I had a good time. I would love to meet again?", consent: false, sentiment: null },
  { name: "leaves an unbound other person on the earlier route", text: "I had a good time. I would love to meet again. I mean my cousin.", consent: false, sentiment: null },
  { name: "leaves a new people search on its earlier route", text: "I had a good time. Can you find me a new climbing partner?", consent: false, sentiment: null },
  { name: "keeps an explicit refusal", text: "It was great. I would not want to meet them again.", consent: false },
  { name: "keeps an uncertain reply", text: "It was great. I might want to meet them again.", consent: false },
  { name: "keeps unrelated use of again", text: "It was great. Thanks once again.", consent: false },
  { name: "leaves another person's quotation out", text: 'It was great. Blair told me: "I had a good time. I would love to meet them again."', consent: false },
  { name: "leaves a corrected request out", text: "It was great. I would love to meet them again. Actually, I'm not sure yet.", consent: false },
  { name: "leaves a question out", text: "It was great. I would love to meet them again?", consent: false },
  { name: "leaves an unrelated coworker out", text: "It was great. I talked with my coworker after. I would love to meet her again.", consent: false },
  { name: "leaves an explicit other referent out", text: "It was great. I would love to meet them again. I mean my cousin.", consent: false },
]) {
  test.skipIf(!pgAvailable)(`signed repeat feedback ${wording.name} (spec/repeatEncounter.md)`,
    ({ onTestFinished }) => runCalendarScenario(feedbackWaitingForNotice, onTestFinished, wording), 120_000);
}

const feedbackNegationCases = [
  { title: "direct negation preserves repeat consent", text: "It wasn't awkward at all. I would meet again.", sentiment: "neutral", repeatConsent: true },
  { title: "just before direct negation preserves repeat consent", text: "It just wasn't awkward. I would meet again.", sentiment: "neutral", repeatConsent: true },
  { title: "contrasting criticism prevents repeat consent", text: "It wasn't awkward but rude. I would meet again.", sentiment: "negative", repeatConsent: false },
  { title: "unpunctuated correction prevents repeat consent", text: "It wasn't awkward just rude. I would meet again.", sentiment: "negative", repeatConsent: false },
  { title: "additive criticism prevents repeat consent", text: "He wasn't just rude. I would meet again.", sentiment: "negative", repeatConsent: false },
] as const;

type FeedbackNegationCase = typeof feedbackNegationCases[number];

for (const feedbackCase of feedbackNegationCases) {
  test.skipIf(!pgAvailable)("signed feedback: " + feedbackCase.title, ({ onTestFinished }) =>
    runCalendarScenario(feedbackWaitingForNotice, onTestFinished, undefined, feedbackCase), 120_000);
}

test.skipIf(!pgAvailable)(heldBeforeAbsenceSave, ({ onTestFinished }) => runCalendarScenario(heldBeforeAbsenceSave, onTestFinished), 120_000);

async function runCalendarScenario(
  scenario: string,
  onTestFinished?: (cleanup: () => Promise<void>) => void,
  feedbackWording?: { text: string; consent: boolean; sentiment?: "neutral" | null },
  feedbackCase?: FeedbackNegationCase,
) {
  // spec/calendarInvite.md, "The member asks for one current booking"
  // spec/calendarInvite.md, "A calendar link follows the booked revision and the current owner"
  const url = await migratedDb("calendar_invite");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, scenario === expiredBookingNotice ? 19 : 16, 16));
  const secret = "a-synthetic-calendar-invite-fixture-secret";
  const safetyToken = "calendar-invite-friends-safety-fixture";
  const testsAbsence = scenario === provisionalAbsenceCountsOnce || scenario === reportedAbsenceCountsOnce || scenario === heldBeforeAbsenceSave;
  const phones = ["+12125550288", "+12125550289"];
  const app = APPS.friends;
  const city = scenario === negativeSeedVenue ? "sf" : "nyc";
  const runtimeId = `friends:${city}`;
  const testsRepeat = scenario === bilateralRepeat || scenario === unilateralRepeat;
  const delivered: SendRequest[] = [];
  const listeners: HttpServer[] = [];
  let siteFiles: string | undefined;
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null,
    tokens: `safety@friends:${safetyToken}`,
    adapter: (_net, runtime) => new BlooioAdapter({ app: runtime.app.id, city: runtime.city, clock, from: "+12125550160",
      env: {}, log: () => {}, provider: { kind: "sim", send: async request => {
        delivered.push(request);
        return { providerMessageId: `calendar-fixture-${delivered.length}`, status: "queued" };
      } },
    }),
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    calendarLinks: scenario === calendarJourney || scenario === calendarRevealExpiry,
    networks: [{ id: runtimeId, matchingEnabled: testsRepeat }, { id: "peon:nyc", matchingEnabled: false }],
    ...(testsRepeat ? { devMatching: [runtimeId], reviewJudge: simulatedServiceJudge({ exceptions: false }),
      network: { maxNewPerDay: 0, plans: false, growth: false } } : {}),
  });
  let http: HttpServer | undefined;
  const turn = (id: string, text = "calendar invite", from = phones[0]!): TurnRequest => ({ app: "friends", from, messageId: id,
    text, channel: "blooio", transport: "imessage", receivedAt: clock.now(), to: null });
  const send = async (input: TurnRequest) => {
    const body = JSON.stringify(input);
    const auth = await svcSign(secret, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(clock.now() / 1000) });
    if (http) return fetch(new URL(TURN_PATH, http.url), { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
    return service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body }));
  };
  const acceptCollected = async (input: TurnRequest, replyIds: string[]) => {
    const receipt: TurnReceiptRequest = { channel: input.channel, messageId: input.messageId, replyIds,
      providerMessageIds: ["calendar-fixture-collected"], historyRecorded: true, outcome: "accepted" };
    const body = JSON.stringify(receipt);
    const auth = await svcSign(secret, { method: "POST", path: TURN_RECEIPT_PATH, id: `${input.messageId}:receipt`, body, nowS: Math.floor(clock.now() / 1000) });
    if (http) return fetch(new URL(TURN_RECEIPT_PATH, http.url), { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
    return service.fetch(new Request(`http://localhost${TURN_RECEIPT_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body }));
  };
  const iCalTime = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, "");

  try {
    await service.start();
    if (onTestFinished) {
      const listener = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
      onTestFinished(() => listener.stop(true));
      http = listener;
    }
    const unknown = await send(turn("calendar-unknown", "calendar invite", "+12125550287"));
    expect(await unknown.json()).toMatchObject({ outcome: "handled", reason: "calendar_invite", replies: [] });
    const members = [];
    for (const [i, e164] of phones.entries()) {
      const name = i ? "Blair" : "Ari";
      const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, homeCity: city,
        consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error(`Fixture join refused for ${name}`);
      const id = joined.membership.memberId;
      for (const check of ["age", "liveness"]) {
        const verified = await service.fetch(new Request(`http://localhost/apps/friends/members/${id}/verify`, {
          method: "POST",
          headers: { authorization: `Bearer ${safetyToken}`, "content-type": "application/json" },
          body: JSON.stringify({ check, result: "pass", note: "adult booking fixture" }),
        }));
        expect(await verified.json()).toEqual({ ok: true });
      }
      members.push({ id, name, age: 30, area: city === "sf" ? "Mission District" : "Greenpoint", interests: ["hiking", "climbing"], skills: ["belaying"] });
    }
    const rt = service.runtimes.get(runtimeId)!;
    const world = new Mini(members, { app: "friends", city, plans: false, growth: false });
    world.clock.set(clock.now());
    const ids = members.map(member => member.id);
    world.verify(...ids);
    await world.onboard(...ids);
    const feedbackVenue = scenario === catalogVenueFeedback ? await rt.meetup.upsertVenue({
      ...seedVenuesForCity("nyc")[0]!, id: "fixture-venue-feedback-cafe", name: "Fixture Feedback Cafe", neighborhood: "Greenpoint",
      lat: 40.7304, lng: -73.9549, category: "coffee_shop", address: "100 Fixture Avenue", priceTier: 1,
      isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true, halalFriendly: true, ageMin: 0, allAges: true,
      personaPriors: { default: { alpha: 4, beta: 3 } }, lastVerifiedAt: clock.now(),
      hours: Array.from({ length: 7 }, (_, weekday) => ({ weekday, openMin: 0, closeMin: 1440 })),
    }) : undefined;
    if (feedbackVenue) {
      expect(ALL_SEED_VENUES.some(venue => venue.id === feedbackVenue.id)).toBe(false);
      expect(world.net.setMemberRedLines(ids[0]!, ["strict_sober", "halal"])).toEqual({ ok: true, redLines: ["halal", "strict_sober"] });
      await sql`update platform.venues set status='closed_temporary' where city='nyc' and id<>${feedbackVenue.id}`;
    }
    const id = world.propose(ids);
    expect(await world.runUntil(() => world.probed(ids[0]!), 2 * DAY)).toBe(true);
    await world.say(ids[0]!, "yes");
    expect(await world.runUntil(() => world.probed(ids[1]!), DAY)).toBe(true);
    clock.set(world.clock.now());
    const awaiting = world.net.exportState();
    const usesCuratedVenue = scenario === curatedVenueBooking || scenario === staleCuratedVenueBooking;
    if (usesCuratedVenue) awaiting.opps.find(opp => opp.id === id)!.fixedVenue = "brooklyn-museum";
    if (scenario === negativeSeedVenue) awaiting.opps.find(opp => opp.id === id)!.fixedVenue = "sf-dogpatch-boulders";
    const adapter = rt.adapter as BlooioAdapter;
    const question = awaiting.members.find(member => member.id === ids[1])?.awaiting;
    const probe = world.to(ids[1]!).findLast(message => message.meta.type === "probe" && message.meta.probe?.key === id);
    if (!probe || question?.kind !== "probe" || !question.probeReceiptId || question.oppId !== id) throw new Error("Missing second invitation");
    const deliveryId = question.probeReceiptId;
    await adapter.engaged(phones[1]!);
    await rt.unitOfWork(n => {
      n.importState({ ...n.exportState(), members: awaiting.members, opps: awaiting.opps });
      rt.unit.sends.push({ id: deliveryId, memberId: ids[1]!, to: phones[1]!, body: probe.body,
        kind: "proactive", type: "probe", oppId: id, proactive: true, system: false, ts: question.at });
    });
    expect(await adapter.queue.statusOf(deliveryId)).toBe("accepted");
    expect(delivered.filter(call => call.idempotencyKey === `tn:${deliveryId}`).map(call => call.to)).toEqual([phones[1]]);
    if (scenario === expiredBookingNotice || scenario === staleCuratedVenueBooking || scenario === cancelBeforeNotice || scenario === feedbackReception || scenario === attendanceRequiresBooking || scenario === silentBookingConfirmation) {
      await adapter.lineSafety("review", "hold the booking notice");
    }
    const confirm = turn("calendar-booking", "yes", phones[1]);
    const bookingReply = await (await send(confirm)).json();
    expect(bookingReply.replies.join(" ")).toContain("You're both in");
    expect(await (await send(confirm)).json()).toEqual(bookingReply);
    const bookedState = (await rt.pg.load())!;
    const booked = bookedState.opps.find(opp => opp.id === id && opp.stage === "scheduled")!;
    expect(booked.bookedTold).toEqual(expect.arrayContaining(ids));
    const bookingState = async () => (await rt.pg.load())!.opps.find(opp => opp.id === id)!;
    if (scenario === silentBookingConfirmation) {
      expect(booked.meetingAt!).toBeGreaterThan(clock.now() + 49 * HOUR);
      clock.advance(HOUR);
      expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      clock.advance(47 * HOUR);
      expect(await rt.tick()).toBe(true);
      expect((await bookingState()).confirmed ?? []).toEqual([]);
      clock.advance(30 * MINUTE);
      expect(await rt.tick()).toBe(true);
      expect((await rt.pg.load())!.members.find(m => m.id === ids[1])?.awaiting).toMatchObject({ kind: "booked", oppId: id });
      clock.advance(30 * MINUTE);
      expect(await rt.tick()).toBe(true);
      expect((await bookingState()).confirmed).toEqual([ids[1]]);
      clock.set(booked.meetingAt!);
      expect(await rt.tick()).toBe(true);
      expect((await bookingState()).confirmed).toEqual([ids[1]]);
      return;
    }
    if (scenario === explicitBookingConfirmation) {
      const early = turn("booking-too-soon", "Great, see you there.", phones[1]);
      expect((await send(early)).status).toBe(200);
      expect((await bookingState()).confirmed ?? []).toEqual([]);
      clock.advance(MINUTE);
      expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      expect((await send({ ...early, messageId: "booking-delayed-yes" })).status).toBe(200);
      expect((await bookingState()).confirmed ?? []).toEqual([]);
      expect((await send(turn("booking-current-yes", early.text, phones[1]))).status).toBe(200);
      expect(await bookingState()).toMatchObject({ confirmed: [ids[1]], explicit: [ids[1]] });
      return;
    }
    if (scenario === revisedBookingConfirmation) {
      expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      await adapter.lineSafety("review", "hold the venue update");
      const change = turn("booking-new-venue", "Too loud there, can we do somewhere quieter instead?", phones[1]);
      const reply = await (await send(change)).json();
      expect(reply.replyIds).toEqual([venueSwapUpdateKey(id, 1, ids[1]!)]);
      expect((await acceptCollected(change, reply.replyIds)).status).toBe(200);
      clock.set(booked.meetingAt!);
      await rt.unitOfWork(n => n.tick(clock.now()));
      expect(await bookingState()).toMatchObject({ scheduleRevision: 1, confirmed: [ids[1]] });
      return;
    }
    if (scenario === staleVenueSwap) {
      expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      await adapter.lineSafety("review", "hold the venue update");
      const change = turn("signed-venue-change", "Too loud there, can we do somewhere quieter instead?", phones[1]);
      const reply = await (await send(change)).json();
      expect(reply.replyIds).toEqual([venueSwapUpdateKey(id, 1, ids[1]!)]);
      expect(await (await send(change)).json()).toEqual(reply);
      const partner = venueSwapUpdateKey(id, 1, ids[0]!);
      const notice = async () => (await sql`select status,attempts,next_attempt_at from platform.outbound where id=${partner}`)[0];
      const held = await notice();
      expect(held).toMatchObject({ status: "retry_scheduled", attempts: 0 });
      await adapter.lineSafety(undefined);
      const swapped = (await rt.pg.load())!.opps.find(opp => opp.id === id)!;
      expect(swapped.venue).not.toBe(booked.venue);
      const saturday = Date.UTC(2026, 10, 21, 18);
      const proposed = booked.meetingAt === saturday ? saturday + HOUR : saturday;
      const move = turn("venue-change-move", `RESCHEDULE ${localBookingStart(booked.meetingAt!)} TO ${localBookingStart(proposed)}`);
      const offer = await (await send(move)).json();
      const yes = /RESCHEDULE YES [a-p]{16}/.exec(offer.replies.join(" "))?.[0];
      expect(yes).toBeDefined();
      expect((await acceptCollected(move, offer.replyIds)).status).toBe(200);
      const peerOffer = delivered.find(item => item.to === phones[1] && item.text.includes("Reply RESCHEDULE YES"));
      const peerYes = /RESCHEDULE YES [a-p]{16}/.exec(peerOffer?.text ?? "")?.[0];
      expect(peerYes).toBeDefined();
      expect((await send(turn("venue-change-peer-yes", peerYes!, phones[1]))).status).toBe(200);
      const confirmation = await (await send(turn("venue-change-yes", yes!))).json();
      expect(confirmation.replyIds).toEqual([rescheduleUpdateKey(id, 2, ids[0]!)]);
      expect.soft(confirmation.replies[0]).toContain(swapped.venue);
      expect.soft((await send(change)).status).toBe(409);
      clock.set(held!.next_attempt_at.getTime() + MINUTE);
      await rt.deliver();
      expect.soft(await notice()).toMatchObject({ status: "suppressed_ineligible", attempts: 0 });
      expect(delivered.some(item => item.idempotencyKey === `tn:${partner}`)).toBe(false);
      return;
    }
    if (feedbackVenue) {
      expect(booked.venueId).toBe(feedbackVenue.id);
      const futurePick = () => rt.readState(n => n.proposeTopOneVenueFor(ids, booked.meetingAt! + 7 * DAY, { venues: [feedbackVenue] }).current?.venue.id);
      expect(await futurePick()).toBe(feedbackVenue.id);
      expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      clock.set(booked.meetingAt! + 3 * HOUR);
      await rt.tick();
      await rt.deliver();
      expect(await sql`select receipt.status from platform.outbound receipt
        join network.messages message on message.app_id=receipt.app_id and message.id=receipt.id
        where message.opportunity_id=${id} and message.type='feedback_request' and message.member_id=${ids[0]!}`)
        .toEqual([{ status: "accepted" }]);
      const reply = turn("catalog-venue-negative-feedback", "We both came, but the venue was too loud.");
      expect((await send(reply)).status).toBe(200);
      expect((await send(reply)).status).toBe(200);
      const after = await rt.pg.load();
      expect(after?.opps.find(item => item.id === id)?.feedbackFrom).toEqual([ids[0]!]);
      expect(after?.venues?.venues.find(venue => venue.id === feedbackVenue.id)?.personaPriors.default).toEqual({ alpha: 4, beta: 5 });
      expect(after?.venues?.rejected.find(([memberId]) => memberId === ids[0])?.[1]).toContain(feedbackVenue.id);
      expect(await futurePick()).toBeUndefined();
      return;
    }
    if (testsRepeat || scenario === negativeSeedVenue) {
      expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      const at = booked.meetingAt!;
      clock.set(at + 3 * HOUR);
      await rt.tick();
      await rt.deliver();
      expect(await sql`select message.member_id from network.messages message
        join platform.outbound notice on notice.id=message.id and notice.app_id=message.app_id
        where message.app_id='friends' and message.opportunity_id=${id} and message.type='feedback_request' and notice.status='accepted'
        order by message.member_id`).toEqual([...ids].sort().map(member_id => ({ member_id })));
      if (scenario === negativeSeedVenue) {
        expect(booked.venueId).toBe("sf-dogpatch-boulders");
        const reply = turn("scope-negative-venue", "We both came, but the venue was too loud.");
        expect((await send(reply)).status).toBe(200);
        expect((await send(reply)).status).toBe(200);
        const saved = (await rt.pg.load())!;
        const seeded = ALL_SEED_VENUES.find(venue => venue.id === booked.venueId)!;
        const before = seeded.personaPriors.default;
        const updated = saved.venues?.venues.find(venue => venue.id === booked.venueId);
        expect(updated?.personaPriors.default).toEqual({ alpha: before.alpha, beta: before.beta + 2 });
        expect(saved.venues?.rejected.find(([memberId]) => memberId === ids[0])?.[1]).toContain(booked.venueId);
        return;
      }
      const repeats = async () => (await rt.pg.load())!.opps.filter(item => item.origin === "second_encounter" && item.repeatFrom === id);
      for (const [index, phone] of phones.entries()) {
        const reply = index === 0 || scenario === bilateralRepeat
          ? "We both came. It was great. I would definitely meet again."
          : "We both came. It was great.";
        const response = await send(turn(`scope-repeat-feedback-${index}`, reply, phone));
        expect(response.status).toBe(200);
      }
      const settled = (await rt.pg.load())!;
      expect(settled.feedback.filter(record => record.opportunityId === id).map(({ from, repeatConsent }) => ({ from, repeatConsent })))
        .toEqual([{ from: ids[0], repeatConsent: true }, { from: ids[1], repeatConsent: scenario === bilateralRepeat ? true : undefined }]);
      clock.set(at + 4 * DAY + MINUTE);
      for (let i = 0; i < 26 && !(await repeats()).length; i++) {
        await rt.tick();
        clock.advance(HOUR);
      }
      const queued = await repeats();
      if (scenario === unilateralRepeat) {
        expect(queued).toEqual([]);
        return;
      }
      expect(queued).toMatchObject([{ stage: "review" }]);
      const repeatId = queued[0]!.id;
      expect(await sql`select member_id from network.messages where app_id='friends' and opportunity_id=${repeatId} and direction='outbound'`).toEqual([]);
      await service.reviewJudgeTick();
      expect(await sql`select verdict, reviewer, rubric from network.review_judgments where app_id='friends' and opportunity_id=${repeatId}`)
        .toEqual([{ verdict: "approve", reviewer: SIM_REVIEW_JUDGE, rubric: "adult" }]);
      const accepted = new Set<string>();
      for (let i = 0; i < 132 && (await repeats())[0]?.stage !== "scheduled"; i++) {
        await rt.tick();
        const current = (await rt.pg.load())!;
        for (const [index, memberId] of ids.entries()) {
          const awaiting = current.members.find(member => member.id === memberId)?.awaiting;
          if (awaiting?.kind === "probe" && awaiting.oppId === repeatId) {
            const reply = await send(turn(`scope-repeat-accept-${index}-${i}`, "yes", phones[index]));
            expect(reply.status).toBe(200);
            accepted.add(memberId);
          }
        }
        clock.advance(HOUR);
      }
      expect(accepted).toEqual(new Set(ids));
      const final = await repeats();
      expect(final).toMatchObject([{ id: repeatId, stage: "scheduled", venueId: expect.any(String) }]);
      expect(final[0]?.venueId).not.toBe(booked.venueId);
      return;
    }
    if (testsAbsence) {
      // spec/qualityAndLeague.md, "Weighted strikes preserve first-no-show grace and decay after two clean attendances"
      // spec/meetingSettlement.md, "A feedback reply needs receipt of its exact prompt"
      const person = await service.accounts.personFor(phones[1]!);
      if (!person) throw new Error("Fixture has no verified person");
      const savedReliability = () => service.accounts.getMemberReliability(person.id);
      expect(await savedReliability()).toBeUndefined();
      expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      const member = async () => (await rt.pg.load())?.members.find(saved => saved.id === ids[1]);
      const tick = async (elapsed: number) => {
        clock.set(booked.meetingAt! + elapsed);
        await rt.tick();
      };
      if (scenario === provisionalAbsenceCountsOnce || scenario === heldBeforeAbsenceSave) {
        clock.set(booked.meetingAt!);
        expect((await send(turn("no-show-arrival", "I just arrived."))).status).toBe(200);
        expect((await rt.pg.load())?.meetups?.meetups.find(meetup => meetup.meetupId === id)?.arrivedIds).toEqual([ids[0]]);
        await tick(45 * MINUTE);
        expect((await member())?.provisionalNoShow).toBeFalsy();
        if (scenario === heldBeforeAbsenceSave) {
          await service.accounts.upsertMemberReliability({ personId: person.id,
            phoneHash: service.accounts.phoneHash(phones[1]!), strikes: 1 });
          const save = rt.pg.save.bind(rt.pg);
          const hold = vi.spyOn(rt.pg, "save").mockImplementationOnce(async (...args) => {
            await service.people.setPhoneHold(phones[1]!, "recycled_number", clock.now());
            await save(...args);
          });
          try {
            await tick(46 * MINUTE);
            expect(hold).toHaveBeenCalledOnce();
          } finally {
            hold.mockRestore();
          }
          expect(await member()).toMatchObject({ strikes: 2, provisionalNoShow: true });
          expect(await savedReliability()).toMatchObject({ strikes: 1, provisionalNoShow: false });
          expect(await service.accounts.clearHold(phones[1]!, "same_owner")).toBe(true);
          expect(await rt.unitOfWork(n => n.engineInput(clock.now()).reliability?.[ids[1]!]))
            .toMatchObject({ strikes: 2, provisionalNoShow: true });
          return;
        }
        await tick(46 * MINUTE);
        expect(await member()).toMatchObject({ noShows: 0, strikes: 2, provisionalNoShow: true });
        expect(await savedReliability()).toMatchObject({ personId: person.id, strikes: 2, provisionalNoShow: true });
        clock.set(booked.meetingAt! + 50 * MINUTE);
        expect((await send(turn("no-show-streak-reopen", "Hey, just saw this", phones[1]))).status).toBe(200);
        expect(await member()).toMatchObject({ noShows: 0, strikes: 2, provisionalNoShow: true });
      }
      await tick(3 * HOUR);
      expect(await sql`select receipt.status from platform.outbound receipt
        join network.messages message on message.app_id=receipt.app_id and message.id=receipt.id
        where message.opportunity_id=${id} and message.type='feedback_request' and message.member_id=${ids[1]!}`)
        .toEqual([{ status: "accepted" }]);
      expect((await send(turn("no-show-self-report", "I couldn't make it.", phones[1]))).status).toBe(200);
      expect((await rt.pg.load())?.opps.find(opportunity => opportunity.id === id)?.post?.[ids[1]!]).toMatchObject({ came: false });
      expect(await member()).toMatchObject({ noShows: 1, strikes: 2 });
      expect(await rt.unitOfWork(n => n.engineInput(clock.now()).reliability?.[ids[1]!])).toMatchObject({ noShows: 1, strikes: 2 });
      expect(await savedReliability()).toMatchObject({ personId: person.id, strikes: 2 });
      await tick(4 * DAY + MINUTE);
      expect(await member()).toMatchObject({ noShows: 1, strikes: 2 });
      expect(await savedReliability()).toMatchObject({ personId: person.id, strikes: 2 });
      expect(await sql`select status from network.participations
        where app_id='friends' and opportunity_id=${id} and member_id=${ids[1]!} and role='participant'`)
        .toEqual([{ status: "no_show" }]);
      const peon = await service.accounts.join(APPS.peon, { e164: phones[1]!, personId: person.id }, {
        firstName: "Blair", age: 30, consent: { sms: true, wording: APPS.peon.consent.text },
      });
      if (!peon.ok) throw new Error(`Fixture Peon join refused: ${peon.error}`);
      expect(peon.membership.memberId).not.toBe(ids[1]);
      const peonRuntime = service.runtimes.get("peon:nyc")!;
      expect(await peonRuntime.unitOfWork(n => n.engineInput(clock.now()).reliability?.[peon.membership.memberId]))
        .toMatchObject({ strikes: 2 });
      if (scenario === reportedAbsenceCountsOnce) {
        await peonRuntime.unitOfWork(n => {
          const saved = n.exportState();
          const legacy = saved.members.find(member => member.id === peon.membership.memberId);
          if (!legacy) throw new Error("Fixture has no saved Peon member");
          legacy.noShows = 2;
          legacy.strikes = 5;
          n.importState(saved);
        });
        expect(await peonRuntime.unitOfWork(n => n.engineInput(clock.now()).reliability?.[peon.membership.memberId]))
          .toMatchObject({ strikes: 5 });
      }
      return;
    }
    if (usesCuratedVenue) {
      expect(booked).toMatchObject({ venueId: "brooklyn-museum", venue: "Brooklyn Museum", venueArea: "Prospect Heights" });
      expect(bookingReply.replies.filter((reply: string) => reply.includes(museumLink))).toEqual([
        expect.stringMatching(/\nhttps:\/\/secure\.brooklynmuseum\.org\/$/),
      ]);
      const [notice] = await sql<{ id: string; status: string; attempts: number; body: string }[]>`
        select outbound.id,outbound.status,outbound.attempts,outbound.body from platform.outbound outbound
        join network.messages message on message.app_id=outbound.app_id and message.id=outbound.id
        where message.opportunity_id=${id} and message.member_id=${ids[0]} and message.type='proposal'`;
      expect(notice?.body.endsWith(`\n${museumLink}`)).toBe(true);
      expect(notice?.id.startsWith("venue-booking:")).toBe(true);
      if (scenario === curatedVenueBooking) {
        expect(notice).toMatchObject({ status: "accepted", attempts: 1 });
        expect(delivered.filter(call => call.text.endsWith(`\n${museumLink}`)).map(call => call.to)).toEqual([phones[0]]);
      } else {
        expect(notice).toMatchObject({ status: "retry_scheduled", attempts: 0 });
        // Change the committed venue while the provider holds the original confirmation.
        booked.venueArea = "Park Slope";
        await rt.scoped(tx => tx`update network.network_state set state=${bookedState}::jsonb where id=${rt.pg.id}`);
        await expect(send(confirm)).resolves.toMatchObject({ status: 409 });
        await sql`update platform.outbound set next_attempt_at=${new Date(clock.now())} where id=${notice!.id}`;
        await adapter.lineSafety(undefined);
        await rt.unitOfWork(() => {});
        expect(await adapter.queue.statusOf(notice!.id)).toBe("suppressed_ineligible");
        expect(delivered.filter(call => call.text.includes(museumLink))).toEqual([]);
      }
      return;
    }
    const testsValueEvidence = scenario === independentMeetingValue || scenario === sentimentIsNotMeetingProof;
    if (scenario === feedbackReception || scenario === feedbackWaitingForNotice || scenario === attendanceRequiresBooking || testsValueEvidence) {
      // spec/meetingSettlement.md, "Send feedback requests during the open attendance period"
      // spec/meetingSettlement.md, "A feedback reply needs receipt of its exact prompt"
      const waiting = scenario === feedbackWaitingForNotice || testsValueEvidence;
      if (!waiting) expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      const [firstBooking] = await sql`select receipt.id,receipt.status,receipt.attempts from platform.outbound receipt
        join network.messages notice on notice.app_id=receipt.app_id and notice.id=receipt.id and notice.member_id=receipt.member_id
        where notice.opportunity_id=${id} and notice.type='proposal' and notice.member_id=${ids[0]!}`;
      expect(firstBooking).toMatchObject(waiting ? { status: "accepted", attempts: 1 } : { status: "retry_scheduled", attempts: 0 });
      clock.set(booked.meetingAt! + 3 * HOUR);
      await adapter.lineSafety(undefined);
      await rt.unitOfWork(n => n.tick(clock.now()));
      expect(await sql`select state from network.opportunities where id=${id}`).toEqual([{ state: "COMPLETED" }]);
      expect(await sql`select member_id,status from network.participations
        where app_id='friends' and opportunity_id=${id} and role='participant' order by member_id`)
        .toEqual([...ids].sort().map(member_id => ({ member_id, status: "accepted" })));
      await rt.deliver();
      const feedbackState = async () => await sql<{id: string; member_id: string; status: string; attempts: number}[]>`select
        message.id,message.member_id,receipt.status,receipt.attempts
        from network.messages message join platform.outbound receipt on receipt.app_id=message.app_id and receipt.id=message.id
        where message.opportunity_id=${id} and message.type='feedback_request'`;
      const feedback = await feedbackState();
      expect(feedback).toEqual(expect.arrayContaining([
        { id: expect.any(String), member_id: ids[0], ...(waiting ? { status: "accepted", attempts: 1 } : { status: "suppressed_ineligible", attempts: 0 }) },
        { id: expect.any(String), member_id: ids[1], ...(waiting ? { status: "retry_scheduled", attempts: 0 } : { status: "accepted", attempts: 1 }) },
      ]));
      const feedbackKeys = new Set(feedback.map(message => `tn:${message.id}`));
      const feedbackSends = () => delivered.filter(call => feedbackKeys.has(call.idempotencyKey));
      expect(feedbackSends()).toEqual([expect.objectContaining({ to: phones[waiting ? 0 : 1],
        text: expect.stringContaining(waiting ? "Blair" : "Ari") })]);
      const attendance = () => sql`select member_id,event->'counterparts' as counterparts from network.capital_events
        where app_id='friends' and type='plan_attended' and event->>'planId'=${id}`;
      if (scenario === attendanceRequiresBooking) {
        // spec/meetingSettlement.md, "Classify each attendee from the available reports"
        expect((await send(turn("feedback-peer-present", "We both came. It was great.", phones[1]))).status).toBe(200);
        clock.set(booked.meetingAt! + 4 * DAY + MINUTE);
        await rt.unitOfWork(n => n.tick(clock.now()));
        expect(await attendance()).toEqual([{ member_id: ids[1], counterparts: [] }]);
        await rt.unitOfWork(n => n.tick(clock.now()));
        expect(await attendance()).toEqual([{ member_id: ids[1], counterparts: [] }]);
        return;
      }
      const feedbackText = feedbackCase?.text ?? feedbackWording?.text ?? "It was great. I would definitely meet again.";
      const feedbackData = async () => (await rt.pg.load())!.feedback.filter(record => record.opportunityId === id);
      if (waiting) {
        const beforePrompt = turn("feedback-before-prompt", feedbackText, phones[1]);
        expect((await send(beforePrompt)).status).toBe(200);
        expect(await feedbackData()).toEqual([]);
        expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
        clock.advance(5 * MINUTE);
        await rt.deliver();
        await rt.deliver();
        expect((await feedbackState()).map(row => [row.status, row.attempts])).toEqual([["accepted", 1], ["accepted", 1]]);
        expect(feedbackSends().map(message => message.to)).toEqual(phones);
        expect((await send({ ...beforePrompt, messageId: "feedback-delayed" })).status).toBe(200);
        expect((await send({ ...turn("feedback-future", feedbackText, phones[1]), receivedAt: clock.now() + MINUTE })).status).toBe(200);
        expect(await feedbackData()).toEqual([]);
        const answer = turn("feedback-on-time", feedbackText, phones[1]);
        expect((await send(answer)).status).toBe(200);
        expect((await send(answer)).status).toBe(200);
        const recorded = await feedbackData();
        if (feedbackCase) {
          expect(recorded).toMatchObject([{
            from: ids[1], about: ids[0], sentiment: feedbackCase.sentiment, wouldMeetAgain: feedbackCase.repeatConsent,
          }]);
          expect(recorded[0]?.repeatConsent ?? false).toBe(feedbackCase.repeatConsent);
          expect((await rt.pg.load())!.avoid.includes([...ids].sort().join("|"))).toBe(feedbackCase.sentiment === "negative");
          return;
        }
        if (feedbackWording?.sentiment === null) {
          expect(recorded).toEqual([]);
          return;
        }
        expect(recorded).toMatchObject([{ from: ids[1], about: ids[0], sentiment: feedbackWording?.sentiment ?? "positive" }]);
        expect(recorded[0]?.repeatConsent).toBe((feedbackWording?.consent ?? true) ? true : undefined);
        if (feedbackWording) return;

        const verifiedValue = () => sql`select member_id,event->'with' as providers,event->'confirmedBy' as confirmation
          from network.capital_events where app_id='friends' and type='value_received'`;
        if (testsValueEvidence) {
          const text = scenario === independentMeetingValue ? "We both came." : "It was great.";
          expect((await send(turn("independent-feedback-answer", text, phones[0]))).status).toBe(200);
          expect(await feedbackData()).toMatchObject([{ from: ids[1] }, { from: ids[0] }]);
          expect(await verifiedValue()).toEqual([]);
        }

        const afterDeadline = booked.meetingAt! + 4 * DAY + MINUTE;
        // An exact answer after settlement can affect private feedback but cannot rewrite attendance.
        clock.set(afterDeadline);
        await rt.unitOfWork(n => n.tick(clock.now()));
        expect(await attendance()).toEqual(expect.arrayContaining([
          { member_id: ids[0], counterparts: [ids[1]] }, { member_id: ids[1], counterparts: [ids[0]] },
        ]));
        const expectedValue = scenario === independentMeetingValue ? [{ member_id: ids[1], providers: [ids[0]], confirmation: [ids[0]] }] : [];
        expect(await verifiedValue()).toEqual(expectedValue);
        if (testsValueEvidence) {
          await rt.unitOfWork(n => n.tick(clock.now()));
          expect(await verifiedValue()).toEqual(expectedValue);
          return;
        }
        const settled = async () => {
          const saved = (await rt.pg.load())!;
          const opportunity = saved.opps.find(opp => opp.id === id)!;
          const member = saved.members.find(m => m.id === ids[0])!;
          return { finalized: opportunity.finalized, post: opportunity.post, noShows: member.noShows,
            completedSinceNoShow: member.completedSinceNoShow, interactions: saved.interactions.filter(record => record.id.startsWith(`${id}:fb:`)) };
        };
        const closed = await settled();
        expect(closed).toMatchObject({ finalized: true });
        expect((await send(turn("feedback-after-settlement", feedbackText, phones[0]))).status).toBe(200);
        expect(await feedbackData()).toMatchObject([{ from: ids[1] }, { from: ids[0], about: ids[1], sentiment: "positive" }]);
        expect(await settled()).toEqual(closed);
      } else {
        expect(delivered.some(call => call.idempotencyKey === `tn:${firstBooking.id}`)).toBe(false);
        expect((await send(turn("feedback-peer-absent", "I went, but the other person never showed up.", phones[1]))).status).toBe(200);
        expect(await feedbackData()).toMatchObject([{ from: ids[1], about: ids[0], sentiment: "negative" }]);
        clock.set(booked.meetingAt! + 4 * DAY + MINUTE);
        await rt.unitOfWork(n => n.tick(clock.now()));
        const missed = (await rt.pg.load())!.members.find(member => member.id === ids[0]);
        expect(missed?.noShows).toBe(0);
        expect((await send(turn("feedback-independent-report", "Report Ari, he kept harassing me.", phones[1]))).status).toBe(200);
        expect((await rt.pg.load())!.reports).toMatchObject([{ reporterId: ids[1], subjectId: ids[0], kind: "harassment", source: "message" }]);
        expect(await feedbackData()).toHaveLength(1);
      }
      return;
    }
    if (scenario === cancelAfterExpiredProviderNotice) {
      const [notice] = await sql`select queued.id,queued.status,queued.attempts,message.inbound_id from platform.outbound queued
        join network.messages message on message.app_id=queued.app_id and message.id=queued.id and message.member_id=queued.member_id
        where message.opportunity_id=${id} and message.type='proposal' and message.member_id=${ids[0]!}`;
      expect(notice).toMatchObject({ status: "accepted", attempts: 1, inbound_id: null });
      await sql`update platform.outbound set status='failed_unknown',sent_at=null,provider_message_id=null,
        note='provider acceptance never resolved',ended_at=${new Date(clock.now())} where id=${notice!.id}`;
      expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      const drop = turn("calendar-cancel", "I can't make it.", phones[1]);
      expect(await (await send(drop)).json()).toMatchObject({ replies: [expect.stringContaining("thanks for the heads up")] });
      expect(await sql`select state from network.opportunities where id=${id}`).toEqual([{ state: "CANCELLED" }]);
      const cancellation = `${bookedCancellationPrefix}${id}:${ids[0]!}`;
      clock.advance(HOUR);
      expect(clock.now()).toBeLessThan(booked.meetingAt!);
      await rt.deliver();
      await rt.deliver();
      expect({ ...(await sql`select status,attempts from platform.outbound where id=${cancellation}`)[0],
        providerCalls: delivered.filter(call => call.idempotencyKey === `tn:${cancellation}`).length })
        .toEqual({ status: "suppressed_ineligible", attempts: 0, providerCalls: 0 });
      return;
    }
    if (scenario === cancelAfterNotice || scenario === cancelBeforeNotice || scenario === cancelWaitingForNotice) {
      // spec/meetingSettlement.md, "Claim a cancellation only for a member who received booking details"
      const waitsForReceipt = scenario === cancelWaitingForNotice;
      const counterpart = waitsForReceipt ? 1 : 0;
      const counterpartReceived = scenario !== cancelBeforeNotice;
      const [notice] = await sql`select queued.id,queued.status,queued.attempts,queued.sent_at from platform.outbound queued
        join network.messages message on message.app_id=queued.app_id and message.id=queued.id and message.member_id=queued.member_id
        where message.opportunity_id=${id} and message.type='proposal' and message.member_id=${ids[counterpart]!}`;
      expect(notice).toMatchObject(waitsForReceipt ? { status: "collected", attempts: 0, sent_at: null } : counterpartReceived
        ? { status: "accepted", attempts: 1, sent_at: expect.any(Date) }
        : { status: "retry_scheduled", attempts: 0, sent_at: null });
      if (!waitsForReceipt) expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      const drop = turn("calendar-cancel", "I can't make it.", phones[1 - counterpart]);
      expect(await (await send(drop)).json()).toMatchObject({ replies: [expect.stringContaining("thanks for the heads up")] });
      expect(await sql`select state from network.opportunities where id=${id}`).toEqual([{ state: "CANCELLED" }]);
      const cancellation = `${bookedCancellationPrefix}${id}:${ids[counterpart]!}`;
      if (waitsForReceipt) {
        expect(await sql`select status,attempts from platform.outbound where id=${cancellation}`)
          .toEqual([{ status: "retry_scheduled", attempts: 0 }]);
        expect(delivered.some(call => call.idempotencyKey === `tn:${cancellation}`)).toBe(false);
        expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
      }
      await adapter.lineSafety(undefined);
      clock.advance(HOUR);
      expect(clock.now()).toBeLessThan(booked.meetingAt!);
      await rt.deliver();
      await rt.deliver();
      const [queued] = await sql`select status,attempts from platform.outbound where id=${cancellation}`;
      const cancellations = delivered.filter(call => call.idempotencyKey === `tn:${cancellation}`);
      expect({ ...queued, providerCalls: cancellations.length }).toEqual(counterpartReceived
        ? { status: "accepted", attempts: 1, providerCalls: 1 }
        : { status: "suppressed_ineligible", attempts: 0, providerCalls: 0 });
      if (counterpartReceived) {
        expect(cancellations[0]).toMatchObject({ to: phones[counterpart] });
        expect(cancellations[0]?.text).not.toMatch(/Ari|Blair|declined|blocked/i);
      } else {
        expect(await adapter.queue.statusOf(notice.id)).toBe("expired");
        expect(delivered.some(call => call.idempotencyKey === `tn:${notice.id}`)).toBe(false);
      }
      return;
    }
    if (scenario === expiredBookingNotice) {
      // spec/meetingReschedule.md, "The original booking notice belongs to the original confirmed seat"
      const [held] = await sql`select queued.id,queued.status,queued.attempts from platform.outbound queued
        join network.messages notice on notice.app_id=queued.app_id and notice.id=queued.id and notice.member_id=queued.member_id
        where notice.opportunity_id=${id} and notice.type='proposal' and notice.member_id=${ids[0]!}`;
      expect(held).toMatchObject({ status: "retry_scheduled", attempts: 0 });
      expect(booked.meetingAt! - clock.now()).toBeLessThan(3 * DAY);
      clock.set(booked.meetingAt!);
      await adapter.lineSafety(undefined);
      await rt.deliver();
      const [state] = await sql`select status,attempts from platform.outbound where id=${held.id}`;
      const replay = await send(confirm);
      expect({ status: state.status, attempts: state.attempts, replay: replay.status,
        providerCalls: delivered.filter(call => call.idempotencyKey === `tn:${held.id}`).length })
        .toEqual({ status: "suppressed_ineligible", attempts: 0, replay: 409, providerCalls: 0 });
      expect(await replay.json()).toMatchObject({ error: "turn_booking_changed" });
      return;
    }
    // spec/meetingSettlement.md, "Claim a reminder only after the member received the current booking notice"
    const reminderAt = Math.max(clock.now(), booked.meetingAt! - DAY);
    expect(booked.meetingAt! - reminderAt).toBeGreaterThan(12 * HOUR);
    clock.set(reminderAt);
    const reminder = (memberId: string, revision = 0) => bookedReminderKey("day-before-reminder", id, memberId, revision);
    const reminderState = async (memberId: string, revision = 0) => (await sql`select status,attempts from platform.outbound where id=${reminder(memberId, revision)}`)[0];
    const reminderSends = (memberId: string, revision = 0) => delivered.filter(request => request.idempotencyKey === `tn:${reminder(memberId, revision)}`);
    await rt.unitOfWork(n => n.tick(clock.now()));
    expect(await reminderState(ids[0]!)).toMatchObject({ status: "accepted", attempts: 1 });
    expect(await reminderState(ids[1]!)).toMatchObject({ status: "retry_scheduled", attempts: 0 });
    expect(reminderSends(ids[1]!)).toEqual([]);
    expect((await acceptCollected(confirm, bookingReply.replyIds)).status).toBe(200);
    clock.advance(5 * MINUTE);
    await rt.deliver();
    await rt.deliver();
    expect(await reminderState(ids[1]!)).toMatchObject({ status: "accepted", attempts: 1 });
    expect(reminderSends(ids[1]!)).toHaveLength(1);
    const save = (opportunity: typeof booked) => rt.unitOfWork(n => {
      n.importState({ ...n.exportState(), opps: [opportunity] });
    });

    const venueWing = "Terrasse extérieure à côté de la bibliothèque";
    const escapedLocation = String.raw`Café \\ Norte\,\n${venueWing}\; Patio\, Greenpoint`;
    if (scenario === calendarJourney) {
      await save({ ...booked, venue: `Café \\ Norte,\n${venueWing}; Patio`, venueArea: "Greenpoint" });
    }
    const assertLocation = (calendar: string) => {
      expect(calendar).toMatch(/(?:^|\r\n)LOCATION:[^\r]+\r\n /);
      const location = calendar.replace(/\r\n /g, "").split("\r\n").find(line => line.startsWith("LOCATION:"));
      expect(location).toBe(`LOCATION:${escapedLocation}`);
    };

    const proxySecret = "a-synthetic-calendar-edge-fixture-secret";
    const config = loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: url, PLATFORM_PROXY_SECRET: proxySecret });
    const backend = createBackend({ svc: service, config: { ...config, deployed: true }, now: () => clock.now(),
      log: { info() {}, warn() {}, error() {} }, ping: async () => true });
    const api = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: (req, server) => backend.publicFetch(req, server) });
    listeners.push(api);
    const apiOrigin = `http://127.0.0.1:${api.port}`;
    siteFiles = mkdtempSync(join(tmpdir(), "calendar-approval-edge-"));
    const options = { port: 0, apiOrigin, outdir: siteFiles, proxySecret, now: () => clock.now() };
    const friendsSite = await serveSite(site("friends"), options);
    listeners.push(friendsSite);
    const peonSite = await serveSite(site("peon"), options);
    listeners.push(peonSite);
    const download = (href: string | URL, method = "GET") => {
      const { pathname, search, hostname } = new URL(href);
      const target = hostname === APPS.peon.domain ? peonSite : friendsSite;
      return fetch(`http://127.0.0.1:${target.port}${pathname}${search}`, { method, redirect: "manual" });
    };

    const reveal = bookingReply.replies.join("\n").match(/https:\/\/friends\.help\/cal\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.ics/)?.[0];
    if (!reveal) throw new Error("The signed booking reveal did not include a calendar link");
    const linkedFile = await download(reveal);
    expect(linkedFile.status).toBe(200);
    expect(linkedFile.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(linkedFile.headers.get("cache-control")).toBe("private, no-store");
    const linkedBody = await linkedFile.text();
    expect(linkedBody.split("\r\n").every(line => Buffer.byteLength(line) <= 75)).toBe(true);
    const linkedContents = linkedBody.replace(/\r\n /g, "");
    expect(linkedContents).toContain("BEGIN:VCALENDAR");
    expect(linkedContents).toContain("BEGIN:VEVENT");
    expect(linkedContents).toContain(`DTSTART:${iCalTime(booked.meetingAt!)}`);
    if (scenario === calendarJourney) assertLocation(linkedBody);
    else expect(linkedContents).toContain(`LOCATION:${booked.venue}`);
    expect(linkedContents).not.toMatch(/Blair|Ari|ATTENDEE|\+1212/);
    expect((await download(reveal, "POST")).status).toBe(405);
    expect((await download(`https://${app.domain}/cal/..ics`)).status).toBe(404);
    expect((await fetch(`${apiOrigin}${new URL(reveal).pathname}`)).status).toBe(421);
    if (scenario === calendarRevealExpiry) {
      clock.set(booked.meetingAt! + 4 * HOUR - 1);
      expect((await download(reveal)).status).toBe(200);
      clock.advance(1);
      expect((await download(reveal)).status).toBe(404);
      return;
    }

    const requested = turn("calendar-issue");
    const original = await send(requested);
    expect(original.status).toBe(200);
    const result = await original.json();
    expect(result).toMatchObject({ outcome: "handled", reason: "calendar_invite", replies: [expect.stringContaining("https://friends.help/api/calendar/invite?code=")] });
    const link = result.replies[0].split("\n")[1];
    const replay = await send(requested);
    expect(await replay.json()).toEqual(result);
    expect(await sql`select token_hash from platform.calendar_invites`).toHaveLength(1);
    expect(await sql`select body from network.messages where type='calendar_invite' and direction='outbound'`).toEqual([{ body: "Private calendar invite reply." }]);

    const file = await download(link);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(file.headers.get("cache-control")).toBe("private, no-store");
    const body = await file.text();
    expect(body.split("\r\n").every(line => Buffer.byteLength(line) <= 75)).toBe(true);
    const contents = body.replace(/\r\n /g, "");
    expect(contents).toContain(`DTSTART:${iCalTime(booked.meetingAt!)}`);
    assertLocation(body);
    expect(contents).not.toMatch(/Blair|Ari|ATTENDEE|\+1212/);
    await save({ ...booked, venue: "Cafe mem_secret12345", venueArea: "Greenpoint" });
    expect((await download(link)).status).toBe(404);
    await save({ ...booked, venue: `Café \\ Norte,\n${venueWing}; Patio`, venueArea: "Greenpoint" });
    expect((await download(link.replace("friends.help", "peon.biz"))).status).toBe(404);
    expect((await download(link + "x")).status).toBe(404);

    // A changed start invalidates the old file and its signed reply. A newly requested file uses the new start.
    await save({ ...booked, meetingAt: booked.meetingAt! + HOUR, scheduleRevision: 1 });
    expect((await download(link)).status).toBe(404);
    expect((await download(reveal)).status).toBe(404);
    expect((await send(requested)).status).toBe(409);
    expect((await send(confirm)).status).toBe(409);
    const timed = await (await send(turn("calendar-expires"))).json();
    const timedLink = timed.replies[0].split("\n")[1];
    clock.advance(15 * MINUTE);
    expect((await download(timedLink)).status).toBe(404);

    // spec/meetingReschedule.md, "Only independent answers to the current offer can change the booking"
    const originalAt = Date.UTC(2026, 10, 21, 17);
    const proposedAt = Date.UTC(2026, 10, 22, 18);
    const venue = PLAN_VENUES.find(candidate => candidate.id === "mccarren-park")!;
    await rt.unitOfWork(n => n.importState({ ...n.exportState(), members: bookedState.members,
      opps: [{ ...booked, meetingAt: originalAt, venue: venue.name, venueArea: venue.area }] }));
    const propose = turn("calendar-reschedule", `RESCHEDULE ${localBookingStart(originalAt)} TO ${localBookingStart(proposedAt)}`);
    const offered = await (await send(propose)).json();
    const code = /RESCHEDULE NO [a-p]{16}/.exec(offered.replies.join(" "))?.[0];
    expect(code).toBeDefined();
    expect(await (await send(propose)).json()).toEqual(offered);
    const pendingDraft = async () => (await rt.pg.load())!.opps.find(opp => opp.id === id)?.reschedule;
    const earlyTime = clock.now();
    expect((await send(turn("calendar-reschedule-without-receipt", code!))).status).toBe(200);
    expect(await pendingDraft()).toMatchObject({ accepted: [] });
    clock.advance(MINUTE);
    expect((await acceptCollected(propose, offered.replyIds)).status).toBe(200);
    const delayed = { ...turn("calendar-reschedule-before-receipt", code!), receivedAt: earlyTime };
    expect((await send(delayed)).status).toBe(200);
    expect(await pendingDraft()).toMatchObject({ accepted: [] });
    const future = { ...turn("calendar-reschedule-future-time", code!), receivedAt: clock.now() + MINUTE };
    expect((await send(future)).status).toBe(200);
    expect(await pendingDraft()).toMatchObject({ accepted: [] });
    const peerOffer = delivered.find(message => message.to === phones[1] && message.text.includes("Reply RESCHEDULE YES"));
    const peerYes = /RESCHEDULE YES [a-p]{16}/.exec(peerOffer?.text ?? "")?.[0];
    expect(peerYes).toBeDefined();
    expect((await send(turn("calendar-reschedule-peer-yes", peerYes!, phones[1]))).status).toBe(200);
    expect(await pendingDraft()).toMatchObject({ accepted: [ids[1]] });
    expect((await send(turn("calendar-reschedule-decline", code!))).status).toBe(200);
    expect((await send(propose)).status).toBe(409);

    const freshMove = turn("calendar-reschedule-new", propose.text);
    const freshOffer = await (await send(freshMove)).json();
    const proposerYes = /RESCHEDULE YES [a-p]{16}/.exec(freshOffer.replies.join(" "))![0];
    expect((await acceptCollected(freshMove, freshOffer.replyIds)).status).toBe(200);
    const freshPeerOffer = delivered.findLast(message => message.to === phones[1] && message.text.includes("Reply RESCHEDULE YES"));
    const freshPeerYes = /RESCHEDULE YES [a-p]{16}/.exec(freshPeerOffer?.text ?? "")![0];
    expect(freshPeerYes).not.toBe(peerYes);
    expect((await send(turn("calendar-reschedule-new-proposer", proposerYes))).status).toBe(200);
    const finalVote = turn("calendar-reschedule-new-peer", freshPeerYes, phones[1]);
    const movedReply = await (await send(finalVote)).json();
    const moved = (await rt.pg.load())!.opps.find(opp => opp.id === id)!;
    expect(moved).toMatchObject({ stage: "scheduled", meetingAt: proposedAt, scheduleRevision: 1 });
    expect(movedReply.replyIds).toEqual([rescheduleUpdateKey(id, 1, ids[1]!)]);
    const [originalReceipt] = await sql`select status,sent_at from platform.outbound where id=${bookingReply.replyIds[0]}`;
    const [revisedReceipt] = await sql`select status,sent_at from platform.outbound where id=${movedReply.replyIds[0]}`;
    expect(originalReceipt).toMatchObject({ status: "sent", sent_at: expect.any(Date) });
    expect(revisedReceipt).toEqual({ status: "collected", sent_at: null });

    // The accepted original notices cannot authorize a reminder for the new schedule.
    clock.set(proposedAt - DAY);
    await rt.unitOfWork(n => n.tick(clock.now()));
    expect(await reminderState(ids[0]!, 1)).toMatchObject({ status: "accepted", attempts: 1 });
    expect(await reminderState(ids[1]!, 1)).toMatchObject({ status: "retry_scheduled", attempts: 0 });
    expect(reminderSends(ids[1]!, 1)).toEqual([]);
    expect((await acceptCollected(finalVote, movedReply.replyIds)).status).toBe(200);
    clock.advance(5 * MINUTE);
    await rt.deliver();
    await rt.deliver();
    expect(await reminderState(ids[1]!, 1)).toMatchObject({ status: "accepted", attempts: 1 });
    expect(reminderSends(ids[1]!, 1)).toHaveLength(1);

    // A late request expires at the meeting start, even with time left on the normal lifetime.
    clock.set(proposedAt - 2 * MINUTE);
    const stopped = turn("calendar-stop-target");
    const latest = await (await send(stopped)).json();
    const latestLink = latest.replies[0].split("\n")[1];
    expect((await download(latestLink)).status).toBe(200);
    const [nearStartGrant] = await sql`select expires_at from platform.calendar_invites where app_id=${app.id} and issued_at=${new Date(clock.now())}`;
    expect(nearStartGrant).toEqual({ expires_at: new Date(proposedAt) });
    const latestReveal = service.calendarLinkFor(app.id, moved, ids[0]!);
    if (!latestReveal) throw new Error("The rescheduled booking did not produce a calendar link");
    expect((await download(latestReveal)).status).toBe(200);
    await send(turn("calendar-stop", "STOP"));
    expect((await download(latestLink)).status).toBe(404);
    expect((await download(latestReveal)).status).toBe(404);
    expect((await send(stopped)).status).toBe(409);
    expect((await send(confirm)).status).toBe(409);
  } finally {
    await Promise.allSettled(listeners.map(listener => listener.stop(true)));
    if (siteFiles) rmSync(siteFiles, { recursive: true, force: true });
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}

test.skipIf(!pgAvailable)("calendar invites honor San Francisco time and withhold requested and reveal links on teen bookings", async () => {
  const url = await migratedDb("calendar_invite_city_teen");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 18)); // 10:00 AM SF (PST = UTC-8)
  const secret = "a-synthetic-calendar-sf-teen-secret";
  const sfService = new NetworkService({
    url,
    clock,
    log: () => {},
    photoStorage: null,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    networks: [{ id: "friends:sf", matchingEnabled: false }, { id: "slop:sf", matchingEnabled: false }],
  });
  const sendTurn = async (appId: "friends" | "slop", from: string, messageId: string, text: string) => {
    const body = JSON.stringify({ app: appId, from, messageId, text, channel: "blooio", transport: "imessage", receivedAt: clock.now(), to: null });
    const auth = await svcSign(secret, { method: "POST", path: TURN_PATH, id: messageId, body, nowS: Math.floor(clock.now() / 1000) });
    return sfService.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body }));
  };
  try {
    await sfService.start();
    const sfRt = sfService.runtimes.get("friends:sf")!;
    const teenPhone = "+14155550116";
    const peerPhone = "+14155550117";
    const adultPhone = "+14155550128";
    const adultPeerPhone = "+14155550129";

    const joinMember = async (appId: "friends" | "slop", phone: string, name: string, age: number) => {
      const appInfo = APPS[appId];
      const joined = await sfService.accounts.join(appInfo, { e164: phone, personId: null }, {
        firstName: name,
        age,
        homeCity: "sf",
        consent: { sms: true, wording: appInfo.consent.text },
      });
      if (!joined.ok) throw new Error(`join refused for ${name}: ${joined.error}`);
      return joined.membership.memberId;
    };

    const teenId = await joinMember("friends", teenPhone, "Riley", 16);
    const peerId = await joinMember("friends", peerPhone, "Jordan", 17);
    const adultId = await joinMember("friends", adultPhone, "Casey", 28);
    const adultPeerId = await joinMember("friends", adultPeerPhone, "Jules", 29);
    const slopTeenId = await joinMember("slop", teenPhone, "Riley", 16);

    const slot1 = Date.UTC(2026, 10, 18, 22, 0); // 2026-11-18 14:00 SF (17:00 NYC)
    const slot2 = Date.UTC(2026, 10, 19, 23, 0); // 2026-11-19 15:00 SF (18:00 NYC)

    const makeOpp = (id: string, participants: string[], meetingAt: number, teenRuleAt?: number) => ({
      id,
      kind: "intro" as const,
      category: "social" as const,
      city: "sf" as const,
      objective: "Teen SF meetup",
      generator: "test",
      score: 80,
      components: {
        fit: 0.8, mutualBenefit: 0.8, warmPath: 0, novelty: 0.5, timingFit: 0.8,
        activationCost: 0.1, interruptionCost: 0.1, load: 0, repetition: 0, socialRisk: 0, confidence: 0.8,
      },
      explanations: Object.fromEntries(participants.map(p => [p, "Shared interest"])),
      exploration: false,
      participants,
      alternates: [] as string[],
      status: participants.map(p => [p, "yes"] as [string, "yes"]),
      contacted: [...participants],
      bookedTold: [...participants],
      stage: "scheduled" as const,
      venue: "Gamescape SF",
      venueArea: "Lower Haight",
      meetingAt,
      createdAt: clock.now(),
      deadline: clock.now() + DAY,
      reminded: [],
      feedbackFrom: [],
      primed: [],
      tags: [],
      origin: "engine" as const,
      ...(teenRuleAt !== undefined ? { teenRuleAt } : {}),
    });

    await sfRt.unitOfWork(net => {
      const st = net.exportState();
      net.importState({
        ...st,
        opps: [
          ...st.opps,
          makeOpp("opp-sf-teen-1", [teenId, peerId], slot1, clock.now()) as unknown as (typeof st.opps)[number],
          makeOpp("opp-sf-adult-1", [adultId, adultPeerId], slot1) as unknown as (typeof st.opps)[number],
          makeOpp("opp-sf-adult-2", [adultId, adultPeerId], slot2) as unknown as (typeof st.opps)[number],
        ],
      });
    });

    const teenRequest = await sendTurn("friends", teenPhone, "cal-sf-teen", "calendar invite on 2026-11-18 at 14:00");
    expect(teenRequest.status).toBe(200);
    expect((await teenRequest.json() as { replies: string[] }).replies.join(" ")).not.toContain("/api/calendar/invite?code=");
    expect(await sql`select member_id from platform.calendar_invites where member_id=${teenId}`).toEqual([]);
    const teenBooking = (await sfRt.pg.load())!.opps.find(o => o.id === "opp-sf-teen-1")!;
    expect(sfService.calendarLinkFor("friends", teenBooking, teenId)).toBeUndefined();
    expect(await sfRt.readState(net => net.calendarEventFor(teenBooking.id, teenId))).toBeUndefined();

    const ambigRes = await sendTurn("friends", adultPhone, "cal-sf-ambig", "calendar invite");
    expect(ambigRes.status).toBe(200);
    const ambigJson = await ambigRes.json() as { replies: string[] };
    expect(ambigJson.replies[0]).toContain("San Francisco date and 24-hour time");
    expect(ambigJson.replies[0]).not.toContain("New York");

    const nycWrong = await (await sendTurn("friends", adultPhone, "cal-sf-wrong-tz", "calendar invite on 2026-11-18 at 17:00")).json() as { replies: string[] };
    expect(nycWrong.replies[0]).toContain("couldn't find a confirmed upcoming meeting");

    const sfExact = await (await sendTurn("friends", adultPhone, "cal-sf-exact-tz", "calendar invite on 2026-11-18 at 14:00")).json() as { replies: string[] };
    expect(sfExact.replies[0]).toContain("https://friends.help/api/calendar/invite?code=");
    const code = sfExact.replies[0]!.match(/code=([A-Za-z0-9_-]{43})/)?.[1];
    expect(code).toBeDefined();

    const icsRes = await sfRt.scoped(tx => import("../service/calendar-invite.ts").then(m =>
      m.requestedCalendarFile(tx, sfService.accountsFor(tx), APPS.friends, code!, () => clock.now())
    ));
    expect(icsRes.status).toBe(200);
    expect(await icsRes.text()).toContain("Gamescape SF");

    expect(slopTeenId).toBeTruthy();
    const slopRes = await sendTurn("slop", teenPhone, "cal-sf-slop-teen", "calendar invite");
    const slopJson = await slopRes.json() as { reason?: string; replies: string[] };
    expect(slopJson.replies.join(" ")).not.toContain("/api/calendar/invite?code=");
  } finally {
    await sfService.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
