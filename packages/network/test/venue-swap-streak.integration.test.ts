import { expect, test } from "vitest";
import { publicAppId, DAY, HOUR, SimClock } from "@thenetwork/core";
import type { plans } from "@thenetwork/engine";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import type { ReviewItem } from "../src/network.ts";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

// spec/outboundAdmission.md: after the unanswered limit, an agent-initiated row "waits for an answer".
// A booked member at three unanswered texts (the booking notice, then the day-before reminder and the
// day-of check-in or a feedback survey) must still learn the new place when another member moves the
// meeting on the day, once they text again before the start. A held notice for a venue that changed
// again is not sent.
const swapTo = (venue: string) => (call: SendRequest) => call.text.includes(`let's do ${venue}`);

async function run(name: string, swapAgain: boolean) {
  const url = await migratedDb(`venue_swap_streak_${name}`);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const app = APPS.friendship;
  const networkId = "friendship:nyc";
  const secret = `synthetic-venue-swap-streak-${name}`;
  const people = [
    { name: "Ari", e164: "+12125550581" },
    { name: "Blair", e164: "+12125550582" },
    { name: "Charlie", e164: "+12125550583" },
  ];
  const calls: (SendRequest & { at: number })[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550580", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push({ ...request, at: clock.now() });
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0, plansConfig: { probeWindowHours: 6 } },
    tokens: "reviewer@friendship:streak-reviewer,safety@friendship:streak-safety",
  });
  let loopback: HttpServer | undefined;
  const runtime = () => service.runtimes.get(networkId)!;
  const request = (path: string, init: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const staff = { authorization: "Bearer streak-reviewer", "content-type": "application/json" };
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, from: string, text: string) => {
    const input: TurnRequest = { app: publicAppId(app.id), from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
    const response = await post(TURN_PATH, messageId, input);
    const outcome = await response.json() as TurnResponse;
    expect(response.status, `${messageId}: ${JSON.stringify(outcome)}`).toBe(200);
    if (outcome.outcome === "handled" && outcome.replyIds.length) {
      await post(TURN_RECEIPT_PATH, `${messageId}:receipt`, {
        channel: input.channel, messageId, replyIds: outcome.replyIds,
        outcome: "accepted", providerMessageIds: outcome.replyIds.map(id => `sim:${id}`), historyRecorded: true,
      });
    }
    return outcome;
  };
  const advance = async (until: number) => {
    while (clock.now() < until) {
      clock.advance(Math.min(HOUR, until - clock.now()));
      await runtime().tick();
      await runtime().deliver();
    }
  };
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const members = [];
    for (const person of people) {
      const joined = await service.accounts.join(app, { e164: person.e164, personId: null }, {
        firstName: person.name, age: 30, homeCity: "nyc", neighborhood: "Inwood", interests: ["hiking"],
        consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${person.name}`);
      members.push({ id: joined.membership.memberId, name: person.name, age: 30 });
      await adapter.engaged(person.e164);
      for (const check of ["age", "liveness"]) await request(`/apps/friendship/members/${encodeURIComponent(joined.membership.memberId)}/verify`, {
        method: "POST", headers: { authorization: "Bearer streak-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Venue swap streak fixture" }),
      });
    }
    const ids = members.map(member => member.id);
    const blair = ids[1]!;
    const now = clock.now();
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(now);
    await fixture.onboard(...ids);
    const stated = { windows: [{ start: now, end: now + 7 * DAY }], at: now - 1, until: now + 7 * DAY };
    const plan: plans.Plan = {
      id: "venue_swap_streak", city: "nyc", activityId: "day_hike", venueId: "inwood-hill",
      place: { name: "Inwood Hill Park", area: "Inwood" }, window: { start: now + 5 * DAY, end: now + 5 * DAY + 4 * HOUR },
      invited: ids, alternates: [], partner: false, size: { min: 3, target: 3, max: 3 }, quorum: 3,
      probeDeadline: now + 3 * DAY, score: 0.6, u: {}, familiar: {}, createdAt: now, category: "social",
    };
    await runtime().unitOfWork(net => {
      net.importState({ ...net.exportState(), members: fixture.net.exportState().members.map(member => ({ ...member, stated })) });
      net["submitPlan"](plan, now);
    });
    await service.reviewJudgeTick();
    const [review] = ((await (await request("/apps/friendship/review", { headers: staff })).json()) as { items: ReviewItem[] }).items;
    if (!review) throw new Error("The plan did not reach review");
    expect((await request(`/apps/friendship/review/${encodeURIComponent(review.oppId)}`, {
      method: "POST", headers: staff, body: JSON.stringify({ decision: "approve", revision: review.revision }),
    })).status).toBe(200);
    for (const [index, person] of people.entries()) await say(`yes-${index}`, person.e164, "yes");
    const oppId = review.oppId;
    const booked = (await runtime().pg.load())?.opps.find(o => o.id === oppId);
    expect(booked).toMatchObject({ stage: "scheduled", venue: "Inwood Hill Park" });
    await say("thanks-ari", people[0]!.e164, "Great, see you there.");
    await say("thanks-charlie", people[2]!.e164, "Great, see you there.");

    const unanswered = (id: string) => runtime().unitOfWork(net => net.memberList().find(member => member.id === id)!.outbound);
    const toBlair = () => calls.filter(call => call.to === people[1]!.e164);
    // Blair stays silent through the booking notice and both reminders.
    await advance(booked!.meetingAt! - 3 * HOUR);
    expect(await unanswered(blair)).toBe(3);

    // Ari moves the meeting on the day.
    await say("swap", people[0]!.e164, "Can we go somewhere else? That place is too far for me.");
    const swapped = (await runtime().pg.load())?.opps.find(o => o.id === oppId);
    expect(swapped).toMatchObject({ stage: "scheduled", scheduleRevision: 1 });
    expect(swapped!.venue).not.toBe("Inwood Hill Park");
    const firstVenue = swapped!.venue!;
    expect(toBlair().filter(swapTo(firstVenue))).toEqual([]);
    if (swapAgain) {
      await say("swap-again", people[0]!.e164, "Can we go somewhere else? That place is too far for me.");
      const again = (await runtime().pg.load())?.opps.find(o => o.id === oppId);
      expect(again!.scheduleRevision).toBe(2);
      expect(again!.venue).not.toBe(firstVenue);
    }

    // Blair texts again before the start.
    await say("blair-again", people[1]!.e164, "On my way soon");
    await runtime().tick();
    await runtime().deliver();
    await advance(clock.now() + HOUR);
    const finalVenue = (await runtime().pg.load())!.opps.find(o => o.id === oppId)!.venue!;
    const held = await runtime().unitOfWork(net => net.exportState().deferred.filter(d => d.memberId === blair && d.o.hook?.t === "venue_swap"));
    return { sent: toBlair(), firstVenue, finalVenue, meetingAt: booked!.meetingAt!, held };
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}

test.runIf(pgAvailable)("a booked member at the streak cap learns a same-day venue change after their next text", async () => {
  const { sent, firstVenue, meetingAt, held } = await run("reply", false);
  const notices = sent.filter(swapTo(firstVenue));
  expect(notices).toHaveLength(1);
  expect(notices[0]!.at).toBeLessThan(meetingAt);
  expect(held).toEqual([]);
}, 300_000);

test.runIf(pgAvailable)("a held venue-change notice for a place that changed again is not sent", async () => {
  const { sent, firstVenue, finalVenue, held } = await run("again", true);
  expect(sent.filter(swapTo(firstVenue))).toEqual([]);
  expect(sent.filter(swapTo(finalVenue))).toHaveLength(1);
  expect(held).toEqual([]);
}, 300_000);
